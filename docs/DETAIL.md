# dsh-pms — 分层配置

沿目录祖先链继承三类配置，并把「每一项来自哪一层」放进设置页。

## 功能

- **提示词**：只把「项目根之上 → 母目录」的 `AGENTS.md` / `CLAUDE.md` 祖先段注入 system prompt；项目根之内的 `AGENTS.md` / `CLAUDE.md` 由 DSH 自带 `dsh-agent-instructions` 管理。`inherit: false` 只截断 dsh-pms 负责的这段祖先提示词，不影响 `dsh-agent-instructions` 的项目内提示词。提示词段直接从 `buildLayers()` 的生效层链裁出，不再从项目根重算 `maxDepth`；没有 marker 时 DSH 以 cwd 为项目根，dsh-pms 负责 cwd 之上的祖先段。
- **路径身份**：边界包含判断、marker 查找、父链遍历和层匹配统一使用 `realpath` 规范路径，显示路径只用于看板展示；边界外的链接指向边界内时不会把链接的边界外父目录带入继承。
- **MCP**：读取 `.dsh/mcp.yml` 链，按近层覆盖合并；默认延迟加载，由一个 `mcp_search` 按需解锁原生工具。
- **技能**：继承 `.dsh/skills` 与 `.agents/skills` 的祖先链，近层同名覆盖远层；排序步长按每层配置根数动态计算，任意数量自定义根都保持近层优先。`skills.disable` 按名称作用于整个会话技能目录，禁用项不会从默认来源回退。
- **策略**：每层可放 `.dsh/pms.yml`，控制 `inherit`、`instructions.order`、`instructions.disable`、`mcp`/`skills` 的 `disable`/`enable`；`inherit: false` 在 dsh-pms 负责的范围内同时截断祖先提示词、MCP 与技能（项目根之内的提示词仍由 `dsh-agent-instructions` 管理，不受影响）。
- **全局配置**：`$DSH_HOME/pms.yml` 覆盖 boundary / includeBoundary / MCP 懒加载字段，修改后热重载；写盘、应用到运行中 Agent 和热重载错误分别报告，应用失败可在看板重试。
- **设置页**：「分层配置」section 顶部是母目录配置栏，下面四个 tab（MCP / 技能 / 提示词 / 继承与隔离），每行末尾标出来源层；边界与 `inherit` 可直接在面板修改。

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

面板写操作把结果拆成三部分：`saved` 表示文件已提交，`apply` 表示运行中 Agent 的应用状态（`applied` / `applying` / `failed`，带受影响 `kinds` 与 `error`），`reloadError` 只表示热重载失败。文件保存成功但重挂载失败时页面保留失败横幅和「重试应用」按钮；`retryApply` 会按失败版本重新应用，不需要重复写文件。模式切换只重建 MCP 相关挂载，目录、边界和分层策略变化才走完整重建。

设置页的母目录配置栏走同一个写入路径：`boundary` 可以是具体目录、`$HOME` / `~` / `${HOME}`，或空字符串；非空值展开后必须是**已存在的目录**，否则拒绝保存并提示具体路径。`includeBoundary` 与 `boundary` 一起写入，其他全局字段（如 `mcpLazyLoading`）保持不变。

## 提示词段与排序

dsh-pms 只负责上游 `dsh-agent-instructions` 不加载的那一段：从生效层链中取上游实际未覆盖的层。上游按 DSH 的规则在显示路径上找项目根（最近的 `.git` marker；没有 marker 时就是 cwd），把这条 root→cwd 链规范化成目录身份后，本插件只补它没有覆盖的规范层。正常目录树中这就是「项目根之上」的前缀；符号链接让上游词法链看不到某个规范祖先时，该祖先仍由本插件补齐。因此：

- `maxDepth` 只从 cwd 起算一次，提示词不会超过 MCP / 技能看到的有效链；
- `includeBoundary: true` 时母目录本身可以作为最远一层进入提示词段，`false` 时排除；
- 更近层的 `inherit: false` 先把层链裁掉，提示词段自然跟随；
- 与 MCP / 技能一样使用规范路径身份；边界外的链接不会把边界外目录带进提示词；
- 提示词候选文件与 DSH 已加载的内置提示词按 `realpath` 文件身份去重：同一物理文件只注入一次，唯一文件不会被误丢。

每层可以声明 `instructions.order`（默认 0）。本插件自有的提示词块按权重升序排列；权重相同（包括全部未声明）时保持「远层 → 近层」的稳定顺序，负数可提前，正数可推后。这个字段只影响本插件祖先段内部的块顺序。`$DSH_HOME/pms.yml` / profile 的 `instructions.order`（默认 100）是另一回事：它是整个 `project:pms-instructions` section 在 DSH 全部 system prompt section 中的位置。顶层 `order` 仍作为兼容别名，二者同时出现时以 `instructions.order` 为准。

渲染器为每个候选文件给出 `included` / `truncated` / `omitted` 状态和 `bytes` / `includedBytes` / `characters` / `includedCharacters`。预算在 UTF-8 字节边界回退到完整码点，不会截断半个中文字符或代理对。看板直接使用这份逐文件结果。

## 技能发现与来源

### 根排序

每层贡献 `skillDirs` 中的目录（默认 `.dsh/skills`、`.agents/skills`）。排序权重为：

```text
step = max(1, skillDirs.length + 1)
rank = 100 + (chain.length - 1 - levelIndex) * step + order
```

`chain` 按「边界侧 → cwd」排列，越低 rank 越优先；`step` 比每层根数多一个空位，因此 3、4、5 个及以上自定义根时相邻层也不会打平。同层内 `order` 就是 `skillDirs` 的声明顺序。

### 两种提供器协议

上游 `FileSystemSkillProvider.list()` 可能返回：

- `SkillCandidate[]`：完整发现；
- `{ candidates, complete: false }`：至少一个技能根读取失败或 watcher 未就绪，`complete` 提示注册表不要缓存并在下次重试。

`ProjectSkillProvider.list()` 使用 `filterSkillObservation()` 只过滤 `candidates`，数组仍返回数组，对象原样保留 `complete` 与其他字段。禁用名单不再永久缓存：有文档解析器时每次发现都从当前生效层重算，策略文件改动、`inherit` 或 `enable` 会在提供器下一次 `list()` 生效。

上游 `SkillRegistry` 不缓存 `complete: false` 的发现结果：下一次 `snapshot()` / `list()` 会再次调用提供器，只有完整结果才进入缓存。因此一次暂时的技能根失败不会把整个会话的技能目录固定在失败状态；看板显示 `complete: false` 时也在提示这次结果会在下一次请求重试。

### 禁用作用范围

`skills.disable` 按名称作用于当前会话的技能目录，而不只是 PMS 链候选。除主提供器过滤外，同一 Agent scope 还注册最低优先级的 `filesystem-pms-policy` 候选：

- `rank = Number.MIN_SAFE_INTEGER`，同名合并时必定获胜；
- `invocation.modelInvocable = userInvocable = false`；
- `get()` 返回 `undefined`。

因此默认文件系统提供器、用户目录、bundled 或其他分层 provider 里的同名技能也无法在被禁用后成为可调用项。注册表仍会在列表中看到这个不可调用候选；`skill` 工具按 `isModelInvocable` 过滤，看板则按生效禁用名单补回可重新启用的行。

### 看板来源

- **live**：面板显示的目录对应活跃 Agent 时，用 `effectiveWorkingDirectory` 精确匹配 Agent，再以 `{ cwd, scope: agent }` 调用真实 `ctx.skills.snapshot()`；快照带 `skillDiscovery.mode: 'live'`、会话 ID、`complete` 与错误信息。
- **preview**：手动输入没有活跃会话的目录时，不借用最近会话的 scope；面板用 `watch: false` 的临时 `ProjectSkillProvider` 只读扫描该目录的 PMS 生效层链，快照带 `skillDiscovery.mode: 'preview'`、`source: 'directory-scan'` 和“不代表当前会话”的明确说明。

## MCP 延迟加载

总开关默认为开。开启时：

1. 项目级 server 启动时不建立连接，索引来自 `$DSH_HOME/cache/dsh-pms/catalog/` 下按来源身份寻址的缓存；没有缓存时只用 server 名和配置里的 `description`。
2. 首次调用 `mcp_search` 且命中某个 server/工具时，才在 Agent 下的隐藏 scope 连接它，连接成功后刷新缓存，并把定义克隆成 `tools.register(def, { when })` 的 agent-scope 注册；`when` 在下一步变为 true，原生 `mcp__<server>__<tool>` 带着完整参数 schema 出现。
3. `mcp_search` 支持 `{ server: "name" }` 整组加载（类 Skill），也支持 `{ query: "关键词" }` 检索工具名/描述（类 Claude Tool Search）；`select:<name>` 精确选择，`*` 只列清单。
4. profile 中已连接的官方 `mcp-client` 行若不在 `eagerServers`，会被 `ctx.tools.restrict({ deny })` 从 agent 视图遮蔽；授予时克隆原定义，执行仍委托原定义，`tools/pre-execute` 与 guard 照常生效。`eagerServers` 中的 server 不遮蔽。被 `.dsh/pms.yml` 的 `mcp.disable` 命中的 profile server 则一律遮蔽（即使列在 `eagerServers`），也不会进入 `mcp_search` 索引或被克隆。
5. 已解锁工具按 session 写入 `plugin:dsh-pms/mcp-disclosure` 非 surface 记录；`--resume` 时读出并恢复克隆（项目级 server 会在后台重连）。

### 缓存与披露身份

工具目录缓存是 **v3**：文件名是「清洗后的 server 名前缀 + 来源/配置摘要」，记录内同时保存 `serverName`、`kind`、`sourceIdentity`、`configHash` 和综合 `identity`。读取时任何一项与当前解析来源不一致就视为不存在，因此两个工作区的同名服务器、或替换了命令/URL 的同名行不会共享目录。`version: 1` / `2` 的旧 `<serverName>.json` 文件**不读取、不迁移**：它们没有来源绑定，信任旧格式会重新引入跨来源串目录。探测失败是同一记录上的独立状态，保留上次成功的 `tools`，只更新 `probeStatus` / `lastProbeAt` / `lastProbeError` / `lastProbeStage`；失败的首次探测也有 `ok: false` 的完整记录。

会话披露是 **v2**：每条 `{ toolName, serverName, serverIdentity }`，`serverIdentity` 由规范来源和连接相关配置计算出的不可逆摘要。恢复时只有当前服务器身份与记录完全一致的工具才会被重连和授权；同名服务器被替换、工作目录切换到另一个来源或配置变化时，旧记录不会授权新来源，相关克隆也会撤销。v1 记录只有工具名，仍可解析和排查，但永不水合、不重连、不授权，需要用户重新通过 `mcp_search` 披露。

### 固定常驻

`progressive: false` 的服务器固定常驻；总开关关闭时所有项目级服务器也固定常驻。看板对这两种行禁用「延迟 / 常驻」按钮并显示「固定常驻」及具体原因，避免向不会生效的字段写入切换目标。其余行由 `mcpLazyLoading.enabled`、`eagerServers` 和每服务器 `progressive` 共同决定 `lazy` / `eager`。

总开关关闭时，所有项目级 server 整装挂载，profile 行保持原样（仍受 `mcp.disable` 约束），不注册 `mcp_search`。

## 设置页

「设置 → 分层配置」顶部可以输入任意目录查看它的分层结果，不给就用最近活跃会话的工作目录。下面是母目录配置栏与四个 tab（MCP / 技能 / 提示词 / 继承与隔离），每行末尾标出来源层（`L2 · ~/AI/projects`）。

### 母目录配置栏

- 输入框可直接编辑路径，按「保存」或回车写入 `$DSH_HOME/pms.yml`；
- 「设为 `$HOME`」「清空（.git 模式）」是同一写入的快捷方式；
- 「包含母目录本身（`includeBoundary`）」复选框立即写回当前 `boundary`；
- 右侧展示生效模式（母目录模式 / `.git` 模式）、展开后的绝对路径和配置来源（`$DSH_HOME/pms.yml` / 插件配置 / 内置默认）；
- 非空路径必须展开为已存在目录，否则显示错误且不写盘；保存成功后面板直接用返回的新快照刷新，无需手动刷新。

对应 RPC `setBoundary({ boundary, includeBoundary, cwdChoice? })`：写盘、更新内存设置、`reload()`，返回 `{ ok, path, snapshot }`；热重载失败只记 `reloadError`，写盘仍保留。

### 继承与隔离

从近到远展示**完整祖先链**：`L0` 是当前目录，往上依次是祖先与母目录（`includeBoundary` 为 true 时母目录本身也在链上）。

- 每层显示：层级徽标、目录、命中的配置标签（`提示词` / `MCP` / `技能` / `pms.yml`）、状态（`生效` / `隔离点` / `已截断`）；
- 被更近层 `inherit: false` 截断的上层仍然列出，但整体灰显并标「已截断」，不再参与 dsh-pms 的三类配置合并（项目根之内的提示词仍由 `dsh-agent-instructions` 管理）；
- 行内「隔离此层 / 恢复继承」调用 `setLayerInherit({ dir, inherit, cwdChoice? })`：读取该层已有的 `.dsh/pms.yml`（或 `.yaml` / `.json`），只增删 `inherit` 键，完整保留 `mcp` / `skills` / `instructions` / `order` 等字段；被截断层禁用该按钮；
- 行内「设为母目录」调用 `setBoundary`，已是母目录的行显示禁用的「当前母目录」；
- 两个写操作都返回新快照并即时热重载，无需重启。

### MCP / 技能 / 提示词

MCP tab 顶部有「MCP 延迟加载」总开关；开启时每行有「延迟 / 常驻」按钮，写入 `$DSH_HOME/pms.yml` 并即时热重载；`progressive: false` 或总开关关闭的行显示禁用的「固定常驻」。MCP 行的「探测」按钮会让该服务器连接一次、读回工具清单并写进缓存（只对项目级 `.dsh/mcp.yml` 的服务器可用；profile 里的行仍带未求值的 `!!js` 表达式，面板不重复实现求值）。工具列优先显示实时注册表数量，并同时给出缓存数量。MCP 与技能的「启用/禁用」开关写入最近的策略文件（该层已有 `.dsh/pms.yml` 就写它，否则在最近一层新建），面板会显示写入路径。所有写操作返回 `{ saved, apply, reloadError, snapshot }`：保存、应用和热重载分别展示，应用失败可直接「重试应用」。技能 tab 顶部按结果来源显示来源条：活跃目录标「活跃 Agent 注册表（live）」并带会话 ID，手动目录标「手动目录扫描预览」并明确只扫描 dsh-pms 层链；`complete: false` 同时提示发现不完整并说明下一次请求会重试。提示词 tab 展示每层命中的 `AGENTS.md`，并逐文件标出「纳入 / 截断 / 预算省略 / 已禁用 / 重复 / 超过源上限」以及实际写入字节；预算省略的文件不会再显示为已纳入。

## 状态

包形态、层引擎、提示词与技能适配器、MCP 挂载、设置页，以及 `web`/`headless` 两个 profile 的迁移均已完成（旧四插件已从依赖与 bundle 清单中移除，`catalog-commands` 与 `dsh-mcp-skill-panel` 目录已删除）。

MCP 延迟加载在阶段 2 恢复：旧的逐服务器 `mcp__<server>__call` 网关不保留；只保留一个 `mcp_search` + `when` 条件注册。项目级按需连接，profile 级只做 agent-scope 遮蔽与克隆，连接生命周期仍归官方 `mcp-client`。历史实现见分支 `archive/mcp-progressive-loading`。

阶段 3 补齐看板侧管理：母目录配置栏、继承与隔离 tab、`setBoundary` / `setLayerInherit` 两个写盘 RPC。技能链改为复用 `buildLayers()` 的生效层，`inherit: false` 由此对提示词、MCP、技能三类一致生效。

阶段 7 完成发行关口：市场索引固定既有版本的 SHA 与发布时间，刷新前从目标提交读取并核对包名、版本和 DSH 范围；发布包只包含 `docs/DETAIL.md`，不含内部审查计划；CI 在六个平台/Node 组合上增加 tarball 安装验证，覆盖最低支持 DSH `0.2.2-rc.3` 与当前解析版本。

## 排障

- **配置保存后没生效**：先看看板写入回的 `apply.state` 与 `reloadError`。`saved: true` 只代表文件已落盘；`apply.failed` 可用「重试应用」重新应用，`reloadError` 表示热重载失败但文件保留。坏 YAML 不会被静默覆盖，需要先修复文件。
- **MCP 工具不可见**：默认延迟模式启动时只有 `mcp_search`；首次命中后工具在下一步出现。`progressive: false`、`eagerServers` 或关闭总开关才是启动即常驻。profile 行的连接生命周期归官方 `mcp-client`，面板只展示遮蔽与工具计数。
- **同名服务器切换后拿到旧工具**：v3 缓存按身份寻址，旧缓存不会匹配新来源；v2 披露记录也会在来源身份不一致时拒绝恢复。若只看到 v1 记录或旧缓存文件，重新探测/重新披露即可。
- **技能发现不完整**：`complete: false` 表示至少一个根失败或 watcher 未就绪，健康根的结果仍会保留；注册表不缓存这次结果，下一次请求会重试。
- **日志与文件**：DSH 日志默认在 `$DSH_HOME/logs/`；工具目录缓存在 `$DSH_HOME/cache/dsh-pms/catalog/`；全局设置是 `$DSH_HOME/pms.yml`，每层策略是 `.dsh/pms.yml`。

## 已知限制

- profile 中官方 `mcp-client` 行的连接生命周期仍归 harness；延迟模式只遮蔽继承的工具并克隆定义，`eagerServers` 或 `progressive: false` 中的行保持常驻。profile 行连接失败的详细原因由官方 `mcp-client` 记录，面板不重复实现其状态机。
- v1/v2 工具目录缓存不迁移、不读取；v1 披露记录只保留可读性，恢复会话后需要重新披露。这是有意的来源安全边界，不是兼容性缺陷。
- 面板不能探测 profile 行：那些行的配置还带未求值的 `!!js` 表达式，面板不重复实现 loader 的求值；工具数来自实时注册表与缓存。
- 面板可改边界的 `boundary` / `includeBoundary` 与每层 `inherit`，但仍不支持新增或编辑服务器、技能与提示词内容。
- `setBoundary` 只接受已存在的目录；想先配置一个尚未创建的母目录，需要先创建目录或在 `$DSH_HOME/pms.yml` 里手写。
- 被截断层上的「隔离 / 恢复」按钮禁用：更近的隔离先决定结果，直接改该层不会生效；需要先恢复近层。
- 母目录不在当前工作目录之上时按 `.git` marker 链计算，配置栏会显示「不在当前目录之上」提示。
- 技能禁用会在 provider 的下一次发现或重挂载时更新摘要；即使注册表仍持有更早的目录缓存，`ProjectSkillProvider.get()` 也会按当前策略拒绝已禁用的正文，不会继续加载。看板写策略会强制重挂载技能，外部直接编辑某层 `.dsh/pms.yml` 没有独立的目录监听器。
- 设置页不绑定会话：默认取最近活跃会话的工作目录；手动目录只做 PMS 层链预览，其他提供器的会话级技能不会出现，技能 tab 会明确标注这一来源差异。
- 看板展示的显示路径来自用户输入或链接路径；写操作、层匹配与去重使用 `realpath` 规范身份。若链接目标在观察期间改变，下一次读取会重新解析并更新层链。
