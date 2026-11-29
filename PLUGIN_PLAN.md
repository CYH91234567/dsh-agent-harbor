# Agent Harbor × DSH 插件化计划（已批准实施）

状态：已按本计划实施完成（2026-11-29）。事实依据与运行期验证记录见
[docs/BRIDGE_PROTOCOL.md](docs/BRIDGE_PROTOCOL.md)；插件壳实现在 [dsh-plugin/](dsh-plugin/)，
Harbor 侧改动在 agent_harbor 仓库 `dsh-plugin` 分支（DSH-01 系列）。
日期：2026-11-29。依据：agent_harbor 仓库现状 + 本机 DSH Desktop 安装实证（`~/.dsh`）+
dshmarket 插件源码逐条核读（插件 API 的事实标准样本）。

---

## 1. 目标

把 Agent Harbor 现有功能做成 DSH（DeepSeek Harness）里的一个插件，支持两种模式：

| 模式 | 名称 | 模型面 | 运行面 | 一句话 |
| --- | --- | --- | --- | --- |
| 一 | DSH Runtime | 全部模型调用走 DSH 的模型服务 | Harbor 服务作为插件托管的侧车进程，随 DSH 启停 | 模型和运行环境都在 DSH 里面 |
| 二 | Fleet 编排 | Harbor 模型目录（适配器 catalog + 用户 API），可选 DSH 通道 | 复用 Harbor 现有适配器执行通道，驱动外部 agent CLI | 用 DSH 操控其他 agent |

两种模式共用同一个插件、同一套 Harbor UI，只是「模型从哪来、任务谁执行」的通道不同（详见 §4/§5，切换语义见决策点 D1）。

## 2. 已核实的事实基础

### 2.1 Harbor 侧（保持不动的能力底盘）

- Python 3.11+，96 个 harbor 模块：sources/adapters（14 个适配包）、catalog、flows（指挥/执行 DAG、worktree 隔离、Git HEAD 快照）、engine、store（SQLite WAL）、Artifact（SHA-256）、验收、聊天、server.py HTTP 服务、web 控制台、桌面 App、移动看板、MCP bridge。
- `harbor serve --host/--port/--data/--token` 已支持 headless 与显式端口（cli.py:77）；默认 127.0.0.1:8765 起选端口。
- 执行通道：`cli_generate`（外部 agent CLI）、`config_generate`、`generate(..., writable=)`；可写通道在隔离 worktree 执行，一次性文本通道按固定 JSON 返回 diff、经 `git apply` 校验后应用（DESIGN.md 契约）。
- catalog-only 门：trae、dsh 自身、deepai 等契约未验证的通道，`generate` 一律拒绝——此纪律在插件化后原样保留。

### 2.2 DSH 侧（本机实证，读 dshmarket@1.82.0 源码核实）

- DSH 基于 `@deepseek-ai/cordis` v4 插件框架；profile 是一个 pnpm 工程（`~/.dsh/profiles/desktop/`：cordis.yml + package.json + node_modules），插件即其中的 npm 包。
- **服务端**（`main` → `lib/index.js`，ESM）可用服务（均已在 dshmarket 源码中看到实际用法）：
  - `webServer.register({kind:'exact', path, handler(request, response)})` —— 注册 HTTP 路由（Node 原生 req/res 风格）；
  - `ctx.get('llm')` / `models.defaultSelection()` —— 调用 DSH 配置的模型：`llm.stream({provider, model, system, messages:[{id, role:'user', content:[{type:'text',text}], source:{kind:'plugin:<id>'}}], maxTokens, signal})`，返回异步 chunk 流（`text-delta` / `reasoning-delta` / `finish`；失败以 finish reason=error 表达而非抛异常）；
  - `commands.register({name, description, input, handler})` —— 注册聊天斜杠命令（如 `/find-plugin`）；
  - `ctx.inject(['settings'])`、`['webServer','loader']`、`['connection','connection.authentication']`、`['desktopPnpm']` 等。
- **客户端**（`client/client.js`）：React + `@deepseek-ai/dsh-client-ui-primitives`，经 `window.__ModuleLoader__.load({id, factory})` 注入 web UI；`locale/` 提供中英日文案。
- **包元数据**：`engines.dsh` 主机版本门；peerDeps 声明 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-settings`、`@deepseek-ai/schemastery`；`dsh.bundle.patch` → cordis.patch.yml。
- **安装**：App 内 Plugins 页一键装，或 `dsh plugin --profile <profile> add <pkg|github:|tgz URL>`；**构建脚本默认不允许执行**（pnpm allowBuilds 门），社区惯例是发布预构建 tgz（dshmarket 即如此）。
- 桌面版 profile（`profiles/desktop`）由 App 管理，与 `dsh web` 的 profile 相互独立。

## 3. 总体架构（方案 A：插件壳 + Python 侧车）

```
┌─────────────────────────── DSH (Cordis host) ───────────────────────────┐
│  聊天(斜杠命令 /harbor)     web UI(嵌入 Harbor 控制台页签)                │
│        │ commands                          │ iframe(同源反代)           │
│  ┌─────┴──────────── 插件壳 agent-harbor (TS/Cordis) ────┐              │
│  │ sidecar 管理：拉起/停止 harbor serve，端口+token 协商  │              │
│  │ 路由反代：/harbor/* ──→ 127.0.0.1:<port> (webServer)  │              │
│  │ 模型桥接：/harbor-bridge/llm/stream ──→ ctx.get('llm')│              │
│  └─────┬───────────────────────┬─────────────────────────┘              │
└────────┼───────────────────────┼────────────────────────────────────────┘
         │ 子进程(HTTP, 回环)     │ 函数调用
┌────────┴──────────┐   ┌────────┴─────────────────────────────┐
│ Harbor 侧车 (Py)   │   │ DSH llm 服务 (@deepseek-ai/dsh-llm)  │
│ server.py + web/   │   │ provider/model 由 DSH 配置与计费      │
│ flows/store/adapter│   └──────────────────────────────────────┘
└────────────────────┘
```

- **插件壳**（新建，放 `agent_harbor_dsh/`）：TypeScript Cordis 插件，负责进程生命周期、路由反代、模型桥接、斜杠命令、UI 注入。薄壳，不含业务逻辑。
- **Harbor 侧车**（现有，最小改动）：`harbor serve` 原样跑，承担存储、流程执行、适配器、全部现有 UI。
- **为什么不整体重写为 TS**：96 个模块 + 全套 web 控制台重写是月级工程且引入行为漂移风险；侧车方案让 Harbor 现有测试与验证记录继续有效，插件壳本身薄到可以完整审阅。重写不作为本期选项，留作远期可能。

## 4. 模式一：DSH Runtime

**模型面**：Harbor engine 新增 `dsh-llm` 通道 kind。该通道把一次模型调用转成对插件桥接端点 `POST /harbor-bridge/llm/stream` 的流式请求；插件收到后调用 `ctx.get('llm').stream(...)`，把 chunk 逐段回传。指挥、执行（一次性文本 diff 通道）、审查、聊天全部经此通道。Harbor 自有的 providers/API 密钥配置页在模式一下隐藏或只读，不再直连外部 API。

- 对应关系说明：DSH llm 是一次一无状态的文本调用，正好映射 Harbor 的「一次性文本通道」契约（固定 JSON diff → `git apply` 校验），不涉及 DSH agent 的工具循环。
- 模型清单来源：取 DSH 的 provider/model 目录（待 spike 确认 llm 服务是否提供目录列举接口，见 G2）。

**运行面**：插件启动时拉起 `harbor serve --port <p> --data <profile 数据目录>` 子进程（端口由插件选定，token 随机生成并只在内存传递）；插件停用/DSH 退出时随进程组结束。数据、日志落在 DSH profile 下的 harbor 数据目录，与 Harbor 独立安装互不干扰。

**UI 面**：Harbor 现有 web 控制台原样服务；插件用 `webServer.register` 把 `/harbor/*` 反代到侧车（同源，无需 CORS），客户端注入一个「Agent Harbor」页签，内容以 iframe 指向反代路径。iframe 反代方案保住 Harbor 全部现有界面（导入同步、Agent 与模型、项目推进、运行总览、聊天），不做 UI 重写。

**边界**：模式一下 Harbor 不探测、不驱动外部 agent CLI（执行通道锁定为 dsh-llm + 本地 git/工件流水线）；适配器仅用于展示已安装 agent 的目录信息（可选），不产生执行。

## 5. 模式二：Fleet 编排（DSH 操控其他 agent）

**执行面**：复用 Harbor 现有适配器与执行通道——zcode、codex、claude、trae 等已验证通道按原契约执行（可写通道走 worktree，catalog-only 通道继续按门拒绝）；模型目录来自适配器 catalog 与用户 API，DSH 通道保留为可选。

**操控面**（三层，从轻到重）：

1. **斜杠命令**：`/harbor <任务说明>` —— 在 DSH 聊天里把任务提交给 Harbor 流程引擎（经桥接端点落到侧车 `/api/flow`），可查询状态、查看交付、执行验收/退回；结果以命令结果形式回到聊天（参照 dshmarket `/find-plugin` 的 command-row 模式，不进入模型可见的对话）。
2. **内嵌控制台**：与模式一相同的 iframe 页签，完整 Harbor UI 操控全部功能。
3. **工具面（待验证 G6）**：若 DSH 存在插件注册 agent 工具的公开 API（如 `@deepseek-ai/dsh-tools` 的扩展点），把 Harbor 关键操作（提交流程、查状态、列项目、验收）注册为 DSH agent 的工具，让 DSH 在对话中直接驱动 Harbor；若无此 API 则如实降级为 1+2，不猜接口。

**会话元数据**：Harbor 的来源导入/同步（读取其他客户端历史元数据）在模式二下照常可用，展示于内嵌控制台——「DSH 操控其他 agent」的观察面与执行面齐备。

## 6. 目录与仓库布局

```
D:\agent_harbor_dsh\              # 新仓库/新目录
├── PLUGIN_PLAN.md                # 本计划
├── dsh-plugin\                   # 插件壳（TS 包，包名见 D3）
│   ├── package.json              # engines.dsh、peerDeps、dsh.bundle.patch、client 注入声明
│   ├── cordis.patch.yml
│   ├── src\
│   │   ├── index.ts              # Cordis 入口：apply/dispose，服务接线
│   │   ├── sidecar.ts            # harbor 子进程生命周期（spawn/健康检查/端口 token 协商/退出清理）
│   │   ├── routes.ts             # webServer 反代 /harbor/* + 桥接端点 /harbor-bridge/*
│   │   ├── llm-bridge.ts         # 桥接端点 ↔ ctx.get('llm') 的流式转接
│   │   ├── command.ts            # /harbor 斜杠命令
│   │   └── modes.ts              # 模式一/二开关与通道门控
│   ├── client\                   # 页签注入（iframe 容器 + 状态页）
│   └── locale\                   # zh/en
└── docs\
    └── BRIDGE_PROTOCOL.md        # 侧车↔插件桥接协议（端口/token/流式格式），含验证记录
```

Harbor 仓库（`D:\agent_harbor`）只做最小增量（见 §7），插件壳不反向侵入 Harbor 代码。

## 7. Harbor 侧改动清单（最小化原则）

| # | 改动 | 规模 | 说明 |
| --- | --- | --- | --- |
| H1 | engine 新增 `dsh-llm` 通道 kind | 中 | 走桥接端点的流式通道；复用现有一次性文本契约（JSON diff → git apply）；capability 矩阵如实声明 |
| H2 | serve 端口/令牌协商 | 小 | `--port 0` + `--port-file`（或 stdout 回报），供插件发现实际端口；token 机制复用现有 |
| H3 | 数据目录落位 | 小 | `--data` 已有，插件传入 profile 下路径即可，预计零改动或文档级改动 |
| H4 | providers 页模式门 | 小 | 模式一下隐藏/只读自有密钥配置（可做成服务端注入的运行模式标志） |
| H5 | 桥接安全 | 小 | 桥接端点只接受回环来源 + 随机 token；不新增任何写端点扩大动作面 |

不改动：flows/store/artifacts/acceptance 语义、适配器契约、web 控制台功能、现有测试锚点。

## 8. 实施阶段

- **阶段 0：技术验证 spike（先做，产出验证记录）**
  1. 最小 Cordis 插件装进 desktop profile，跑通一条 `webServer.register` 路由（G1：确认 req/res 支持流式响应/SSE 转发）；
  2. `ctx.get('llm')` 一次真实调用（G2：确认 provider/model 目录获取方式、plugin source 计费语义、并发行为）；
  3. 插件 spawn 一个 Python 子进程并反代（G3：desktop profile 与 npm 版 dsh 的 engines 门差异；G5：iframe 在 DSH 前端里的路由/认证兼容性）;
  4. 探查 DSH 插件工具注册 API 是否存在（G6）。
  每条结论如实写入 `docs/BRIDGE_PROTOCOL.md` 的验证记录，证伪即调整方案。
- **阶段 1：模式一最小闭环** —— sidecar 管理 + 反代 + 页签 + `dsh-llm` 通道 + 一条最小流程（指挥 → 文本 diff 执行 → 验收）端到端跑通；H1–H5 落地。
- **阶段 2：模式二** —— `/harbor` 斜杠命令、模式开关、适配器执行通道启用、目录与导入页内嵌可用。
- **阶段 3：打磨与发布** —— 工具面（若 G6 可行）、locale 双语、错误恢复（侧车崩溃自动重启）、预构建 tgz 发布到 GitHub Release（不跑安装期构建脚本，对齐 dshmarket 惯例）、dshmarket 目录上架。

## 9. 风险与门控

| 门 | 内容 | 应对 |
| --- | --- | --- |
| G1 | webServer 路由是否支持流式转发 | 阶段 0 spike；不支持则桥接改轮询/分块 |
| G2 | llm 服务目录列举、计费归属（source: plugin:…）、并发上限 | 阶段 0 spike + 读 dsh-llm 类型声明；聊天多模型群聊依赖此结论 |
| G3 | desktop 内置 dsh 版本可能落后于 npm（README #139 已知问题） | engines.dsh 从宽声明 + 运行时能力探测，缺失能力如实降级 |
| G4 | Python 运行时获取（见 D4） | 引导安装优先，捆绑为后续可选 |
| G5 | iframe 与 DSH 前端兼容性 | 阶段 0 spike；备选：插件页仅做跳转链接 |
| G6 | DSH 工具注册 API 是否存在 | 探查证实前不做任何猜测性实现 |
| 安全 | 静态扫描（市场安装确认页）会展示文件/网络/命令行为 | 如实声明：spawn harbor、回环 HTTP、写 profile 数据目录；延续 Harbor 纪律——不读其他应用密钥、不递归扫盘、不扩大动作面 |

## 10. 明确不做

- 不整体重写 Harbor 为 TS（远期另议）；
- 不在插件里实现任何绕过 catalog-only 门的执行通道（dsh/trae/deepai 等契约未验证前照旧拒绝）;
- 不修改 DSH 本体与 cordis.patch.yml 的 loader 行为，只用标准插件 API；
- 模式一不直连任何外部模型 API（密钥不落 Harbor）；模式二沿用 Harbor 现有通道，不新增遥测。

## 11. 需要确认的决策点

| # | 决策 | 选项与推荐 |
| --- | --- | --- |
| D1 | 两种模式的切换语义 | 推荐：全局默认模式（插件设置）+ 流程级覆盖留到后续；先只做全局 |
| D2 | 模式一「运行环境在 DSH 里」的语义 | 推荐 A：Harbor 侧车由插件托管 = 在 DSH 进程树内运行（本计划按此展开）；备选 B：用 DSH 自己的 agent 会话当执行节点——受 llm API 能力限制（无工具循环），仅适合纯文本执行，若你要的是 B 请指出 |
| D3 | 插件包名 | 推荐 `agent-harbor`（或 `dsh-agent-harbor`，避免与 npm 上潜在同名冲突，倾向后者） |
| D4 | Harbor Python 的获取方式 | 推荐起步：插件检测 `pipx install agent-harbor` / 已装 harbor CLI，缺失时给出引导；后续可选捆绑独立 Python 分发（体积约数十 MB） |
| D5 | UI 嵌入方式 | 推荐 iframe + 反代（保全部 UI）；备选：用 dsh-client-ui-primitives 重写精简页（长期可选，不在本期） |

---

审阅通过后按阶段 0 开始：先 spike、写验证记录，再进入阶段 1 实现。阶段 0 不会修改 agent_harbor 仓库任何代码。
