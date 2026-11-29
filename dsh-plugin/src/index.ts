/**
 * dsh-agent-harbor：Agent Harbor 内嵌 DSH 的插件壳。
 *
 * 职责只有三件（协议见仓库 docs/BRIDGE_PROTOCOL.md）：
 * - 侧车：spawn `harbor serve`（运行模式 + 桥接环境注入，随插件启停）；
 * - 桥接：回环监听 /llm/stream，把 harbor 的 dsh_llm 通道调用转宿主 llm 服务；
 * - 接入：宿主 webServer 状态路由（先过准入门）+ /harbor 斜杠命令。
 *
 * 壳不含业务逻辑；模型选择的单一真值在 DSH（默认选择）与本插件配置的
 * 模型清单；失败如实上报，不猜测、不重试。
 */
import z from '@deepseek-ai/schemastery';
import { randomBytes } from 'node:crypto';
import { Sidecar, defaultDataDir, type SidecarStatus } from './sidecar.js';
import { Bridge, type BridgeModelEntry, type BridgeServices } from './bridge.js';
import { registerHarborCommand } from './command.js';
import { registerProxyRoute } from './proxy.js';
import { admitGate, sendJson } from './admit.js';

export const name = 'agent-harbor';

/** 插件配置（宿主据此构建设置表单；字段 loose——旧宿主不认识也不炸）。 */
export const Config = z.object({
  mode: z.string().loose().default('runtime'),
  harborCommand: z.string().loose().default(''),
  dataDir: z.string().loose().default(''),
  port: z.number().loose().default(0),
  autoStart: z.boolean().loose().default(true),
  // 每行一个条目：`provider/model`（`|label` 可选）；空 = 跟随 DSH 默认模型。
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

/** 解析配置的模型清单（桥接与 DSH_BRIDGE_MODELS 注入共用同一份数据）。 */
export function parseModels(raw: string | undefined): BridgeModelEntry[] {
  const entries: BridgeModelEntry[] = [];
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#') || text.toLowerCase() === 'default') continue;
    const [spec, label] = text.split('|', 2);
    const [provider, model] = spec.split('/', 2).map((p) => p.trim());
    if (!provider || !model) continue;   // 非 provider/model 形态的行如实跳过
    const id = `${provider}/${model}`;
    if (entries.some((m) => m.id === id)) continue;
    entries.push({ id, label: (label ?? '').trim() || id, provider, model });
  }
  return entries;
}

function readSelection(value: unknown): { provider: string; model: string } | undefined {
  const selection = value as { provider?: unknown; model?: unknown } | undefined;
  if (typeof selection?.provider !== 'string' || typeof selection?.model !== 'string') return undefined;
  return { provider: selection.provider, model: selection.model };
}

export function apply(ctx: any, config: HarborConfig = {}): () => Promise<void> {
  const mode = String(config.mode ?? 'runtime').trim().toLowerCase() === 'fleet' ? 'fleet' : 'runtime';
  const bridgeToken = randomBytes(24).toString('base64url');
  const modelEntries = parseModels(config.models);

  // 宿主服务逐次调用时取（不假设装配时序）。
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
  const disposeFns: Array<() => unknown> = [];
  let sidecar: Sidecar | null = null;
  let bootNote: string | null = null;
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
      // 嵌帧放行：回环端口通配（`dsh web` 的 http 外壳，实际端口运行时才定）
      // + DSH 桌面外壳来源（Electron 经 dsh-app://app 自定义协议加载 UI，
      // standard/secure scheme，窗口 origin 即 dsh-app://app）。harbor 校验只
      // 允许回环 http 主机通配与非 http 自定义 scheme，非回环部署仍需显式端口。
      frameAncestors: 'http://127.0.0.1:* http://localhost:* dsh-app://app',
      onState: (status) => { sidecarStatus = status; },
    });
    if (config.autoStart !== false) await sidecar.start();
  })().catch((error) => {
    bootNote = `插件启动失败：${error instanceof Error ? error.message : String(error)}`;
  });

  // 宿主 webServer：/harbor/ 同源代理（面板 iframe 的主通道，两种外壳同源）
  // + 状态端点。先过宿主准入门（fail-closed）；代理不可用时如实降级直连。
  let proxyReady = false;
  ctx.inject?.(['webServer', 'loader'], (hostCtx: any) => {
    const webServer = hostCtx.webServer ?? hostCtx;
    const gate = (request: any): number | undefined => admitGate(ctx, request);
    proxyReady = registerProxyRoute(ctx, webServer, {
      gate,
      sidecarBase: () => sidecarStatus.url,
    });
    try {
      webServer.register({
        kind: 'exact',
        path: '/agent-harbor/status',
        handler: (request: any, response: any) => {
          const rejected = gate(request);
          if (rejected !== undefined) {
            return sendJson(response, rejected,
              { error: rejected === 401 ? '需要先登录 DSH' : '请求被拒绝' });
          }
          void booting.then(() => sendJson(response, 200, {
            plugin: name, mode, proxy: proxyReady,
            bridge: { port: bridge.port, models: modelEntries },
            sidecar: { ...sidecarStatus, note: bootNote },
          }));
        },
      });
    } catch (error) {
      console.warn('[dsh-agent-harbor] webServer 路由注册失败：',
        error instanceof Error ? error.message : String(error));
    }
  });

  // 斜杠命令：宿主无 commands 服务时如实降级为面板操控。
  ctx.inject?.(['commands'], (commandsCtx: any) => {
    const commands = commandsCtx.commands ?? commandsCtx;
    const dispose = registerHarborCommand(commands, {
      mode,
      status: () => ({ ...sidecarStatus, note: bootNote }),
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
