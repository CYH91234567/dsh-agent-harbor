# BRIDGE_PROTOCOL：dsh-agent-harbor 桥接协议与验证记录

状态：阶段 0 静态 spike 记录 + 运行时协议定义。所有「已核实」条目均来自本机实证：
DSH Desktop 0.2.2-rc.5（`D:\deepseek_harness`，CLI `resources/runtime/cli/bin/dsh.cmd`）、
dshmarket@1.82.0 源码逐条核读（`~/.dsh/profiles/desktop/node_modules/dshmarket/`）。
未核实项如实标注，不猜测。

## 1. 验证记录（阶段 0）

| # | 结论 | 证据 |
| --- | --- | --- |
| V1 | 插件服务端导出形状：`name`（string）、`Config`（schemastery object）、`apply(ctx, config)`；ESM 入口 `main` → `lib/index.js` | dshmarket `lib/index.js`：`export const name` / `export const Config = z.object({...})` / `export function apply(ctx, config)` |
| V2 | HTTP 路由：`ctx.inject(['webServer','loader'], (host) => host.webServer.register({kind:'exact', path, handler(request, response)}))`；handler 拿 Node 原生 req/res，流式响应可用（handler 自主 writeHead/write/end） | dshmarket `lib/routes.js` `registerRoute`、`/dsh-market/telemetry` 路由 |
| V3 | 宿主不自动认证插件路由：插件必须逐请求自检 `connection.requestRejection(request)`（≤0.2.2）或 `connection.admit(admissionFacts(request))`（0.2.3+，返回 `{peer}` 或 `{rejection: status}`）。服务声明须在 `ctx.inject(['connection','connection.authentication'])` 作用域内读取 | dshmarket `lib/index.js:206-250`、`lib/http.js` `refuseUnadmitted` |
| V4 | CSRF 护栏：POST 类路由做 sameOrigin 检查（Host 必须回环/受信、`sec-fetch-site !== 'cross-site'`、Origin authority 匹配） | dshmarket `lib/http.js:208-` `sameOrigin` |
| V5 | 斜杠命令：`ctx.inject(['commands'], (c) => c.commands.register({name, description, input:{hint}, handler}))`；`invocation` 含 `rawInput/signal/agent.options(.provider/.model)/agent.id/commandId`；命令结果不进入模型可见对话 | dshmarket `lib/find-plugin.js` `registerFindPlugin`、`runFindPlugin` |
| V6 | 模型服务：`ctx.get('llm').stream({provider, model, system, messages:[{id, role:'user', content:[{type:'text',text}], source:{kind:'plugin:<包名>'}}], maxTokens, signal})` → 异步 chunk 流：`{type:'text-delta',text}` / `{type:'reasoning-delta',text}` / `{type:'finish',reason}`；失败以 finish reason=error 表达，不抛异常。默认选择：`ctx.get('agentDefaultModel')?.currentSelection()` → `{provider, model}` | dshmarket `lib/find-plugin.js:285-305`、`lib/index.js` `setModelAccess` |
| V7 | 客户端：`client/client.js` 以 `window.__ModuleLoader__.load({id:"<包名>", factory:(require)=>{...; return module.exports}})` 注册；模块导出 `{name, inject, apply(ctx)}`；client 的 ctx 提供 `ctx.locale.register(NS,{zh,en})` / `ctx.locale.bind(NS)` → t、`ctx.effect(fn,label)`、`ctx.inject([...],cb)`、`ctx.slots` | dshmarket `client/client.js` 头尾、`mountMarket` |
| V8 | 全页面板：`ctx.slots.register({name:"main", key:<panelId>, locale:NS, inject}, 组件工厂)` + 侧栏行 `ctx.slots.register({name:"sidebar.panellist", id:<panelId>, order, label, locale}, 图标工厂)`；可用 `ctx.inject(["layout"], s => s.layout.selectPanel(...))`。其余槽位：`settings.section`、`shell.overlay`、`conversation.chat.commandview` 等 | dshmarket `client/client.js:25428-25458` |
| V9 | 包元数据：`package.json` → `dsh.bundle.patch` 指向 cordis.patch.yml（内容为 `[{insert:[{id, name}]}]`）；`dsh.client.platform: "web"`；peerDeps `@deepseek-ai/cordis`/`@deepseek-ai/dsh-settings`/`@deepseek-ai/schemastery`；`engines.dsh` 版本门；构建脚本默认不执行（pnpm allowBuilds），发布预构建 tgz | dshmarket `package.json`、`cordis.patch.yml`、pnpm 日志 |
| V10 | CLI：本机 `dsh` 0.2.2-rc.5；`dsh plugin --profile <名> add <包|tgz>`（首次使用自动初始化 profile）；`dsh --profile <名> web --no-open --port 0` 可在沙箱 profile 上启动完整 web 栈；`dsh headless "<任务>"` 单任务模式 | CLI `--help` 实测输出 |
| V11 | **DSH 桌面外壳的窗口 origin 是 `dsh-app://app`**（Electron 自定义 standard/secure scheme，`protocol.registerSchemesAsPrivileged`，主窗口 `mainFrame.url` 以 `dsh-app://app/` 开头）；`dsh web` CLI 的外壳则是 http://127.0.0.1:<port>。嵌帧放行必须同时覆盖两者 | 桌面 App 主进程代码（app.asar lib/main.js）实证；桌面端 iframe 白屏的根因即来源未覆盖 |

## 2. 运行时协议（插件壳 ↔ Harbor 侧车）

约定：插件壳 = `dsh-agent-harbor`（TS/Cordis）；侧车 = `harbor serve` 子进程。
所有桥接流量只走 127.0.0.1 回环；令牌随机生成、只经进程参数/内存传递，不落盘明文。

### 2.1 侧车生命周期

1. 插件 `apply` 时（模式一/二均需要侧车）：以配置的 harbor 命令拉起子进程：
   `harbor serve --port <p> --data <profile>/harbor-data --no-browser --token <随机> [--dsh-bridge http://127.0.0.1:<b>/harbor-bridge --dsh-bridge-token <t2> --dsh-mode runtime|fleet]`
2. 端口发现：插件选固定起始端口段探测（默认 8765 起）→ 显式传 `--port`；`--port-file` 备选（H2）。
3. 就绪判定：轮询 `GET /api/…健康端点`（现有 server 已有版本/身份端点，复用）直至 200。
4. 停止：插件 dispose 时对子进程发 SIGTERM（Windows: taskkill /pid /t），等待退出，超时强杀；子进程挂在进程组内防孤儿。
5. 崩溃恢复：子进程异常退出时按退避重启（默认 3 次），并在 UI 状态页如实展示。

### 2.2 UI 反代（浏览器 → DSH webServer → 侧车）

- 插件在宿主 webServer 注册 `kind:'prefix'`（若宿主仅支持 exact 则逐前缀注册）路径 `/harbor/`：
  逐请求先过 V3 准入门（401/403 原样回给浏览器），再转发到 `http://127.0.0.1:<p>/…`，
  注入 `Authorization: Bearer <侧车token>` 与 `X-Forwarded-*`；响应流式回写（SSE 场景含 `text/event-stream`）。
- 客户端页签 iframe 指向 `/harbor/`（同源，无 CORS）。

### 2.3 模型桥接（侧车 → 插件 → DSH llm）

- 插件自建回环 HTTP 监听（不经宿主 webServer，无浏览器面）：`POST /harbor-bridge/llm/stream`，头 `Authorization: Bearer <t2>`。
- 请求体：`{route_id, provider, model, system, messages:[{role, content}], max_tokens, temperature?}`；
  响应：SSE，事件 `{"type":"text-delta","text":…}` / `{"type":"reasoning-delta",…}` / `{"type":"finish","reason":…,"error"?}`——与 DSH llm chunk 同形，插件只做透传与错误包装。
- Harbor 侧：engine 新增 `dsh-llm` 通道 kind；route 配置 `{kind:'dsh-llm', bridge_url, bridge_token_env}`；token 经环境变量传入侧车，不写盘。
- 失败语义：DSH finish reason=error → Harbor 如实记为通道错误（不重试、不虚构），保留部分文本并标注截断。

### 2.4 模式门

| | runtime（模式一） | fleet（模式二） |
| --- | --- | --- |
| 模型通道 | 仅 `dsh-llm`；providers/API 密钥页只读隐藏 | Harbor 目录全量（适配器 catalog + 用户 API），`dsh-llm` 可选 |
| 执行通道 | 本地流水线（文本 diff → git apply、artifact、验收） | 适配器 CLI 通道照常；catalog-only 门不变 |
| 斜杠命令 | `/harbor` 提交/查询/验收均可用 | 同左 |

## 3. 运行期验证记录（2026-11-29，全量检测轮）

| # | 结论 | 证据 |
| --- | --- | --- |
| R1 | 沙箱 profile 实测通过：`dsh plugin --profile harbor-test add <目录>` 装载插件；`dsh --profile harbor-test --no-open --port 0` 组装完成（0.2.2-rc.5 桌面宿主承载），`/agent-harbor/status` 经宿主准入门可达（Cookie 会话），侧车 spawn 运行中（pid 可见），桥接监听存活。**注意三点**：① 沙箱 profile 的 bundles 必须含 `@deepseek-ai/dsh-web-app`（模板默认只有 dsh-base，缺它则 web 服务器不监听）；② 插件包必须声明 `exports["./client"]`，否则 client-modules 组装失败（整栈拒启）；③ `dsh --profile <名>` 后不能再传 `web` 位置参数（`dsh web` 是「启动名为 web 的 profile」的简写） | 本机沙箱 profile（`~/.dsh/profiles/harbor-test`，link 装载）实测输出 |
| R2 | 模型桥接双路径实测：**成功路径**（模拟宿主 harness：真实 harbor 侧车 + 假 llm）——`/api/conversations/ask` 经 dsh_llm 通道→桥接→llm.stream→SSE 回流，回答「你好，世界」入账本（request_id + 输入/输出 Artifact 齐备，source kind=plugin:dsh-agent-harbor）；**错误路径**（真机沙箱 + 真实 DSH llm 服务，沙箱未配模型）——调用到达真实 llm 服务并回流，Harbor 如实记 model_error 并回退确定性检索，不冒称成功。8 项 harness 断言全绿 | `verify/mock_llm_host.mjs` 与真机实测（运行记录见本轮验证日志） |
| R3 | 客户端模块组装通过（修复 `exports["./client"]` 后 startup 不再报 client-modules 失败）；**内嵌帧真机渲染已验证**：修复两处后（iframe 恒渲染 + 槽位声明时序订阅 + CSP 来源覆盖 `dsh-app://app` 与回环通配）在沙箱 profile 无头浏览器中确认侧栏「⚓ Agent Harbor」入口出现、面板内完整渲染 Harbor 控制台；槽位声明链（"main" 由 AppFrame 工厂、"sidebar.panellist" 由 ui-sidebar 的 'sidebar.panel.icon' 工厂声明，均晚于插件模块装载）以 `slots.inject` 声明订阅解决 | 沙箱无头浏览器截图 + client 装载诊断链 |
| R4 | `/harbor` 斜杠命令注册与 status 子命令在模拟宿主 harness 验证通过；真机聊天 UI 内的手工体验待用户确认 | harness 断言 `slash-command` |
| R5 | 桌面 profile 安装（tgz）由用户经 Plugins 页执行——本计划不自动改桌面 profile | 交付说明（README 安装节） |

运行期修复记录（验证发现并已修复）：

- 桥接客户端强制绕过系统代理（Windows urllib 读注册表 IE 代理会把回环请求
  转发出去得到无关 502）——`build_opener(ProxyHandler({}), NoRedirect)`；
- 侧车 spawn 前必须 `mkdir -p` 数据目录（cwd 不存在 → ENOENT）；
- Python 回退命令为 `python -m harbor.cli`（包无 `__main__`；与 harbor.exe
  同 argv 契约）；
- 嵌帧放行经 harbor `--frame-ancestors` 显式选择，回环主机允许 `:*` 端口通配
  （DSH web 实际端口运行时才定）。
