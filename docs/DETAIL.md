# dsh-pms — 分层配置

沿目录祖先链继承三类配置，并把「每一项来自哪一层」放进设置页。

## 功能

- **提示词**：把 `AGENTS.md` / `CLAUDE.md` 的祖先层（boundary → 上游项目根之上）注入 system prompt；`inherit: false` 同样截断该目录之上由 dsh-pms 负责的提示词段。
- **MCP**：读取 `.dsh/mcp.yml` 链，按近层覆盖合并；每个服务器整装挂载，工具原样注册给 Agent。
- **技能**：继承 `.dsh/skills` 与 `.agents/skills` 的祖先链，近层同名覆盖远层。
- **策略**：每层可放 `.dsh/pms.yml`，控制 `inherit`、`order`、`disable`/`enable`。
- **全局配置**：`$DSH_HOME/pms.yml` 覆盖 boundary / includeBoundary / MCP 懒加载字段，修改后热重载。
- **设置页**：「分层配置」section，三个 tab，每行末尾标出来源层。

## 全局配置

`$DSH_HOME/pms.yml`（默认 `~/.dsh/pms.yml`）保存机器级设置，不随仓库移动：

```yaml
boundary: "$HOME"       # 显式空字符串 = 只用 .git marker 模式
includeBoundary: false
mcpLazyLoading:          # 为后续阶段预留
  enabled: true
  eagerServers: []
```

优先级：文件里显式出现的字段 > Cordis `Config` > 内置默认值。`boundary: ""` 会覆盖 profile 里的 `$HOME`，用于关闭 boundary 模式。文件缺失或坏掉时回退到 `Config`；写入会保留未知字段并原子替换。运行中修改该文件，dsh-pms 会重新解析、广播 `pms/config-changed` 并重挂载所有活跃 Agent，无需重启 DSH。

## 设置页

「设置 → 分层配置」有三个 tab（MCP / 技能 / 提示词），每行末尾标出来源层（`L2 · ~/AI/projects`）。顶部可以输入任意目录查看它的分层结果，不给就用最近活跃会话的工作目录。MCP 行的「探测」按钮会让该服务器连接一次、读回工具清单并写进缓存（只对项目级 `.dsh/mcp.yml` 的服务器可用；profile 里的行仍带未求值的 `!!js` 表达式，面板不重复实现求值）。MCP 与技能的「启用/禁用」开关写入最近的策略文件（该层已有 `.dsh/pms.yml` 就写它，否则在最近一层新建），面板会显示写入路径。

## 状态

包形态、层引擎、提示词与技能适配器、MCP 挂载、设置页，以及 `web`/`headless` 两个 profile 的迁移均已完成（旧四插件已从依赖与 bundle 清单中移除，`catalog-commands` 与 `dsh-mcp-skill-panel` 目录已删除）。

MCP 渐进加载在 2026-11-18 被移除：网关式（每服务器一个 `mcp__<server>__call`）与后续搜索式（`mcp_search` + 条件注册）两版都试过，结论是不做——服务器整装挂载，工具可见性与调用路径完全交给 harness。想找回那两版实现见分支 `archive/mcp-progressive-loading`。

## 已知限制

- 不接管 profile 中已有的官方 `mcp-client` 行；这些服务器的连接仍在启动时建立，工具始终可见。
- 面板对 profile 行的工具数是空的：那些行的配置还带未求值的 `!!js` 表达式，面板不重复实现 loader 的求值，因此也不能探测它们。
- 面板除启用/禁用开关外只读，不支持新增或编辑服务器与技能。
- 技能禁用在 provider 的 `list()` 层过滤，注册表若持有更早的摘要，可能在被禁用后仍短暂可见。
- 设置页不绑定会话：默认取最近活跃会话的工作目录，或由用户手动指定。
