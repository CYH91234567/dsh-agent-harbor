/**
 * /harbor 斜杠命令（DSH-01）：在 DSH 聊天里查看 Harbor 状态与运行面。
 *
 * v0.1 诚实边界：status / projects / runs 三个读面 + 指引；任务提交/验收
 * 的写面留在内嵌控制台（面板 iframe）完成——goal/flow 提交需要项目上下文，
 * 在聊天里拼装不完整输入容易造成半配置提交，先不做，后续版本随项目选择
 * 命令一起开放。
 */
export interface HarborCommandDeps {
  status: () => { state: string; url: string | null; pid: number | null; detail: string | null; note: string | null; restarts: number };
  mode: string;
  models: () => Array<{ id: string; label: string }>;
  sidecarUrl: () => string | null;
  request: (path: string, body?: unknown) => Promise<unknown>;
}

interface Invocation {
  rawInput: string;
  signal?: AbortSignal;
}

const STATE_TEXT: Record<string, string> = {
  starting: '启动中',
  running: '运行中',
  stopped: '已停止',
  error: '异常',
};

function line(label: string, value: unknown): string {
  return value === undefined || value === null || value === '' ? '' : `${label}${String(value)}`;
}

export function registerHarborCommand(commands: { register: (definition: unknown) => unknown },
                                     deps: HarborCommandDeps): (() => void) | undefined {
  let registered: unknown;
  try {
    registered = commands.register({
      name: 'harbor',
      description: 'Agent Harbor 状态与运行面（status / projects / runs） / Agent Harbor status & runs',
      input: { hint: 'status · projects · runs' },
      handler: (invocation: Invocation) => runCommand(invocation, deps),
    });
  } catch {
    return undefined;   // 宿主命令服务不可用：如实降级，命令不存在
  }
  if (typeof (registered as { dispose?: unknown })?.dispose === 'function') {
    return () => {
      try { (registered as { dispose: () => void }).dispose(); } catch { /* 已回收 */ }
    };
  }
  return undefined;
}

async function runCommand(invocation: Invocation, deps: HarborCommandDeps) {
  const sub = invocation.rawInput.trim().toLowerCase();
  try {
    if (sub === '' || sub === 'status') {
      const status = deps.status();
      const models = deps.models();
      return {
        kind: 'success',
        text: [
          `Agent Harbor（${deps.mode === 'runtime' ? 'DSH Runtime 模式' : 'Fleet 编排模式'}）`,
          line('侧车：', `${STATE_TEXT[status.state] ?? status.state}${status.url ? ' · ' + status.url : ''}`),
          line('说明：', status.note ?? status.detail),
          line('模型清单：', models.length
            ? models.slice(0, 8).map((m) => m.id).join('、') + (models.length > 8 ? ' 等 ' + models.length + ' 个' : '')
            : '（跟随 DSH 默认模型选择）'),
          '完整控制台：打开侧边栏「Agent Harbor」面板。',
        ].filter(Boolean).join('\n'),
      };
    }
    if (sub === 'projects') {
      const data = await deps.request('api/portal') as { projects?: Array<{ id?: string; name?: string }> };
      const projects = data.projects ?? [];
      if (!projects.length) return { kind: 'success', text: 'Harbor 还没有项目；在控制台「导入与同步」或「项目」页添加。' };
      return { kind: 'success', text: `Harbor 项目（${projects.length}）：\n` + projects
        .slice(0, 12).map((p) => `- ${p.name ?? p.id}`).join('\n') };
    }
    if (sub === 'runs') {
      const data = await deps.request('api/runs?limit=8') as { runs?: Array<Record<string, unknown>> };
      const runs = data.runs ?? [];
      if (!runs.length) return { kind: 'success', text: 'Harbor 最近没有运行记录。' };
      return { kind: 'success', text: '最近运行：\n' + runs.map((r) => {
        const label = String(r['label'] ?? r['id'] ?? '');
        const state = String(r['state'] ?? r['status'] ?? '');
        return `- ${label}${state ? '（' + state + '）' : ''}`;
      }).join('\n') };
    }
    return {
      kind: 'error',
      text: '未知的子命令。支持：status / projects / runs；任务推进请在「Agent Harbor」面板内完成。',
    };
  } catch (error) {
    return { kind: 'error', text: `Harbor 查询失败：${error instanceof Error ? error.message : String(error)}` };
  }
}
