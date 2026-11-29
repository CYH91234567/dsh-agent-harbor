/**
 * Harbor 侧车生命周期（DSH-01，协议见仓库 docs/BRIDGE_PROTOCOL.md §2.1）。
 *
 * 职责：解析 harbor 命令 → 选端口 → spawn `harbor serve`（带桥接/模式/嵌帧
 * 参数与环境）→ 轮询 /api/health 就绪 → 异常退出按退避重启（最多 3 次）→
 * dispose 时回收整棵进程树。所有失败如实上报状态，不猜测原因。
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';

export type SidecarState = 'starting' | 'running' | 'stopped' | 'error';

export interface SidecarStatus {
  state: SidecarState;
  url: string | null;
  pid: number | null;
  detail: string | null;
  restarts: number;
}

export interface SidecarOptions {
  mode: 'runtime' | 'fleet';
  harborCommand: string;
  dataDir: string;
  port: number;                    // 0 = 自动从 8765 起选
  bridgeUrl: string;
  bridgeToken: string;
  bridgeModelsJson: string;        // DSH_BRIDGE_MODELS 的 JSON 文本
  frameAncestors: string;          // CSP 嵌帧来源列表
  onState?: (status: SidecarStatus) => void;
}

const MAX_RESTARTS = 3;
const HEALTH_TIMEOUT_MS = 90_000;
const HEALTH_INTERVAL_MS = 500;
const RESTART_BACKOFF_MS = [2_000, 5_000, 10_000];

async function freePort(start: number): Promise<number> {
  for (let port = start; port < start + 200; port++) {
    const ok = await new Promise<boolean>((resolve) => {
      const probe = createServer();
      probe.once('error', () => resolve(false));
      probe.once('listening', () => probe.close(() => resolve(true)));
      probe.listen(port, '127.0.0.1');
    });
    if (ok) return port;
  }
  throw new Error(`在 ${start}-${start + 199} 上找不到空闲端口`);
}

function whichAsync(name: string): Promise<string | null> {
  const command = process.platform === 'win32' ? 'where' : 'which';
  return new Promise((resolve) => {
    execFile(command, [name], { windowsHide: true }, (error, stdout) => {
      if (error) return resolve(null);
      const first = String(stdout).split(/\r?\n/).map((l) => l.trim())
        .find((l) => l.length > 0 && existsSync(l));
      resolve(first ?? null);
    });
  });
}

async function pythonBase(): Promise<string[] | null> {
  for (const exe of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
    const found = await whichAsync(exe);
    if (found) {
      // `py` 启动器需要 -3 选择 Python 3；其余直接 -m harbor.cli（包无
      // __main__，cli 模块的 main 与 harbor.exe 共用同一 argv 契约）。
      return exe === 'py' ? [found, '-3'] : [found];
    }
  }
  return null;
}

/** 解析 harbor 启动命令：显式配置优先，其次 PATH 上的 harbor 可执行，最后 python -m。 */
export async function resolveHarbor(command: string): Promise<{ file: string; baseArgs: string[] } | null> {
  const trimmed = command.trim();
  if (trimmed) {
    // 显式命令只接受单个可执行路径/名称；空格与引号按字面拒绝（不走 shell，
    // 不提供参数拆分面——额外参数属于配置外的行为，不猜测）。
    if (/[\s"]/.test(trimmed)) return null;
    const direct = await whichAsync(trimmed);
    if (direct && /\.(exe|cmd|bat)$/i.test(direct)) {
      // .cmd/.bat 不经 shell 不能 spawn；pipx 装的是 .exe，遇到 shim 如实拒绝
      // 并让 python -m 回退兜底。
      if (/\.exe$/i.test(direct)) return { file: direct, baseArgs: [] };
    } else if (direct) {
      return { file: direct, baseArgs: [] };
    }
  }
  const found = await whichAsync('harbor');
  if (found && /\.exe$/i.test(found)) return { file: found, baseArgs: [] };
  const python = await pythonBase();
  if (python) return { file: python[0], baseArgs: [...python.slice(1), '-m', 'harbor.cli'] };
  return null;
}

export function defaultDataDir(): string {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(dshHome, 'agent-harbor', 'data');
}

export class Sidecar {
  private child: ChildProcess | null = null;
  private stopping = false;
  private restarts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private _status: SidecarStatus = { state: 'stopped', url: null, pid: null, detail: null, restarts: 0 };
  private readonly options: SidecarOptions;

  constructor(options: SidecarOptions) {
    this.options = options;
  }

  get status(): SidecarStatus {
    return this._status;
  }

  private setState(patch: Partial<SidecarStatus>): void {
    this._status = { ...this._status, ...patch, restarts: this.restarts };
    this.options.onState?.(this._status);
  }

  async start(): Promise<void> {
    if (this.child || this.stopping) return;
    const resolved = await resolveHarbor(this.options.harborCommand);
    if (!resolved) {
      this.setState({ state: 'error', url: null, pid: null,
        detail: '没有找到 harbor 可执行文件：请先 `pipx install agent-harbor`（或安装本仓库 dsh-plugin 分支的版本），'
          + '或在插件设置中把 harborCommand 指向 harbor.exe 的完整路径。' });
      return;
    }
    const port = this.options.port > 0 ? this.options.port : await freePort(8765);
    const args = [...resolved.baseArgs, 'serve',
      '--host', '127.0.0.1', '--port', String(port),
      '--data', this.options.dataDir,
      '--dsh-bridge', this.options.bridgeUrl,
      '--dsh-bridge-token', this.options.bridgeToken,
      '--dsh-mode', this.options.mode,
      '--frame-ancestors', this.options.frameAncestors,
      '--no-seed'];
    // spawn 的 cwd 必须已存在（ENOENT 常见于首次运行时数据目录尚不存在）。
    mkdirSync(this.options.dataDir, { recursive: true });
    this.setState({ state: 'starting', url: `http://127.0.0.1:${port}/`, detail: null });
    let child: ChildProcess;
    try {
      child = spawn(resolved.file, args, {
        cwd: this.options.dataDir,
        env: {
          ...process.env,
          DSH_BRIDGE_URL: this.options.bridgeUrl,
          DSH_BRIDGE_TOKEN: this.options.bridgeToken,
          DSH_BRIDGE_MODELS: this.options.bridgeModelsJson,
        },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      this.setState({ state: 'error', url: null, pid: null,
        detail: `harbor 启动失败：${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    child.stdout?.on('data', () => { /* harbor serve 的输出走服务自身日志；此处只消费防止管道背压 */ });
    child.stderr?.on('data', () => { /* 同上 */ });
    child.on('error', (error) => {
      if (this.child === child) {
        this.child = null;
        this.setState({ state: 'error', url: null, pid: null,
          detail: `harbor 进程异常：${error.message}` });
      }
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;   // 已被 stop() 收回的退出不再处理
      this.child = null;
      if (this.stopping) {
        this.setState({ state: 'stopped', url: null, pid: null, detail: null });
        return;
      }
      // 异常退出：按退避重启（有限次）；超过上限如实报错，不无限重试。
      if (this.restarts < MAX_RESTARTS) {
        const delay = RESTART_BACKOFF_MS[Math.min(this.restarts, RESTART_BACKOFF_MS.length - 1)];
        this.restarts += 1;
        this.setState({ state: 'error', url: null, pid: null,
          detail: `harbor 退出（code=${code ?? '-'} signal=${signal ?? '-'}），${Math.round(delay / 1000)}s 后自动重启（第 ${this.restarts}/${MAX_RESTARTS} 次）` });
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          void this.start();
        }, delay);
        return;
      }
      this.setState({ state: 'error', url: null, pid: null,
        detail: `harbor 反复退出（已重启 ${this.restarts} 次，code=${code ?? '-'}）；请查看 harbor 数据目录日志后手动重启插件` });
    });
    this.child = child;
    this.setState({ pid: child.pid ?? null });
    const ready = await this.waitHealthy(`http://127.0.0.1:${port}/`);
    if (ready) {
      this.restarts = 0;
      this.setState({ state: 'running', detail: null });
    } else if (!this.stopping && this.child === child) {
      this.setState({ state: 'error', detail: `harbor 在 ${HEALTH_TIMEOUT_MS / 1000}s 内未就绪（健康检查未通过）；请查看数据目录日志` });
    }
  }

  private async waitHealthy(base: string): Promise<boolean> {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (Date.now() < deadline && !this.stopping) {
      const ok = await new Promise<boolean>((resolve) => {
        // 就绪判定 = /api/health 200 且 app === 'agent_harbor'（与版本端点契约一致）。
        fetch(base + 'api/health', { signal: AbortSignal.timeout(3_000) })
          .then((r) => r.json().then((j) => resolve(r.ok && (j as { app?: string })?.app === 'agent_harbor')
            , () => resolve(false)))
          .catch(() => resolve(false));
      });
      if (ok) return true;
      await new Promise((resolve) => setTimeout(resolve, HEALTH_INTERVAL_MS));
    }
    return false;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    if (!child || child.pid === undefined) {
      this.setState({ state: 'stopped', url: null, pid: null });
      this.stopping = false;
      return;
    }
    await new Promise<void>((resolve) => {
      const settled = () => resolve();
      child.once('exit', settled);
      // Windows 无 SIGTERM 语义：taskkill /T 回收整棵树（harbor 的子进程一并
      // 结束）；posix 直接 SIGTERM 兜底 SIGKILL。
      if (process.platform === 'win32') {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'],
          { windowsHide: true }, () => { /* 退出事件或超时统一收口 */ });
      } else {
        child.kill('SIGTERM');
      }
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* 已退出则忽略 */ }
      }, 8_000);
      setTimeout(settled, 15_000);
    });
    this.child = null;
    this.stopping = false;
    this.setState({ state: 'stopped', url: null, pid: null });
  }
}
