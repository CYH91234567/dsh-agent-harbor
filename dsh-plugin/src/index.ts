/**
 * dsh-agent-harbor：Agent Harbor 内嵌 DSH 的插件壳（DSH-01）。
 *
 * 服务端总装（协议与事实依据见仓库 docs/BRIDGE_PROTOCOL.md）：
 * - 侧车：spawn `harbor serve`（runtime/fleet 模式参数 + 桥接环境注入）；
 * - 桥接：回环监听 /llm/stream，把 dsh_llm 通道调用转宿主 llm 服务；
 * - 路由：宿主 webServer 注册 /agent-harbor/status（面板与命令的状态面）；
 * - 命令：/harbor 斜杠命令（status/projects/runs 读面）。
 *
 * 设计纪律：壳不含业务逻辑；模型选择的单一真值在 DSH（默认选择）与本插件
 * 配置的模型清单；一切失败如实上报，不猜测、不重试。
 */
import z from '@deepseek-ai/schemastery';
import { randomBytes } from 'node:crypto';
import { Sidecar, defaultDataDir, type SidecarStatus } from './sidecar.js';
import { Bridge, type BridgeModelEntry, type BridgeServices } from './bridge.js';
import { registerHarborCommand } from './command.js';

export const name = 'agent-harbor';

/** 插件配置（宿主据此构建设置表单；字段全部 loose——旧宿主不认识也不炸）。 */
export const Config = z.object({
  mode: z.string().loose().default('runtime'),
  harborCommand: z.string().loose().default(''),
  dataDir: z.string().loose().default(''),
  port: z.number().loose().default(0),
  autoStart: z.boolean().loose().default(true),
  // 每行一个条目：`provider/model`（label 可选，`|` 分隔）。清单为空时跟随
  // DSH 当前默认模型选择。
  models: z.string().loose().default(''),
});

type HarborConfig = {
  mode?: string;
  harborCommand?: string;
  dataDir?: string;
  port?: number;
  autoStart?: boolean;
  models?: string;
};

/** 解析配置里的模型清单（bridge 与 DSH_BRIDGE_MODELS 共用同一份数据）。 */
export function parseModels(raw: string | undefined): BridgeModelEntry[] {
  const entries: BridgeModelEntry[] = [];
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#') || text.toLowerCase() === 'default') continue;
    const [spec, label] = text.split('|', 2);
    const [provider, model] = spec.split('/', 2).map((p) => p.trim());
    if (!provider || !model) continue;   // 不是 provider/model 形态的行如实跳过
    const id = `${provider}/${model}`;
    if (entries.some((m) => m.id === id)) continue;
    entries.push({ id, label: (label ?? '').trim() || id, provider, model });
  }
  return entries;
}

interface DshSelection {
  provider?: unknown;
  model?: unknown;
}

function readSelection(value: unknown): { provider: string; model: string } | undefined {
  const candidate = value as DshSelection | undefined;
  if (!candidate) return undefined;
  if (typeof candidate.provider !== 'string' || typeof candidate.model !== 'string') return undefined;
  return { provider: candidate.provider, model: candidate.model };
}

export function apply(ctx: any, config: HarborConfig = {}): () => Promise<void> {
  const mode = (String(config.mode ?? 'runtime').trim().toLowerCase() === 'fleet')
    ? 'fleet' : 'runtime';
  const bridgeToken = randomBytes(24).toString('base64url');
  const modelEntries = parseModels(config.models);
  const disposeFns: Array<() => unknown> = [];

  // 宿主服务读取（V6/V3）：llm 与默认选择逐次调用时取（宿主装配时序不假设）。
  const services = (): BridgeServices | undefined => {
    const llm = ctx.get?.('llm');
    if (llm === undefined) return undefined;
    let selection: { provider: string; model: string } | undefined;
    try {
      selection = readSelection(ctx.get?.('agentDefaultModel')?.currentSelection?.());
    } catch { /* 宿主未提供默认选择服务时按无处理 */ }
    return { llm: () => llm, defaultSelection: () => selection };
  };

  const bridge = new Bridge(bridgeToken, () => modelEntries, services);
  const sidecarNoteHolder: { note: string | null } = { note: null };
  let sidecar: Sidecar | null = null;
  let sidecarStatus: SidecarStatus = { state: 'stopped', url: null, pid: null, detail: null, restarts: 0 };

  const booting = (async () => {
    const bridgeUrl = await bridge.listen();
    sidecar = new Sidecar({
      mode,
      harborCommand: String(config.harborCommand ?? ''),
      dataDir: String(config.dataDir ?? '').trim() || defaultDataDir(),
      port: Number(config.port ?? 0) || 0,
      bridgeUrl,
      bridgeToken,
      bridgeModelsJson: JSON.stringify(modelEntries),
      // 嵌帧放行：回环端口通配（DSH web 实际端口运行时才定，插件壳不可预知；
      // harbor 校验只允许回环主机通配，非回环部署仍需显式端口）。
      frameAncestors: 'http://127.0.0.1:* http://localhost:*',
      onState: (status) => { sidecarStatus = status; },
    });
    if (config.autoStart !== false) await sidecar.start();
  })().catch((error) => {
    sidecarNoteHolder.note = `插件启动失败：${error instanceof Error ? error.message : String(error)}`;
  });

  // 宿主 webServer：状态端点（面板据此决定 iframe 目标与降级 UI；命令用它查
  // 侧车地址）。先过宿主准入门（V3：插件路由不被宿主自动认证，fail-closed）。
  ctx.inject?.(['webServer', 'loader'], (hostCtx: any) => {
    const webServer = hostCtx.webServer ?? hostCtx;
    const gate = (request: any): number | undefined => {
      let conn: any;
      try { conn = ctx.get?.('connection'); } catch { return 403; }
      if (!conn) return undefined;
      try {
        if (typeof conn.requestRejection === 'function') {
          const status = conn.requestRejection(request);
          return typeof status === 'number' ? status : undefined;
        }
        if (typeof conn.admit === 'function') {
          const host = request.headers.host ?? 'localhost';
          const url = new URL(request.url ?? '/', `http://${host}`).href;
          const answer = conn.admit({
            method: request.method ?? 'GET',
            headers: request.headers,
            socket: request.socket,
            url,
          });
          if (answer && typeof answer.rejection === 'number') return answer.rejection;
          if (answer === undefined) return 403;
          return undefined;
        }
      } catch {
        return 403;
      }
      return undefined;
    };
    const sendJson = (response: any, status: number, payload: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(payload));
    };
    try {
      webServer.register({
        kind: 'exact',
        path: '/agent-harbor/status',
        handler: (request: any, response: any) => {
          const rejected = gate(request);
          if (rejected !== undefined) {
            sendJson(response, rejected, { error: rejected === 401 ? '需要先登录 DSH' : '请求被拒绝' });
            return;
          }
          void booting.then(() => {
            sendJson(response, 200, {
              plugin: name, mode,
              bridge: { port: bridge.port, models: modelEntries },
              sidecar: { ...sidecarStatus, note: sidecarNoteHolder.note },
            });
          });
        },
      });
    } catch (error) {
      console.warn('[dsh-agent-harbor] webServer 路由注册失败：',
        error instanceof Error ? error.message : String(error));
    }
  });

  // 斜杠命令（V5）：宿主无 commands 服务时如实降级为面板操控。
  ctx.inject?.(['commands'], (commandsCtx: any) => {
    const commands = commandsCtx.commands ?? commandsCtx;
    const dispose = registerHarborCommand(commands, {
      mode,
      status: () => ({ ...sidecarStatus, note: sidecarNoteHolder.note }),
      models: () => modelEntries,
      sidecarUrl: () => sidecarStatus.url,
      request: async (path: string, body?: unknown) => {
        const base = sidecarStatus.url;
        if (!base) throw new Error('Harbor 侧车未运行；请在插件面板查看状态');
        const response = await fetch(base + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
          throw new Error((data as { error?: string } | null)?.error
            ?? `Harbor 返回 HTTP ${response.status}`);
        }
        return data;
      },
    });
    if (dispose) disposeFns.push(dispose);
  });

  return async () => {
    for (const dispose of disposeFns.reverse()) {
      try { await dispose(); } catch { /* 逐个回收，单个失败不阻断其余 */ }
    }
    if (sidecar) await sidecar.stop();
    await bridge.close();
  };
}
