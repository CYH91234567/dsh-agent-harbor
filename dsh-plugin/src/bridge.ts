/**
 * 模型桥接监听（DSH-01，协议见仓库 docs/BRIDGE_PROTOCOL.md §2.3）。
 *
 * 只绑 127.0.0.1 的独立 HTTP 监听（不经宿主 webServer，无浏览器面）：Harbor
 * 侧车的 dsh_llm 通道把一次模型调用 POST 到这里，本模块解析目录条目 id →
 * DSH (provider, model)，调用宿主 llm 服务的 stream()，把 chunk 逐条以 SSE
 * 透传回侧车。令牌逐请求核对；失败以 finish reason=error 表达（DSH llm 服
 * 务自身的失败语义），不吞错、不重试。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';

export interface BridgeModelEntry {
  id: string;          // Harbor 目录条目 id（= dsh-llm 模型 id）
  label: string;
  provider?: string;   // DSH 侧 provider id；缺省条目跟随默认选择
  model?: string;      // DSH 侧 model id
}

export interface BridgeServices {
  llm: () => LlmService | undefined;
  defaultSelection: () => { provider: string; model: string } | undefined;
}

/** 宿主 llm 服务形状（V6：dshmarket 实测用法；字段缺失按 undefined 走默认）。 */
export interface LlmService {
  stream(options: {
    provider: string;
    model: string;
    system?: string | null;
    messages: Array<{
      id: string;
      role: string;
      content: Array<{ type: 'text'; text: string }>;
      source: { kind: string };
    }>;
    maxTokens?: number;
    signal?: AbortSignal;
  }): AsyncIterable<LlmChunk>;
}

export interface LlmChunk {
  type: string;
  text?: string;
  reason?: string;
  error?: string;
  message?: string;
}

interface BridgeRequest {
  route_id?: unknown;
  model?: unknown;
  system?: unknown;
  messages?: unknown;
  max_tokens?: unknown;
}

const SOURCE_KIND = 'plugin:dsh-agent-harbor';
const MAX_BODY = 8_388_608;

function sse(response: ServerResponse): (event: Record<string, unknown>) => void {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    'Connection': 'keep-alive',
  });
  return (event) => {
    response.write('data: ' + JSON.stringify(event) + '\n\n');
  };
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class Bridge {
  private server = createServer((request, response) => { void this.dispatch(request, response); });
  private readonly token: string;
  private readonly services: () => BridgeServices | undefined;
  private readonly models: () => BridgeModelEntry[];

  constructor(token: string, models: () => BridgeModelEntry[], services: () => BridgeServices | undefined) {
    this.token = token;
    this.models = models;
    this.services = services;
  }

  /** 启动监听；返回实际地址（http://127.0.0.1:<port>）。 */
  async listen(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address();
    if (address === null || typeof address === 'string') throw new Error('桥接监听地址异常');
    return `http://127.0.0.1:${address.port}`;
  }

  get port(): number {
    const address = this.server.address();
    return address !== null && typeof address !== 'string' ? address.port : 0;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private authorized(request: IncomingMessage): boolean {
    const header = String(request.headers.authorization ?? '');
    return header.startsWith('Bearer ') && safeEqual(header.slice(7), this.token);
  }

  private async dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.authorized(request)) {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: '桥接令牌不匹配' }));
      return;
    }
    if (request.method !== 'POST' || (request.url ?? '').split('?')[0] !== '/llm/stream') {
      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: '未知桥接端点' }));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const piece of request) {
      size += (piece as Buffer).length;
      if (size > MAX_BODY) {
        response.writeHead(413, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: '请求体超过 8 MB 上限' }));
        return;
      }
      chunks.push(piece as Buffer);
    }
    let body: BridgeRequest;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as BridgeRequest;
    } catch {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: '请求体不是合法 JSON' }));
      return;
    }
    await this.stream(response, body);
  }

  private resolveSelection(modelId: unknown): { provider: string; model: string } | null {
    const services = this.services();
    const id = typeof modelId === 'string' ? modelId.trim() : '';
    const entry = id ? this.models().find((m) => m.id === id) : undefined;
    if (entry?.provider && entry?.model) return { provider: entry.provider, model: entry.model };
    const fallback = services?.defaultSelection();
    if (fallback?.provider && fallback?.model) return { provider: fallback.provider, model: fallback.model };
    return null;
  }

  private async stream(response: ServerResponse, body: BridgeRequest): Promise<void> {
    const emit = sse(response);
    const selection = this.resolveSelection(body.model);
    const services = this.services();
    const llm = services?.llm();
    let text = '';
    const fail = (message: string) => {
      // 失败语义与 DSH llm 一致：finish 事件带 reason=error，不抛连接层异常。
      emit({ type: 'finish', reason: 'error', error: message,
        ...(text ? { partial: true } : {}) });
      response.end();
    };
    if (!selection) {
      fail('无法解析 DSH 侧模型选择：桥接目录中没有该条目，且 DSH 未配置默认模型（请在 DSH 设置 → Models 配置，或在插件设置的模型清单中补一行 provider/model）');
      return;
    }
    if (!llm || typeof llm.stream !== 'function') {
      fail('宿主 llm 服务不可用（当前 DSH 未提供模型服务或版本不支持）');
      return;
    }
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
    if (!rawMessages.length) {
      fail('桥接请求缺少 messages');
      return;
    }
    const system = typeof body.system === 'string' && body.system.trim() ? body.system : undefined;
    const maxTokens = Number.isFinite(Number(body.max_tokens)) && Number(body.max_tokens) > 0
      ? Math.min(Math.floor(Number(body.max_tokens)), 200_000) : undefined;
    try {
      const stream = llm.stream({
        provider: selection.provider,
        model: selection.model,
        ...(system !== undefined ? { system } : {}),
        messages: rawMessages.map((m) => {
          const message = m as { role?: unknown; content?: unknown };
          const content = typeof message.content === 'string' ? message.content : String(message.content ?? '');
          return Object.freeze({
            id: randomUUID(),
            role: typeof message.role === 'string' && message.role ? message.role : 'user',
            content: [{ type: 'text' as const, text: content }],
            source: { kind: SOURCE_KIND },
          });
        }),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
      });
      for await (const chunk of stream) {
        const type = (chunk as LlmChunk)?.type;
        if (type === 'text-delta' && typeof (chunk as LlmChunk).text === 'string') {
          text += (chunk as LlmChunk).text ?? '';
          emit({ type: 'text-delta', text: (chunk as LlmChunk).text });
        } else if (type === 'reasoning-delta' && typeof (chunk as LlmChunk).text === 'string') {
          emit({ type: 'reasoning-delta', text: (chunk as LlmChunk).text });
        } else if (type === 'finish') {
          const reason = typeof (chunk as LlmChunk).reason === 'string' ? (chunk as LlmChunk).reason : 'stop';
          const error = (chunk as LlmChunk).error ?? (chunk as LlmChunk).message;
          emit({ type: 'finish', reason,
            ...(error !== undefined && error !== null ? { error: String(error) } : {}) });
          response.end();
          return;
        }
        // 其他 chunk 类型（usage 等）原样不属于 dsh-llm/1 契约，静默忽略。
      }
      // 流在 finish 前结束：与侧车侧契约一致，明确报截断（不发伪 finish）。
      fail('llm 流在 finish 前结束（宿主侧截断）');
    } catch (error) {
      fail(`llm 调用异常：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
