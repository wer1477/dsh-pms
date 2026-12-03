# dsh-pms — 分层配置

沿目录祖先链继承三类配置，并把「每一项来自哪一层」放进设置页。

## 功能

- **提示词**：把 `AGENTS.md` / `CLAUDE.md` 的祖先层（boundary → 上游项目根之上）注入 system prompt；`inherit: false` 同样截断该目录之上由 dsh-pms 负责的提示词段。
- **MCP**：读取 `.dsh/mcp.yml` 链，按近层覆盖合并；默认延迟加载，由一个 `mcp_search` 按需解锁原生工具。
- **技能**：继承 `.dsh/skills` 与 `.agents/skills` 的祖先链，近层同名覆盖远层。
- **策略**：每层可放 `.dsh/pms.yml`，控制 `inherit`、`order`、`disable`/`enable`。
- **全局配置**：`$DSH_HOME/pms.yml` 覆盖 boundary / includeBoundary / MCP 懒加载字段，修改后热重载。
- **设置页**：「分层配置」section，三个 tab，每行末尾标出来源层。

## 全局配置

`$DSH_HOME/pms.yml`（默认 `~/.dsh/pms.yml`）保存机器级设置，不随仓库移动：

```yaml
boundary: "$HOME"       # 显式空字符串 = 只用 .git marker 模式
includeBoundary: false
mcpLazyLoading:
  enabled: true          # false = 全部整装立即可见
  eagerServers: []       # 常驻名单：项目级与 profile 级 server 名
```

优先级：文件里显式出现的字段 > Cordis `Config` > 内置默认值。`boundary: ""` 会覆盖 profile 里的 `$HOME`，用于关闭 boundary 模式。文件缺失或坏掉时回退到 `Config`；写入会保留未知字段并原子替换。运行中修改该文件，dsh-pms 会重新解析、广播 `pms/config-changed` 并重挂载所有活跃 Agent，无需重启 DSH。

## MCP 延迟加载

总开关默认为开。开启时：

1. 项目级 server 启动时不建立连接，索引来自 `$DSH_HOME/cache/dsh-pms/catalog/<server>.json`；没有缓存时只用 server 名和配置里的 `description`。
2. 首次调用 `mcp_search` 且命中某个 server/工具时，才在 Agent 下的隐藏 scope 连接它，连接成功后刷新缓存，并把定义克隆成 `tools.register(def, { when })` 的 agent-scope 注册；`when` 在下一步变为 true，原生 `mcp__<server>__<tool>` 带着完整参数 schema 出现。
3. `mcp_search` 支持 `{ server: "name" }` 整组加载（类 Skill），也支持 `{ query: "关键词" }` 检索工具名/描述（类 Claude Tool Search）；`select:<name>` 精确选择，`*` 只列清单。
4. profile 中已连接的官方 `mcp-client` 行若不在 `eagerServers`，会被 `ctx.tools.restrict({ deny })` 从 agent 视图遮蔽；授予时克隆原定义，执行仍委托原定义，`tools/pre-execute` 与 guard 照常生效。`eagerServers` 中的 server 不遮蔽、保持常驻。
5. 已解锁工具名按 session 写入 `plugin:dsh-pms/mcp-disclosure` 非 surface 记录；`--resume` 时读出并恢复克隆（项目级 server 会在后台重连）。

总开关关闭时，所有项目级 server 整装挂载，profile 行保持原样，不注册 `mcp_search`。

## 设置页

「设置 → 分层配置」有三个 tab（MCP / 技能 / 提示词），每行末尾标出来源层（`L2 · ~/AI/projects`）。顶部可以输入任意目录查看它的分层结果，不给就用最近活跃会话的工作目录。MCP tab 顶部有「MCP 延迟加载」总开关；开启时每行有「延迟 / 常驻」按钮，写入 `$DSH_HOME/pms.yml` 并即时热重载。MCP 行的「探测」按钮会让该服务器连接一次、读回工具清单并写进缓存（只对项目级 `.dsh/mcp.yml` 的服务器可用；profile 里的行仍带未求值的 `!!js` 表达式，面板不重复实现求值）。工具列优先显示实时注册表数量，并同时给出缓存数量。MCP 与技能的「启用/禁用」开关写入最近的策略文件（该层已有 `.dsh/pms.yml` 就写它，否则在最近一层新建），面板会显示写入路径。

## 状态

包形态、层引擎、提示词与技能适配器、MCP 挂载、设置页，以及 `web`/`headless` 两个 profile 的迁移均已完成（旧四插件已从依赖与 bundle 清单中移除，`catalog-commands` 与 `dsh-mcp-skill-panel` 目录已删除）。

MCP 延迟加载在阶段 2 恢复：旧的逐服务器 `mcp__<server>__call` 网关不保留；只保留一个 `mcp_search` + `when` 条件注册。项目级按需连接，profile 级只做 agent-scope 遮蔽与克隆，连接生命周期仍归官方 `mcp-client`。历史实现见分支 `archive/mcp-progressive-loading`。

## 已知限制

- profile 中官方 `mcp-client` 行的连接生命周期仍归 harness；延迟模式只遮蔽继承的工具并克隆定义，`eagerServers` 中的行保持常驻。
- 面板不能探测 profile 行：那些行的配置还带未求值的 `!!js` 表达式，面板不重复实现 loader 的求值；工具数来自实时注册表与缓存。
- 面板除启用/禁用开关外只读，不支持新增或编辑服务器与技能。
- 技能禁用在 provider 的 `list()` 层过滤，注册表若持有更早的摘要，可能在被禁用后仍短暂可见。
- 设置页不绑定会话：默认取最近活跃会话的工作目录，或由用户手动指定。
