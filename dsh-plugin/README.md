# dsh-agent-harbor

Agent Harbor 内嵌 DeepSeek Harness 的插件壳：本地多 Agent 项目与任务控制台，
以 DSH 插件形态运行。仓库 [agent_harbor](https://github.com/CYH91234567/agent_harbor)
的 `dsh-plugin` 分支提供侧车本体（harbor serve），本仓库提供插件壳（进程管理、
模型桥接、DSH UI 接入）。

English | [中文](#中文)

## How it works / 工作原理

```
DSH (Cordis host)
  ├─ /harbor 斜杠命令 ──┐
  ├─ Agent Harbor 面板（iframe 内嵌控制台）
  │      └─ dsh-agent-harbor 插件壳（本包）
  │            ├─ spawn harbor serve（侧车，127.0.0.1 随机端口）
  │            ├─ 桥接监听 127.0.0.1:<随机> （令牌校验）
  │            │     └─ POST /llm/stream → ctx.get('llm').stream(...) → SSE 透传
  │            └─ /agent-harbor/status（宿主 webServer 路由）
```

- 控制台 UI、存储（SQLite）、流程引擎、适配器全部来自 Harbor 侧车，零重写；
- 插件壳只做生命周期、桥接与 UI 接入（协议：`dsh-llm/1`，见
  [docs/BRIDGE_PROTOCOL.md](../docs/BRIDGE_PROTOCOL.md)）。

## 两种模式 / Two modes

| | DSH Runtime（默认） | Fleet |
| --- | --- | --- |
| 模型 | 全部经 DSH 配置的模型（插件桥接通道 `dsh-llm`） | Harbor 模型目录（适配器 + 用户 API），可选用桥接 |
| 执行 | Harbor 本地流水线（文本 diff → git apply、工件、验收） | 外部 agent CLI（zcode/codex/claude…），catalog-only 门不变 |
| 来源扫描 | 跳过（不探测其他客户端） | 正常 |

## Install / 安装

前置：本机可用 Harbor 侧车本体——`pipx install agent-harbor`（正式版尚未包含
dsh 通道时，从 agent_harbor 仓库 `dsh-plugin` 分支安装：
`pipx install git+https://github.com/CYH91234567/agent_harbor.git@dsh-plugin`）。

- **DSH Desktop**：Plugins → Add plugin → 输入 `dsh-agent-harbor`，或安装
  Release 附带的 `dsh-agent-harbor-<version>.tgz`。
- **CLI（`dsh web`）**：`dsh plugin --profile web add dsh-agent-harbor`，重启生效。

安装后侧边栏出现「Agent Harbor」入口；首次打开会自动拉起侧车。

## Configuration / 设置

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `mode` | `runtime` 或 `fleet` | `runtime` |
| `harborCommand` | harbor 可执行文件名/路径（不带参数） | 自动探测（`harbor` → `python -m harbor`） |
| `dataDir` | 侧车数据目录 | `~/.dsh/agent-harbor/data` |
| `port` | 侧车端口（0=自动） | `0` |
| `autoStart` | 插件启动时自动拉起侧车 | `true` |
| `models` | 桥接模型清单，每行 `provider/model`（`|label` 可选）；空 = 跟随 DSH 默认模型 | 空 |

## Security / 安全说明（如实声明）

- 桥接监听只绑 `127.0.0.1`，令牌随机生成、只在进程参数与环境变量中传递，不落盘；
- 侧车只绑回环；控制台嵌帧经 harbor 的 `--frame-ancestors` 显式放行
  `http://127.0.0.1:*` / `http://localhost:*`（`dsh web` 外壳）与
  `dsh-app://app`（DSH 桌面外壳 origin，实证自桌面主进程）；其余来源不放行；
- `/agent-harbor/status` 路由先过宿主准入门（登录检查），门异常一律拒绝；
- 本插件会：spawn harbor 子进程、监听回环端口、写 `~/.dsh/agent-harbor/`——
  不读取其他应用的凭据、不递归扫描磁盘、不进行任何遥测；
- HTTPS 部署的 DSH（`dsh web --tls-*`）下，浏览器拦截 HTTP iframe 属预期：
  面板会提示改用「在新标签页打开控制台」。

## Known limits / 已知边界（v0.1）

- `/harbor` 命令目前只有 status / projects / runs 读面；任务提交与验收在
  内嵌控制台完成；
- Fleet 模式下适配器执行通道沿用 Harbor 已验证通道；catalog-only 客户端
  （如 Trae/DeepAI）保持只读目录，不冒称可执行；
- Harbor 正式 PyPI 版本包含 `dsh-llm` 通道前，侧车需装 `dsh-plugin` 分支。

## License

MIT
