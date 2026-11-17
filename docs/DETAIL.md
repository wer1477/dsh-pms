# dsh-pms — 分层配置

沿目录祖先链继承三类配置，并把「每一项来自哪一层」放进设置页。

## 功能

- **提示词**：把 `AGENTS.md` / `CLAUDE.md` 的祖先层（boundary → 上游项目根之上）注入 system prompt。
- **MCP**：读取 `.dsh/mcp.yml` 链，按近层覆盖合并；每个服务器只注册一个网关工具。
- **技能**：继承 `.dsh/skills` 与 `.agents/skills` 的祖先链，近层同名覆盖远层。
- **策略**：每层可放 `.dsh/pms.yml`，控制 `inherit`、`order`、`disable`/`enable` 与渐进加载。
- **设置页**：「分层配置」section，三个 tab，每行末尾标出来源层。

## 状态

阶段 1-4 已完成：包形态、层引擎（链 / 策略 / 快照）、提示词与技能适配器、MCP 网关（每服务器一个 `mcp__<server>__call`，项目级首次调用才连接，全局行复用官方连接并用 restrict 隐去工具）。设置页尚未接入；在此之前请勿替换现有四个插件。

## 已知限制

- 不接管 profile 中已有的官方 `mcp-client` 行；这些服务器的连接仍在启动时建立。
- 网关对真实 MCP 工具的调用不经过 `tools/pre-execute` 与 guard。
- 面板只读，仅支持启用/禁用开关。
