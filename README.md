# dsh-pms

[![CI](https://github.com/wer1477/dsh-pms/actions/workflows/ci.yml/badge.svg)](https://github.com/wer1477/dsh-pms/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**dsh-pms** 是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的**分层配置**插件：从母目录到当前工作目录，沿祖先链继承提示词、MCP 服务器与技能；MCP 默认延迟加载，只在需要时连接并把原生工具交给模型；所有配置都能在设置页看清来源并直接管理。

---

## 目录

- [功能](#功能)
- [工作原理](#工作原理)
- [环境要求](#环境要求)
- [安装](#安装)
- [快速配置](#快速配置)
- [MCP 延迟加载](#mcp-延迟加载)
- [设置看板](#设置看板)
- [跨平台支持](#跨平台支持)
- [开发与测试](#开发与测试)
- [市场索引维护](#市场索引维护)
- [排障](#排障)
- [License](#license)

## 功能

- **目录分层继承**：从母目录（boundary）向下到会话工作目录，每一层都可以放自己的 `AGENTS.md`、`.dsh/mcp.yml`、`.dsh/skills` 和策略文件；近层优先，结果可解释。
- **提示词**：DSH 自带的 `dsh-agent-instructions` 负责项目根到工作目录这一段（含项目根之内的 `AGENTS.md` / `CLAUDE.md`）；dsh-pms 只补齐「项目根之上 → 母目录」的祖先段，`inherit: false` 也只截断这段由它负责的提示词，两段互不越界。
- **路径身份**：边界判断、marker 查找和父链遍历统一使用 `realpath` 后的规范路径；符号链接 / junction 不会把链接所在的边界外父目录带进继承。看板仍显示用户实际使用的显示路径。
- **MCP**：读取 `.dsh/mcp.yml`（以及 `.yaml` / `.json` / `.mcp.json`）链，同名服务器由最近一层整条覆盖；默认延迟加载，由一个 `mcp_search` 按需解锁原生工具。
- **技能**：继承 `.dsh/skills` 与 `.agents/skills` 的祖先链；同名技能由最近一层胜出。
- **隔离**：任意一层的 `.dsh/pms.yml` 写 `inherit: false`，即截断该层之上由 dsh-pms 负责的祖先提示词、MCP 与技能；项目根之内的提示词仍由 DSH 自带的 `dsh-agent-instructions` 管理。
- **设置看板**：母目录配置栏、MCP / 技能 / 提示词 / 继承与隔离四个 tab；每行标出来源层，可直接切换延迟加载、启用/禁用和按层隔离。
- **跨平台**：Windows、macOS、Linux 使用同一套路径语义；CI 在六种组合上运行。
- **零构建**：纯 ESM，手写浏览器半包，不需要编译步骤。

## 工作原理

```text
$HOME                         # 母目录（boundary，可选）
└── AI
    └── projects
        └── dsh插件
            └── dsh-pms       # 会话工作目录 L0
```

链上的每一层都可以包含：

```text
AGENTS.md                     # 或 CLAUDE.md / AGENTS.local.md / CLAUDE.local.md
.dsh/
  mcp.yml                     # MCP 服务器
  pms.yml                     # 本层策略：inherit / instructions.order / disable / enable
  skills/
    <name>/SKILL.md           # 技能
```

| 内容 | 每层读取 | 合并规则 |
|---|---|---|
| 提示词 | `AGENTS.md`、`CLAUDE.md`、`AGENTS.local.md`、`CLAUDE.local.md` | 只拼接项目根之上 → 母目录的祖先段；同一目录同名文件去重；受字节预算限制 |
| MCP | `.dsh/mcp.yml`、`.dsh/mcp.yaml`、`.dsh/mcp.json`、`.mcp.json` | 同名服务器由近层整条覆盖 |
| 技能 | `.dsh/skills`、`.agents/skills` | 同名技能由近层覆盖 |
| 策略 | `.dsh/pms.yml`、`.dsh/pms.yaml`、`.dsh/pms.json` | 逐项近层优先；`disable` 累加，近层 `enable` 可取消 |

提示词段不是另起一次目录遍历，而是直接从上面这条生效层链裁出「上游实际加载之外」的层：上游按显示路径找到的项目根到 `cwd` 链先规范化成目录身份，本插件只补它没有覆盖的层。正常目录树里这就是「项目根之上」的前缀；符号链接使上游的词法链看不到某个规范祖先时，该祖先仍由本插件补齐，不会被误丢。`maxDepth` 只按 `cwd` 应用一次，`includeBoundary`、`inherit: false` 和 MCP / 技能看到的层链完全一致。没有 `.git` marker 时，DSH 把 `cwd` 当作项目根，所以 dsh-pms 负责 `cwd` 之上的祖先提示词，`cwd` 自身的文件仍由 DSH 注入。

路径身份使用 `realpath` 规范路径：边界外目录通过链接指向边界内时，链只包含解析后位于边界内的真实目录，不会把链接所在的边界外父目录带进来；边界内链接指向边界外时，`cwd` 解析后已不在边界内，按 `.git` 链处理。看板展示用户输入的显示路径，写操作和层匹配使用规范身份。

`inherit: false` 出现在哪一层，该层之上由 dsh-pms 负责的祖先提示词、MCP 与技能就都被截断；其中提示词只涉及「项目根之上 → 母目录」的祖先段，项目根之内的 `AGENTS.md` / `CLAUDE.md` 由 DSH 自带 `dsh-agent-instructions` 管理，不受本插件影响。设置页的「继承与隔离」会列出被截断的层，并标明截断点。

## 环境要求

- DSH `^0.2.2-rc.3`（见 `package.json` 的 `engines.dsh`）
- Node.js 22 或 24（CI 覆盖的版本）
- Windows、macOS 或 Linux

## 安装

### 1. 通过 DSH 插件市场（推荐）

1. 打开 **设置 → 插件**，在「实验性插件」中启用 **自定义插件索引**。
2. 进入 **发现**，点击 **添加索引源**，填入：

   ```text
   https://raw.githubusercontent.com/wer1477/dsh-pms/master/market/index.json
   ```

3. 搜索 `dsh-pms`，打开插件页确认来源为 `github.com/wer1477/dsh-pms`，然后安装。

索引是 `format: 1` 静态索引，和仓库里的 `market/index.json` 一致。

### 2. GitHub 直接安装

```sh
dsh plugin --profile web add github:wer1477/dsh-pms
```

使用 headless profile 时把 `web` 换成 `headless`：

```sh
dsh plugin --profile headless add github:wer1477/dsh-pms
```

安装后重启 DSH，在 **设置 → 分层配置** 中确认插件已加载。

### 3. npm 安装

npm 包名就是 `dsh-pms`。发布后可以按精确版本安装：

```sh
dsh plugin --profile web add dsh-pms@0.2.1
```

`dsh plugin add` 会把参数转发给该 profile 目录里的包管理器；不要在 DSH 的安装目录里直接 `npm install`，否则插件不会登记到 profile。

## 快速配置

### 全局配置 `$DSH_HOME/pms.yml`

`$DSH_HOME` 默认是 `~/.dsh`（Windows 上通常为 `%USERPROFILE%\.dsh`）。这个文件保存机器级设置，不随仓库移动：

```yaml
# $DSH_HOME/pms.yml
boundary: "$HOME"       # 母目录；显式空字符串 "" 表示回退到 .git marker 模式
includeBoundary: false  # 是否把母目录本身也算作一层
mcpLazyLoading:
  enabled: true         # false = 所有项目级服务器启动即整装挂载
  eagerServers: []      # 常驻名单：不参与延迟加载的服务器名
```

| 字段 | 说明 |
|---|---|
| `boundary` | 母目录。支持绝对路径、`$HOME`、`~`、`${HOME}`；空字符串回退到 `.git` marker 链 |
| `includeBoundary` | `true` 时母目录本身也进入链 |
| `mcpLazyLoading.enabled` | MCP 延迟加载总开关，默认 `true` |
| `mcpLazyLoading.eagerServers` | 始终整装挂载、不隐藏的服务器名 |

文件修改后热重载，无需重启 DSH。设置页顶部的母目录配置栏写入同一份文件。写入结果分三部分报告：`saved` 表示文件已落盘，`apply.state` 表示是否已应用到运行中的 Agent（`applied` / `applying` / `failed`），`reloadError` 只记录热重载失败。保存成功但应用失败时，设置页保留「重试应用」按钮；重试会重新应用失败的那一版配置，不需要再次修改文件。

### 每层策略 `.dsh/pms.yml`

策略文件只描述「这一层如何继承」，内容仍留在 `AGENTS.md`、`.dsh/mcp.yml` 和 `.dsh/skills`：

```yaml
# <项目>/.dsh/pms.yml
version: 1
inherit: false          # 截断 dsh-pms 负责的祖先提示词、MCP 与技能
mcp:
  disable: [arxiv]      # 禁用某个服务器（累加）
  enable: [docs]        # 取消上层对 docs 的禁用
skills:
  disable: [legacy-skill]
instructions:
  disable: false
  order: 0             # 本层提示词块的排序权重；默认 0
```

`instructions.order` 只作用于**本层提示词块在本插件自有祖先段内部**的先后：按数值升序排列，权重相同（包括全部使用默认 0）时保持当前「远层 → 近层」的稳定顺序；负数可提前，正数可推后。它和 `$DSH_HOME/pms.yml` / profile 里的 `instructions.order`（默认 100）不是一回事：后者是 dsh-pms 整个 system prompt section 在 DSH 全部 section 中的放置位置，不改变本插件内部文件顺序。顶层 `order` 仍作为兼容别名接受，两者同时出现时以 `instructions.order` 为准。未知键会给出警告并被忽略，坏文件不会拖垮整条链。

### MCP 配置 `.dsh/mcp.yml`

原生列表写法（`description` 会进入 `mcp_search` 的检索索引）：

```yaml
# <项目>/.dsh/mcp.yml
servers:
  - serverName: arxiv
    description: arXiv 论文检索
    transport: stdio
    command: uvx
    args: ["arxiv-mcp-server"]

  - serverName: docs
    description: 内部文档搜索
    transport: streamable-http
    url: https://mcp.example.com/mcp
```

也接受 Claude Code 的 `mcpServers` 映射写法：

```yaml
mcpServers:
  arxiv:
    command: uvx
    args: ["arxiv-mcp-server"]
```

- 字符串里的 `${NAME}` 会按 Host 环境变量展开。
- 同名服务器由最近一层整条覆盖，不做字段合并。
- 顶层列表、`servers`、`mcpServers` 三种形状都支持；SSE 传输不受支持。

### 提示词与技能

```text
<项目>/AGENTS.md
<项目>/.dsh/skills/release-check/SKILL.md
<项目>/.agents/skills/release-check/SKILL.md
```

同一层里 `.dsh/skills` 与 `.agents/skills` 都可贡献技能；同名时按层排序，近层胜出。

排序权重按每层实际配置的技能目录数动态计算（目录数 + 1 个空位），因此即使 `skillDirs` 配了 3、4、5 个或更多根，近层所有根的权重仍严格小于远层，同层内保持声明顺序。

技能发现沿用上游文件系统提供器的两种结果协议：完整发现返回数组，部分技能根失败时返回 `{ candidates, complete: false }`。dsh-pms 只在 `candidates` 上过滤 `skills.disable`，把 `complete` 和其他协议字段原样交回注册表；注册表因此不会被异常打断，也会在后续请求重试不完整的发现。

`skills.disable` 按**名称**作用于当前会话的技能目录，而不只过滤 dsh-pms 自己的链候选：被禁用的名称会以一个最低优先级的策略候选项参与合并，`modelInvocable` / `userInvocable` 均为 false，`ctx.skills.get()` 也拿不到正文（即使注册表摘要还没刷新，provider 的 `get()` 会再检查当前策略）。因此同名技能即使同时存在于默认文件系统提供器、用户目录或内置技能中，禁用后也不会从这些来源“回退”成可调用项。

## MCP 延迟加载

总开关默认开启。开启后：

1. **启动不连接**：项目级服务器不在启动时建立连接。`mcp_search` 的索引来自配置里的名称/描述和 `$DSH_HOME/cache/dsh-pms/catalog/` 下的工具目录缓存；没有缓存时只有名称与描述。
2. **按需连接**：第一次命中某个服务器时，在 Agent 下的隐藏 scope 里连接它，刷新缓存，并把工具定义克隆成带 `when` 门控的注册项。下一步 `when` 变为 true，原生 `mcp__<server>__<tool>` 带着完整参数 schema 出现。
3. **整组或精确加载**：可以按服务器整组加载，也可以按关键词或精确工具名加载。
4. **profile 服务器**：官方 `mcp-client` 已连接的 profile 行，若不在 `eagerServers`，会被从 Agent 视图遮蔽；授予时克隆原定义，执行仍委托原定义，`tools/pre-execute` 与 guard 照常生效。`eagerServers` 中的 server 不遮蔽；但被 `.dsh/pms.yml` 的 `mcp.disable` 命中的 profile server 一律遮蔽（即使也在 `eagerServers` 中），且不进入 `mcp_search` 索引。`progressive: false` 的服务器固定常驻；总开关关闭时所有项目级服务器也固定常驻。看板对这两种行显示禁用的「固定常驻」按钮并说明原因，不会发送无效的切换请求。
5. **会话恢复**：已解锁的工具按 session 写入 `plugin:dsh-pms/mcp-disclosure` 非 surface 记录，`--resume` 时恢复；项目级服务器会在后台重连。

工具目录缓存使用 **v3** 身份寻址格式：文件名由服务器名与来源/配置摘要组成，记录内也带同一身份、来源和配置指纹。读取时身份不匹配一律当作不存在；`version: 1` / `2` 的旧 `<serverName>.json` 缓存**不读取、不迁移**，因此旧缓存不会把另一个工作区或替换后的同名服务器目录带回来。探测失败是记录上的独立状态：`probeStatus`、`lastProbeAt`、`lastProbeError` 和 `lastProbeStage` 更新，上次成功目录继续可用。

会话披露记录使用 **v2**：每条包含工具名、服务器名和由规范来源与连接相关配置算出的不可逆摘要。恢复时只恢复当前来源身份完全一致的工具；同名服务器被替换或工作目录切到另一个来源后，旧记录不会授权新来源，相关克隆也会撤销。v1 记录只有工具名，仍可读取和排查，但**不会**被恢复、重连或授权，用户需要重新用 `mcp_search` 披露一次。

`mcp_search` 的输入形式：

```json
{ "server": "arxiv" }
```

```json
{ "query": "search papers by keyword" }
```

```json
{ "query": "select:mcp__exa__web_search_exa" }
```

```json
{ "query": "*" }
```

- `server`：加载该服务器的全部工具，也可与 `query` 组合，在单个服务器内搜索。
- `query`：检索工具名与描述，加载命中的工具。
- `select:`：按精确工具名加载。
- `*`：只列出服务器清单，不加载任何工具。

关闭总开关后，所有项目级服务器启动即整装挂载，profile 行保持原样（仍受 `mcp.disable` 约束），不注册 `mcp_search`。

## 设置看板

打开 **设置 → 分层配置**。顶部是母目录配置栏，下面四个 tab：

| Tab | 能做什么 |
|---|---|
| **MCP** | 查看链上每个服务器、来源层、实时/缓存工具数；切换「延迟 / 常驻」；`progressive: false` 或总开关关闭时显示固定常驻；探测服务器并写入缓存；启用或禁用 |
| **技能** | 查看每层贡献的技能与来源层；显示来自活跃 Agent 注册表的 live 结果，或手动目录的只读扫描预览；启用或禁用 |
| **提示词** | 查看每层命中的 `AGENTS.md` / `CLAUDE.md`，逐文件显示「纳入 / 截断 / 预算省略」及实际字节 |
| **继承与隔离** | 从近到远查看完整祖先链；标出隔离点与被截断层；按层「隔离此层 / 恢复继承」；把任意层设为母目录 |

母目录配置栏支持直接编辑路径、保存、设为 `$HOME`、清空回退 `.git` 模式，以及切换 `includeBoundary`。保存前会校验路径存在；写入 `$DSH_HOME/pms.yml` 后立即热重载。所有写操作都会返回新快照，面板无需手动刷新。写入回包含 `saved`、`apply` 和 `reloadError`：配置已保存但应用失败时显示失败原因与「重试应用」，不会把保存成功误报成全部生效。模式切换只重建相关 MCP 挂载；目录、边界和分层策略变化才走完整重建。

技能 tab 会标注结果的来源，避免把不同会话的技能混在一起：

- **活跃 Agent 注册表（live）**：当前目录对应一个活跃会话时，用该 Agent 的 scope 查询真实注册表，展示本次会话实际可调用的技能、会话 ID 与目录；`complete: false` 时提示发现不完整并会在下次请求重试。
- **手动目录扫描预览**：输入一个没有活跃会话的目录时，只读扫描该目录的 dsh-pms 生效层链，并明确提示“不代表当前会话实际可调用技能”；其他提供器的会话级技能不会出现在预览里。

## 跨平台支持

- 路径统一走 `lib/platform.js`：`HOME` / `USERPROFILE` 回退、`DSH_HOME` 展开、Windows 盘符与大小写不敏感比较、`/` 与 `\` 混用、`realpath` 失败时回退到词法比较；边界、marker 和父链遍历统一使用规范路径，界面保留显示路径。
- 缓存文件名会过滤 Windows 保留名（`CON`、`NUL`、`COM1` 等）与非法字符。
- CI 在 `ubuntu-latest`、`macos-latest`、`windows-latest` × Node `22`、`24` 上运行全部测试、`npm pack` 清单校验，以及从 tarball 安装后针对最低支持 DSH `0.2.2-rc.3` 与当前解析版本的导入/层引擎验证。

## 开发与测试

```sh
npm install
node --test
npm pack --dry-run
node scripts/verify-package-install.mjs   # 打包 + 两个 DSH 版本的隔离安装
node scripts/verify-dsh-web.mjs           # 需要全局 dsh；启动隔离 Web 主机
```

- `node --test` 运行 `test/*.test.mjs`，包括 `test/market-index.test.mjs` 对市场索引、已发布 SHA 与分发包元数据的校验。
- `npm pack --dry-run` 列出 tarball 内容；应只包含运行文件、`docs/DETAIL.md`、`README.md` 与 `LICENSE`，不包含 `test/`、`DevLog/`、`market/`、`.github/`、`scripts/`，尤其不能包含内部审查计划 `docs/REPAIR-PLAN.md`。
- `node scripts/verify-package-install.mjs` 会真实 `npm pack`，在临时目录分别安装最低支持 DSH `0.2.2-rc.3` 与当前 `node_modules` 解析版本，然后导入安装后的包并运行层引擎/MCP 解析冒烟测试。
- `node scripts/verify-dsh-web.mjs` 使用独立的 `$DSH_HOME`、临时工作区和假 MCP 服务器启动隔离 Web 主机，验证真实 HTTP/RPC、双向模式切换、超时、Agent 退出和会话恢复。脚本需要本机 `dsh` 与网络安装 profile 依赖。
- 浏览器半包 `client.js` 是手写 ESM，不需要构建；修改后重新加载 DSH 即可。

目录结构：

```text
dsh-pms/
├── index.js                  # 插件宿主入口
├── client.js                 # 设置页浏览器半包
├── cordis.patch.yml          # bundle patch
├── lib/                      # 层引擎、提示词、MCP、技能、面板
├── locale/                   # en / zh 元数据
├── docs/DETAIL.md            # 详细行为与已知限制（唯一发布的 docs 文件）
├── market/index.json         # DSH 插件市场 format 1 索引
├── scripts/                  # 维护脚本（不发布到 npm）
├── test/                     # node --test
└── .github/workflows/ci.yml  # 三端 × 双 Node 版本 CI
```

## 市场索引维护

`market/index.json` 的 `source.commit` 必须指向包含当前版本 `package.json` 的提交。修改版本或准备推送前运行：

```sh
npm run market:refresh
```

脚本会读取 `package.json` 的 `version` / `engines.dsh` 和默认的 `git rev-parse HEAD`，为目标提交抓取 `package.json`，核对包名、版本、`engines.dsh` 与 DSH `peerDependencies` 范围和当前发布清单一致后，才把 `version`、`publishTimestamp`、`engines.dsh` 与 Git `commit` 写入索引。用 `--commit <rev>` 可以显式指定发布提交。

**已发布版本不可移动**：同一版本再次刷新时，如果索引里的 SHA 与目标提交相同，脚本保持完全幂等（不改时间戳、不重写文件）；如果指向不同提交，脚本拒绝并提示升级版本号（例如 `0.2.0` 的修复应发布 `0.2.1`）。因此发行修复的流程是：先升级 `package.json` 版本并提交源码，再对那个提交运行刷新，最后单独提交索引更新。

Git 提交无法包含自身 SHA，所以刚提交的索引总是指向它之前的提交；这是市场索引的正常约束，不是缺少文件。刷新后重新提交即可让索引指向包含发布内容的提交。

## 排障

- **保存了但运行中的会话没变化**：看板写入回包含 `saved`、`apply` 和 `reloadError`。`apply.state: failed` 会显示原因和「重试应用」；`reloadError` 只表示热重载失败，配置文件本身已保存。
- **MCP 工具没有出现**：默认延迟加载，启动时只有 `mcp_search`。用 `mcp_search` 命中服务器后，原生 `mcp__<server>__<tool>` 在下一步才可见。`progressive: false` 或总开关关闭的服务器本来就直接常驻。
- **旧缓存看起来没生效**：v1/v2 目录缓存不会被读取；v3 缓存按服务器身份寻址。更换命令、URL、工作区或同名服务器后，旧缓存不会匹配新来源，重新探测即可生成新记录。
- **恢复会话后旧工具不可用**：v1 披露记录不携带来源，必须重新披露；v2 记录只恢复来源身份仍然一致的工具。服务器配置或工作区改变后这是预期行为。
- **技能列表提示发现不完整**：上游提供器返回 `{ candidates, complete: false }` 时，健康根里的技能仍会显示，注册表不会缓存这次结果，会在下一次请求重试；看板会明确标注。
- **看板来源**：技能 tab 的「live」来自活跃 Agent 注册表，「预览」只读扫描 dsh-pms 层链，不代表当前会话实际可调用技能。日志与缓存默认位于 `$DSH_HOME/logs/` 与 `$DSH_HOME/cache/dsh-pms/catalog/`。

## License

[MIT](LICENSE) © 2026 wer1477
