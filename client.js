/**
 * dsh-pms — browser half (hand-written bundle, no build step).
 *
 * Registers the "分层配置" section in Settings: three tabs (MCP / 技能 / 提示词),
 * one row per contribution with the level it came from, and an on/off switch for
 * servers and skills. Data comes from the host Typert remote `pmsPanel` over the
 * plain `/api/pmsPanel/<method>` channel; the panel keeps showing the previous
 * snapshot while a refresh is in flight.
 */
window.__ModuleLoader__.load({
  id: 'dsh-pms',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require('react');
    const h = React.createElement;

    const inject = ['slots'];

    const COLORS = {
      active: '#22c55e',
      inactive: '#6b7280',
      warn: '#eab308',
      error: '#ef4444',
      skill: '#a78bfa',
      policy: '#f59e0b',
    };

    const styles = {
      root: { fontSize: 13, lineHeight: 1.55 },
      header: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 10 },
      scope: { opacity: 0.75, fontSize: 12, wordBreak: 'break-all' },
      input: {
        flex: '1 1 240px',
        minWidth: 180,
        padding: '5px 8px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-subtle, #8886)',
        background: 'transparent',
        color: 'inherit',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12,
      },
      button: {
        padding: '4px 10px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-subtle, #8886)',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        fontSize: 12,
      },
      tabs: { display: 'flex', gap: 4, margin: '10px 0' },
      tab: (active) => ({
        padding: '5px 12px',
        borderRadius: 6,
        cursor: 'pointer',
        fontSize: 12,
        border: '1px solid var(--dsw-alias-border-subtle, #8886)',
        background: active ? 'var(--dsw-alias-bg-subtle, #8882)' : 'transparent',
        color: 'inherit',
        fontWeight: active ? 600 : 400,
      }),
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 12 },
      th: {
        textAlign: 'left',
        padding: '5px 6px',
        borderBottom: '1px solid var(--dsw-alias-border-subtle, #8885)',
        opacity: 0.7,
        fontWeight: 600,
        whiteSpace: 'nowrap',
      },
      td: {
        padding: '5px 6px',
        borderBottom: '1px solid var(--dsw-alias-border-subtle, #8883)',
        verticalAlign: 'top',
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, wordBreak: 'break-all' },
      badge: (color) => ({
        display: 'inline-block',
        padding: '0 6px',
        borderRadius: 999,
        border: `1px solid ${color}`,
        color,
        fontSize: 11,
        whiteSpace: 'nowrap',
      }),
      disabledRow: { opacity: 0.45 },
      muted: { opacity: 0.7, fontSize: 12 },
      warnings: { marginTop: 12, fontSize: 12, color: COLORS.warn },
      boundaryBox: {
        marginTop: 10,
        padding: '10px 12px',
        border: '1px solid var(--dsw-alias-border-subtle, #8884)',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-subtle, #8881)',
      },
      boundaryTitle: { fontSize: 12, fontWeight: 600, marginBottom: 8, opacity: 0.85 },
      boundaryRow: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
      grow: { flex: '1 1 260px', minWidth: 200 },
      check: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12 },
      notice: { marginTop: 6, fontSize: 12 },
      skillSource: {
        marginBottom: 8,
        padding: '8px 10px',
        border: '1px solid var(--dsw-alias-border-subtle, #8884)',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-subtle, #8881)',
        fontSize: 12,
        lineHeight: 1.5,
      },
      tag: (color) => ({
        display: 'inline-block',
        padding: '0 5px',
        marginRight: 4,
        borderRadius: 4,
        border: `1px solid ${color}`,
        color,
        fontSize: 10.5,
        whiteSpace: 'nowrap',
      }),
      actions: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' },
      hint: { marginBottom: 8, fontSize: 12, opacity: 0.7 },
    };

    /** Stable id for one RPC frame. */
    function newRpcId() {
      const crypto = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : undefined;
      if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
      return `rpc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }

    /**
     * Call the host remote over the plain /api channel.
     * @param method - remote method name.
     * @param args - named arguments, matching the method signature.
     * @param options - `{ acceptFailure }`: return an application-level
     *   `{ ok: false }` value instead of throwing, for operations such as a
     *   probe whose failure is itself the result to display.
     */
    async function callRemote(method, args, options) {
      const rpcId = newRpcId();
      const response = await fetch(`/api/pmsPanel/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId,
          method: `pmsPanel/${method}`,
          payload: { args: args || {} },
        }),
      });
      if (!response.ok) throw new Error(`传输失败：HTTP ${response.status}`);
      const full = await response.json();
      if (!full || full.rpcId !== rpcId) throw new Error('rpcId 校验失败');
      const result = full.result;
      if (result && result.ok === false) throw new Error(result.error || '远端返回失败');
      if (result && result.ok === true && Object.prototype.hasOwnProperty.call(result, 'value')) {
        const value = result.value;
        /* The gateway wraps every successful call as `{ ok: true, value }`; an
           application-level failure travels inside that value. A probe reports
           its own outcome as that value, so it opts out of the throw. */
        if (value && value.ok === false && options?.acceptFailure !== true) {
          throw new Error(value.error || '远端返回失败');
        }
        return value;
      }
      return result;
    }

    /** Short path for a level badge. */
    function shortPath(path) {
      if (typeof path !== 'string') return '?';
      const home = path
        .replace(/^\/home\/[^/]+/, '~')
        .replace(/^\/Users\/[^/]+/, '~')
        .replace(/^[A-Za-z]:\\Users\\[^\\/]+/i, '~')
        .replace(/^[A-Za-z]:\/Users\/[^/]+/i, '~');
      return home.length > 28 ? `…${home.slice(-27)}` : home;
    }

    function layerBadge(layer, depth) {
      if (layer === null || layer === undefined) {
        return h('span', { style: styles.badge(COLORS.inactive) }, 'profile');
      }
      return h(
        'span',
        { style: styles.badge('#3b82f6'), title: layer },
        `${depth === null || depth === undefined ? 'L?' : `L${depth}`} · ${shortPath(layer)}`,
      );
    }

    function stateLabel(kind, row) {
      if (row.disabled) return { text: '已禁用', color: COLORS.inactive };
      const connection = row.connection;
      if (connection && typeof connection === 'object') {
        if (connection.state === 'connecting') return { text: '连接中…', color: COLORS.warn };
        if (connection.state === 'reconnecting') {
          return {
            text: `重连中（${connection.attempt ?? '?'}/${connection.maxAttempts ?? '?'}）`,
            color: COLORS.warn,
            title: connection.lastError,
          };
        }
        if (connection.state === 'waiting-credentials') {
          return { text: '等待凭据', color: COLORS.warn, title: connection.lastError };
        }
        if (connection.state === 'failed') {
          return { text: '连接失败', color: COLORS.error, title: connection.lastError };
        }
        if (connection.state === 'closed') {
          return { text: '未连接', color: COLORS.inactive, title: connection.result?.cleanupError };
        }
      }
      if (connection && connection.state === 'connected' && row.loadingMode === 'eager') {
        return { text: '已连接', color: COLORS.active };
      }
      if (row.runtimeError) {
        return {
          text: row.runtimeStage === 'connect' ? '连接失败' : '启动失败',
          color: COLORS.error,
          title: row.runtimeError,
        };
      }
      if (row.catalogProbeStatus === 'failed' || row.catalogOk === false) {
        return {
          text: `探测失败${row.catalogStage ? `（${row.catalogStage}）` : ''}`,
          color: COLORS.error,
          title: row.catalogMessage || undefined,
        };
      }
      if (row.catalogOk === null || row.catalogOk === undefined) return { text: '未探测', color: COLORS.warn };
      return { text: '可用', color: COLORS.active };
    }

    function Cell(props) {
      return h('td', { style: props.mono ? { ...styles.td, ...styles.mono } : styles.td, title: props.title }, props.children);
    }

    function Row(props) {
      return h('tr', { style: props.dim ? styles.disabledRow : undefined }, props.children);
    }

    function Toggle(props) {
      const disabled = props.disabled === true;
      return h(
        'button',
        {
          style: { ...styles.button, borderColor: disabled ? COLORS.inactive : COLORS.active, color: disabled ? COLORS.inactive : COLORS.active },
          onClick: props.onClick,
          disabled: props.busy,
          title: disabled ? '点击启用' : '点击禁用',
        },
        disabled ? '启用' : '禁用',
      );
    }

    function McpTable(props) {
      const rows = props.rows || [];
      const busy = props.busy && typeof props.busy === 'object' ? props.busy : {};
      const lazy = {
        enabled: !props.lazy || props.lazy.enabled !== false,
        eagerServers: Array.isArray(props.lazy && props.lazy.eagerServers) ? props.lazy.eagerServers : [],
      };
      const header = h('div', { style: { ...styles.header, marginBottom: 8 } },
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
          h('input', {
            type: 'checkbox',
            checked: lazy.enabled,
            disabled: busy.lazy !== undefined,
            onChange: (event) => props.onSetLazy(event.target.checked),
          }),
          'MCP 延迟加载（按需解锁工具）'),
        h('span', { style: styles.muted }, lazy.enabled
          ? (lazy.eagerServers.length > 0 ? `常驻：${lazy.eagerServers.join('、')}` : '全部服务器按需加载')
          : '总开关关闭，全部常驻'));
      if (rows.length === 0) {
        return h('div', null, header, h('div', { style: styles.muted }, '这个目录链没有声明 MCP 服务器。'));
      }
      return h('div', null, header, h(
        'table',
        { style: styles.table },
        h('thead', null, h('tr', null,
          h('th', { style: styles.th }, '服务器'),
          h('th', { style: styles.th }, '层级'),
          h('th', { style: styles.th }, '传输'),
          h('th', { style: styles.th }, '工具'),
          h('th', { style: styles.th }, '状态'),
          h('th', { style: styles.th }, '加载'),
          h('th', { style: styles.th }, '开关'),
        )),
        h('tbody', null, rows.map((row) => {
          const state = stateLabel('mcp', row);
          const isLazy = row.loadingMode === undefined
            ? !lazy.eagerServers.includes(row.server)
            : row.loadingMode === 'lazy';
          const modeBusy = busy[`mcp:${row.server}`] !== undefined;
          const probeBusy = busy[`probe:${row.server}`] !== undefined;
          const modeLocked = row.canToggleMode === false || row.modeLocked === true;
          const modeTitle = row.modeReason
            || (isLazy ? '点击设为常驻' : '点击设为延迟');
          return h(Row, { key: `${row.kind}:${row.server}`, dim: row.disabled },
            h(Cell, null,
              h('div', null, row.server),
              row.description ? h('div', { style: styles.muted }, row.description) : null,
              !row.disabled && row.kind === 'global' && row.shadowed !== null && row.shadowed !== undefined
                ? h('div', { style: styles.muted }, row.shadowed ? '按需：工具由 mcp_search 解锁' : '常驻：作用域遮蔽已解除')
                : null),
            h(Cell, null, layerBadge(row.layer, row.layerDepth)),
            h(Cell, { mono: true, title: row.endpoint }, row.transport === 'stdio' ? `stdio · ${row.endpoint}` : `http · ${row.endpoint}`),
            h(Cell, { title: row.catalogSource === 'live' ? '实时注册表' : row.catalogSource === 'cache' ? '本地缓存' : '尚无目录' },
              row.toolCount === null ? '—'
                : row.liveToolCount !== null && row.liveToolCount !== undefined
                    && row.cachedToolCount !== null && row.cachedToolCount !== undefined
                    && row.liveToolCount !== row.cachedToolCount
                  ? `${row.liveToolCount}（缓存 ${row.cachedToolCount}）`
                  : String(row.toolCount)),
            h(Cell, null, h('span', { style: { color: state.color }, title: state.title }, state.text)),
            h(Cell, null,
              lazy.enabled
                ? h('button', {
                    style: {
                      ...styles.button,
                      borderColor: modeLocked ? COLORS.inactive : isLazy ? COLORS.warn : COLORS.active,
                      color: modeLocked ? COLORS.inactive : isLazy ? COLORS.warn : COLORS.active,
                    },
                    disabled: modeBusy || modeLocked,
                    title: modeTitle,
                    'data-server': row.server,
                    'data-action': 'mode',
                    onClick: () => { if (!modeLocked) props.onSetEager(row, isLazy); },
                  }, modeBusy ? '切换中…' : modeLocked ? '固定常驻' : isLazy ? '延迟' : '常驻')
                : h('span', { style: styles.muted, title: row.modeReason || 'MCP 延迟加载总开关已关闭' }, '常驻')),
            h(Cell, null,
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                h(Toggle, {
                  disabled: row.disabled,
                  busy: modeBusy || probeBusy,
                  onClick: () => props.onToggle(row, !row.disabled),
                }),
                row.canProbe && (row.toolCount === null
                  || row.catalogOk === false
                  || row.catalogProbeStatus === 'failed'
                  || row.runtimeError)
                  ? h('button', {
                      style: styles.button,
                      disabled: modeBusy || probeBusy,
                      onClick: () => props.onProbe(row),
                      title: '连接一次，读回工具清单并缓存',
                      'data-server': row.server,
                      'data-action': 'probe',
                    }, probeBusy ? '探测中…' : '探测')
                  : null,
              )),
          );
        })),
      ));
    }

    function SkillDiscoveryNote(props) {
      const discovery = props.discovery;
      if (!discovery) return null;
      const live = discovery.mode === 'live';
      const complete = discovery.complete;
      const details = [];
      if (live) {
        details.push(`会话 ${discovery.sessionId || '—'} 的 Agent 作用域`);
      } else {
        details.push('仅扫描 dsh-pms 层链，不代表当前会话实际可调用技能；其他提供器的技能不会显示');
      }
      if (discovery.cwd) details.push(`cwd ${discovery.cwd}`);
      if (complete === false) {
        details.push(live
          ? '部分技能根未完成检查；注册表会保留可用结果并在下一次请求重试'
          : '部分技能根未完成检查；已保留其余可用结果');
      }
      if (discovery.error) details.push(`读取失败：${discovery.error}`);
      return h('div', {
        style: styles.skillSource,
        'data-skill-discovery': discovery.mode,
      },
        h('div', { style: { color: live ? COLORS.active : COLORS.warn, fontWeight: 600 } },
          live ? '技能来源：活跃 Agent 注册表（live）' : '技能来源：手动目录扫描预览'),
        h('div', { style: styles.muted }, details.join(' · ')),
      );
    }

    function SkillTable(props) {
      const rows = props.rows || [];
      const busy = props.busy && typeof props.busy === 'object' ? props.busy : {};
      const table = rows.length === 0
        ? h('div', { style: styles.muted }, props.discovery && props.discovery.mode === 'preview'
          ? '这个目录的 dsh-pms 层链没有可用的技能。'
          : '这个目录链没有可用的技能。')
        : h(
          'table',
          { style: styles.table },
          h('thead', null, h('tr', null,
            h('th', { style: styles.th }, '技能'),
            h('th', { style: styles.th }, '层级'),
            h('th', { style: styles.th }, '来源'),
            h('th', { style: styles.th }, '可调用'),
            h('th', { style: styles.th }, '开关'),
          )),
          h('tbody', null, rows.map((row) => h(Row, { key: row.name },
            h(Cell, null,
              h('div', null, row.name),
              row.description ? h('div', { style: styles.muted }, row.description) : null,
              row.discovery === 'preview' ? h('div', { style: styles.muted }, '预览扫描') : null),
            h(Cell, null, layerBadge(row.layer, row.layerDepth)),
            h(Cell, { mono: true }, row.source || '—',
              row.provider && row.provider !== row.source ? h('div', { style: styles.muted }, row.provider) : null),
            h(Cell, null, row.modelInvocable === false ? (row.userInvocable === false ? '关闭' : '仅用户') : '可用'),
            h(Cell, null, h(Toggle, {
              disabled: row.disabled,
              busy: busy[`skills:${row.name}`] !== undefined,
              onClick: () => props.onToggle(row, !row.disabled),
            })),
          ))),
        );
      return h('div', null, h(SkillDiscoveryNote, { discovery: props.discovery }), table);
    }

    function InstructionTable(props) {
      const data = props.data || {};
      const rows = data.rows || [];
      const counts = rows.reduce((total, row) => {
        const status = row.status || (row.included === false ? 'omitted' : 'included');
        total[status] = (total[status] || 0) + 1;
        return total;
      }, {});
      const statusText = (row) => {
        const status = row.status || (row.included === false ? 'omitted' : 'included');
        if (status === 'truncated') return '截断';
        if (status === 'omitted') {
          if (row.reason === 'disabled') return '已禁用';
          if (row.reason === 'duplicate' || row.reason === 'shipped-duplicate') return '重复';
          if (row.reason === 'source-limit') return '超过源上限';
          if (row.reason === 'unreadable') return '读取失败';
          return '预算省略';
        }
        return '纳入';
      };
      const statusColor = (row) => {
        const status = row.status || (row.included === false ? 'omitted' : 'included');
        if (status === 'truncated') return COLORS.warn;
        if (status === 'omitted') return COLORS.inactive;
        return COLORS.active;
      };
      const head = h('div', { style: { ...styles.muted, marginBottom: 8 } },
        `本次渲染 ${data.renderedBytes ?? 0} 字节`,
        ` · 纳入 ${counts.included || 0}`,
        ` · 截断 ${counts.truncated || 0}`,
        ` · 省略 ${counts.omitted || 0}`,
        data.truncated ? ' · 已被预算截断' : '',
        data.levels && data.levels.length ? ` · 覆盖层级 ${data.levels.length} 个` : '');
      if (rows.length === 0) {
        return h('div', null, head, h('div', { style: styles.muted }, '这一层链上没有落在「项目根之上」的 AGENTS.md。'));
      }
      return h('div', null, head, h(
        'table',
        { style: styles.table },
        h('thead', null, h('tr', null,
          h('th', { style: styles.th }, '文件'),
          h('th', { style: styles.th }, '层级'),
          h('th', { style: styles.th }, '字节'),
          h('th', { style: styles.th }, '状态'),
        )),
        h('tbody', null, rows.map((row) => {
          const status = row.status || (row.included === false ? 'omitted' : 'included');
          const bytes = status === 'truncated' && row.includedBytes !== undefined
            ? `${row.includedBytes} / ${row.bytes}`
            : String(row.bytes);
          return h(Row, { key: row.path, dim: status === 'omitted' },
            h(Cell, { mono: true, title: row.path }, row.displayPath || row.path),
            h(Cell, null, layerBadge(row.layer, row.layerDepth)),
            h(Cell, null, bytes),
            h(Cell, null, h('span', { style: { color: statusColor(row) } }, statusText(row))),
          );
        })),
      ));
    }

    /** Human-readable source of the effective boundary. */
    function boundarySourceText(boundary) {
      if (!boundary) return '未知';
      if (boundary.source === 'global') return '$DSH_HOME/pms.yml';
      if (boundary.source === 'plugin') return '插件配置';
      return '内置默认';
    }

    /**
     * The boundary editor above the tabs.
     *
     * Saving writes `$DSH_HOME/pms.yml` through the host remote and uses the
     * returned snapshot, so the chain/tab below updates in the same render.
     */
    function BoundaryBar(props) {
      const boundary = props.boundary || {};
      const [input, setInput] = React.useState(typeof boundary.raw === 'string' ? boundary.raw : '');
      React.useEffect(() => {
        setInput(typeof boundary.raw === 'string' ? boundary.raw : '');
      }, [boundary.raw]);
      const busyKeys = props.busy && typeof props.busy === 'object' ? props.busy : {};
      const busy = busyKeys.boundary !== undefined
        || Object.keys(busyKeys).some((key) => key.startsWith('boundary:'));
      const include = boundary.includeBoundary === true;
      const apply = (nextBoundary, nextInclude) => {
        if (busy) return Promise.resolve(null);
        return Promise.resolve().then(() => props.onApply(nextBoundary, nextInclude));
      };
      const modeText = boundary.mode === 'boundary' ? '母目录模式' : '.git 模式';
      const resolved = boundary.path ? `解析：${boundary.path}` : '解析：—';
      const display = boundary.displayPath && boundary.displayPath !== boundary.path
        ? ` · 显示：${boundary.displayPath}`
        : '';
      const outside = boundary.mode === 'marker' && typeof boundary.raw === 'string' && boundary.raw.length > 0
        ? '配置的母目录不在当前目录之上，本次按 .git 链计算。'
        : '';
      return h('div', { style: styles.boundaryBox },
        h('div', { style: styles.boundaryTitle }, '母目录配置'),
        h('div', { style: styles.boundaryRow },
          h('input', {
            style: { ...styles.input, ...styles.grow },
            value: input,
            placeholder: '输入目录，或 $HOME / ~；留空使用 .git 模式',
            disabled: busy,
            onChange: (event) => setInput(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter' && !busy) apply(input.trim(), include); },
          }),
          h('button', { style: { ...styles.button, fontWeight: 600 }, disabled: busy, onClick: () => apply(input.trim(), include) }, busy ? '保存中…' : '保存'),
          h('button', { style: styles.button, disabled: busy, onClick: () => { setInput('$HOME'); apply('$HOME', include); } }, '设为 $HOME'),
          h('button', { style: styles.button, disabled: busy, onClick: () => { setInput(''); apply('', include); } }, '清空（.git 模式）'),
        ),
        h('div', { style: { ...styles.boundaryRow, marginTop: 8 } },
          h('label', { style: styles.check },
            h('input', {
              type: 'checkbox',
              checked: include,
              disabled: busy,
              onChange: (event) => apply(typeof boundary.raw === 'string' ? boundary.raw : input.trim(), event.target.checked),
            }),
            '包含母目录本身（includeBoundary）'),
          h('span', { style: styles.muted }, `模式：${modeText} · ${resolved}${display} · 来源：${boundarySourceText(boundary)}`),
        ),
        outside ? h('div', { style: styles.muted }, outside) : null,
      );
    }

    /** Tags for the configuration kinds one level actually contributed. */
    function configTags(config) {
      const tags = [];
      if (!config) return tags;
      if (config.instructions) tags.push(['提示词', '#3b82f6']);
      if (config.mcp) tags.push(['MCP', COLORS.active]);
      if (config.skills) tags.push(['技能', COLORS.skill]);
      if (config.policy) tags.push(['pms.yml', COLORS.policy]);
      return tags;
    }

    /** One chain row's merge state. */
    function layerState(layer) {
      if (layer.cutOff) return { text: '已截断', color: COLORS.inactive };
      if (layer.isolated) return { text: '隔离点', color: COLORS.warn };
      return { text: '生效', color: COLORS.active };
    }

    /**
     * The full ancestor chain, near to far, with the cutoff made visible.
     *
     * A cutoff row stays in the list (greyed) so it is obvious which directories
     * a nearer `inherit: false` is hiding; the layer that declares the cutoff
     * remains an active row.
     */
    function InheritanceTable(props) {
      const rows = props.rows || [];
      const busy = props.busy && typeof props.busy === 'object' ? props.busy : {};
      if (rows.length === 0) return h('div', { style: styles.muted }, '这个目录没有可展示的祖先链。');
      return h('div', null,
        h('div', { style: styles.hint }, '从近到远排列：L0 是当前目录。被更近层隔离截断的上层灰显并标注「已截断」，不再参与 MCP、技能与提示词合并。'),
        h('table', { style: styles.table },
          h('thead', null, h('tr', null,
            h('th', { style: styles.th }, '层'),
            h('th', { style: styles.th }, '目录'),
            h('th', { style: styles.th }, '命中配置'),
            h('th', { style: styles.th }, '状态'),
            h('th', { style: styles.th }, '操作'),
          )),
          h('tbody', null, rows.map((layer) => {
            const state = layerState(layer);
            const tags = configTags(layer.config);
            const inheritBusy = busy[`inherit:${layer.dir}`] !== undefined;
            const boundaryBusy = busy[`boundary:${layer.dir}`] !== undefined;
            const shownPath = layer.displayPath || layer.dir;
            return h('tr', { key: layer.dir, style: layer.active ? undefined : styles.disabledRow },
              h(Cell, null,
                h('span', { style: styles.badge(layer.active ? '#3b82f6' : COLORS.inactive) },
                  layer.depth === null || layer.depth === undefined ? '—' : `L${layer.depth}`),
                layer.depth === 0 ? h('span', { style: { ...styles.muted, marginLeft: 4 } }, '当前目录') : null,
                layer.isBoundary ? h('span', { style: { ...styles.muted, marginLeft: 4 } }, '母目录') : null,
              ),
              h(Cell, { mono: true, title: shownPath }, shortPath(shownPath)),
              h(Cell, null, tags.length === 0
                ? h('span', { style: styles.muted }, '—')
                : tags.map((tag) => h('span', { key: tag[0], style: styles.tag(tag[1]) }, tag[0]))),
              h(Cell, null, h('span', { style: { color: state.color } }, state.text)),
              h(Cell, null, h('div', { style: styles.actions },
                h('button', {
                  style: {
                    ...styles.button,
                    borderColor: layer.isolated ? COLORS.active : COLORS.warn,
                    color: layer.isolated ? COLORS.active : COLORS.warn,
                  },
                  disabled: inheritBusy || !layer.active,
                  title: layer.active
                    ? (layer.isolated ? '移除该层的 inherit: false，恢复向上继承' : '在该层写入 inherit: false，截断更上层')
                    : '该层已被更近的隔离截断，需先恢复近层才能影响结果',
                  'data-dir': layer.dir,
                  'data-action': 'inherit',
                  onClick: () => props.onInherit(layer, !layer.isolated),
                }, inheritBusy ? '处理中…' : layer.isolated ? '恢复继承' : '隔离此层'),
                layer.isBoundary
                  ? h('span', { style: styles.badge(COLORS.inactive) }, '当前母目录')
                  : h('button', {
                      style: styles.button,
                      disabled: boundaryBusy,
                      title: '把这一层写成全局母目录',
                      'data-dir': layer.dir,
                      'data-action': 'boundary',
                      onClick: () => props.onSetBoundary(layer),
                    }, boundaryBusy ? '设置中…' : '设为母目录'),
              )),
            );
          })),
        ),
      );
    }

    function PmsPanel() {
      const [state, setState] = React.useState({ phase: 'idle', data: null, error: null });
      const [tab, setTab] = React.useState('mcp');
      const [cwdInput, setCwdInput] = React.useState('');
      const [busy, setBusy] = React.useState({});
      const [notice, setNotice] = React.useState(null);

      /* View identity: every directory switch or refresh gets a new token, and
         every query/write gets a commit sequence. A late response may update
         neither a newer view nor a newer operation's feedback. */
      const viewRef = React.useRef({ token: 0, key: 'session', cwd: '', requested: 'session' });
      const queryRef = React.useRef(0);
      const commitRef = React.useRef(0);
      const snapshotSeqRef = React.useRef(0);
      const feedbackRef = React.useRef(0);
      const busySeqRef = React.useRef(0);
      const pendingRef = React.useRef(new Map());
      const aliveRef = React.useRef(true);

      React.useEffect(() => {
        aliveRef.current = true;
        return () => { aliveRef.current = false; };
      }, []);

      /** Start one busy target; an exclusive key ignores a duplicate click. */
      const beginBusy = React.useCallback((key, exclusive) => {
        if (exclusive !== false && pendingRef.current.has(key)) return undefined;
        const token = busySeqRef.current + 1;
        busySeqRef.current = token;
        pendingRef.current.set(key, token);
        setBusy((current) => ({ ...current, [key]: token }));
        return token;
      }, []);

      /** Clear only the request that still owns the key. */
      const endBusy = React.useCallback((key, token) => {
        if (token === undefined) return;
        if (pendingRef.current.get(key) === token) pendingRef.current.delete(key);
        setBusy((current) => {
          if (current[key] !== token) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      }, []);

      const load = React.useCallback((cwd) => {
        const trimmed = typeof cwd === 'string' ? cwd.trim() : '';
        const nextView = {
          token: viewRef.current.token + 1,
          key: trimmed.length > 0 ? `manual:${trimmed}` : 'session',
          cwd: trimmed,
          requested: trimmed.length > 0 ? 'manual' : 'session',
        };
        viewRef.current = nextView;
        const query = queryRef.current + 1;
        queryRef.current = query;
        const commit = commitRef.current + 1;
        commitRef.current = commit;
        feedbackRef.current += 1;
        setNotice(null);
        const busyToken = beginBusy('query', false);
        setState((current) => ({ ...current, phase: current.data ? 'refreshing' : 'loading', error: null }));
        const request = nextView.requested === 'manual'
          ? callRemote('statusAt', { cwd: nextView.cwd })
          : callRemote('status', {});
        return Promise.resolve(request)
          .then((data) => {
            if (!aliveRef.current) return;
            if (query !== queryRef.current || viewRef.current.token !== nextView.token) return;
            if (commit < snapshotSeqRef.current) return;
            snapshotSeqRef.current = commit;
            setState({ phase: 'ready', data, error: null });
          })
          .catch((error) => {
            if (!aliveRef.current) return;
            if (query !== queryRef.current || viewRef.current.token !== nextView.token) return;
            if (commit < snapshotSeqRef.current) return;
            setState((current) => ({
              ...current,
              phase: current.data ? 'ready' : 'error',
              error: String((error && error.message) || error),
            }));
          })
          .finally(() => endBusy('query', busyToken));
      }, [beginBusy, endBusy]);

      React.useEffect(() => {
        load('');
      }, [load]);

      /**
       * One write operation.
       *
       * The host returns the snapshot for the directory the user is viewing and
       * the separate saved/apply result in the same round-trip, so this never
       * issues a second status request after a successful write. A failed apply
       * keeps the snapshot (the file is committed) and offers the same write as
       * a retry.
       */
      const runWrite = React.useCallback(function runWrite(options) {
        const key = options.key;
        const view = viewRef.current;
        if (pendingRef.current.has(key)) return Promise.resolve({ ok: false, skipped: true });
        const commit = commitRef.current + 1;
        commitRef.current = commit;
        const feedback = feedbackRef.current + 1;
        feedbackRef.current = feedback;
        const busyToken = beginBusy(key, true);
        if (busyToken === undefined) return Promise.resolve({ ok: false, skipped: true });
        setNotice({ kind: 'muted', text: options.pendingText || '保存中…' });
        const payload = { ...(options.args || {}) };
        if (view.requested === 'manual') payload.cwdChoice = view.cwd;
        return Promise.resolve()
          .then(() => callRemote(options.method, payload, { acceptFailure: options.allowFailure === true }))
          .then((result) => {
            if (!result || (result.ok === false && options.allowFailure !== true)) {
              throw new Error((result && result.error) || '远端返回失败');
            }
            if (!aliveRef.current) return result;
            const snapshot = result.snapshot;
            if (viewRef.current.token === view.token && commit >= snapshotSeqRef.current && snapshot && snapshot.ok) {
              snapshotSeqRef.current = commit;
              setState({ phase: 'ready', data: snapshot, error: null });
            }
            if (feedback === feedbackRef.current && typeof options.describe === 'function') {
              const described = options.describe(result);
              if (described) setNotice(described);
            } else if (feedback === feedbackRef.current) {
              const apply = result.apply
                || (result.reloadError ? { state: 'failed', error: result.reloadError } : { state: 'applied' });
              if (apply.state === 'failed' || result.reloadError) {
                const reason = apply.error || result.reloadError || '未知错误';
                setNotice({
                  kind: 'error',
                  text: `已保存，但热重载失败：${reason}`,
                  retry: () => runWrite(options),
                });
              } else if (apply.state === 'applying') {
                setNotice({ kind: 'muted', text: '已保存，正在应用到运行中的 Agent…' });
              } else {
                setNotice({ kind: 'ok', text: options.successText || '已保存并应用' });
              }
            }
            if ((!snapshot || !snapshot.ok) && options.refresh && aliveRef.current
                && viewRef.current.token === view.token) {
              const current = viewRef.current;
              load(current.requested === 'manual' ? current.cwd : '');
            }
            return result;
          })
          .catch((error) => {
            const message = String((error && error.message) || error);
            if (aliveRef.current && feedback === feedbackRef.current) {
              setNotice({
                kind: 'error',
                text: `操作失败：${message}`,
                retry: () => runWrite(options),
              });
            }
            return { ok: false, error: message };
          })
          .finally(() => endBusy(key, busyToken));
      }, [beginBusy, endBusy, load]);

      const applyBoundary = React.useCallback((boundary, includeBoundary) => runWrite({
        key: 'boundary',
        method: 'setBoundary',
        args: { boundary, includeBoundary },
        pendingText: '保存母目录…',
        successText: '母目录已保存并应用',
      }), [runWrite]);

      const setInherit = React.useCallback((layer, inherit) => runWrite({
        key: `inherit:${layer.dir}`,
        method: 'setLayerInherit',
        args: { dir: layer.dir, inherit },
        pendingText: '写入继承设置…',
        successText: inherit ? '已恢复继承并应用' : '已隔离该层并应用',
      }), [runWrite]);

      const setBoundaryTo = React.useCallback((layer) => {
        const include = state.data && state.data.boundary
          ? state.data.boundary.includeBoundary === true
          : false;
        return runWrite({
          key: `boundary:${layer.dir}`,
          method: 'setBoundary',
          args: { boundary: layer.dir, includeBoundary: include },
          pendingText: '设置母目录…',
          successText: '母目录已保存并应用',
        });
      }, [state.data, runWrite]);

      const probeRow = React.useCallback((row) => runWrite({
        key: `probe:${row.server}`,
        method: 'probe',
        args: { serverName: row.server },
        pendingText: '正在探测服务器…',
        allowFailure: true,
        refresh: true,
        describe: (result) => {
          if (result.connected === true) {
            const count = typeof result.toolCount === 'number' ? result.toolCount : 0;
            const cached = result.catalogWritten === false ? '（目录缓存未写入）' : '';
            return { kind: 'ok', text: `探测完成：已连接，读取 ${count} 个工具${cached}` };
          }
          const stage = result.stage ? `（${result.stage}）` : '';
          return { kind: 'error', text: `探测失败${stage}：${result.error || '未知错误'}` };
        },
      }), [runWrite]);

      const toggle = React.useCallback((kind, row, disabled) => {
        const name = kind === 'mcp' ? row.server : row.name;
        return runWrite({
          key: `${kind}:${name}`,
          method: 'setDisabled',
          args: { kind, name, disabled },
          pendingText: kind === 'mcp' ? '保存服务器开关…' : '保存技能开关…',
          successText: disabled ? '已禁用并应用' : '已启用并应用',
        });
      }, [runWrite]);

      const setLazyLoading = React.useCallback((enabled) => runWrite({
        key: 'lazy',
        method: 'setLazyLoading',
        args: { enabled },
        pendingText: enabled ? '正在恢复延迟加载…' : '正在切换为常驻…',
        successText: enabled ? '已开启延迟加载并应用' : '已切换为全部常驻并应用',
      }), [runWrite]);

      const setServerEager = React.useCallback((row, isLazy) => runWrite({
        key: `mcp:${row.server}`,
        method: 'setServerEager',
        /* The button reports the current state: lazy → target eager=true,
           eager → target eager=false. */
        args: { serverName: row.server, eager: isLazy === true },
        pendingText: '正在切换加载模式…',
        successText: isLazy ? '已切换为常驻并应用' : '已切换为延迟并应用',
      }), [runWrite]);

      const retryApply = React.useCallback(() => runWrite({
        key: 'retry-apply',
        method: 'retryApply',
        args: {},
        pendingText: '正在重试应用…',
        successText: '已重新应用配置',
        refresh: true,
      }), [runWrite]);

      const data = state.data;
      const tabs = [
        { id: 'mcp', label: data ? `MCP (${(data.mcp || []).length})` : 'MCP' },
        { id: 'skills', label: data
          ? `技能 (${(data.skills || []).length})${data.skillDiscovery?.mode === 'preview' ? ' · 预览' : ''}`
          : '技能' },
        { id: 'instructions', label: '提示词' },
        { id: 'inheritance', label: data ? `继承与隔离 (${(data.inheritanceChain || []).length})` : '继承与隔离' },
      ];

      return h('div', { style: styles.root },
        h('div', { style: styles.header },
          h('input', {
            style: styles.input,
            value: cwdInput,
            placeholder: '可选：输入一个目录，查看它的分层配置',
            onChange: (event) => setCwdInput(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') load(cwdInput); },
          }),
          h('button', { style: styles.button, onClick: () => load(cwdInput) }, state.phase === 'refreshing' ? '刷新中…' : '刷新'),
          h('button', {
            style: styles.button,
            onClick: () => { setCwdInput(''); load(''); },
          }, '跟随会话'),
        ),
        data && data.scope
          ? h('div', { style: styles.scope },
              `当前视图：${data.scope.cwd}${data.scope.boundary ? `（边界 ${data.scope.boundary}）` : '（未配置边界）'}`,
              data.scope.requested === 'manual' ? ' · 手动指定' : ' · 跟随最近会话')
          : null,
        data && data.boundary
          ? h(BoundaryBar, { boundary: data.boundary, busy, onApply: applyBoundary })
          : null,
        data && data.apply && data.apply.state === 'applying'
          ? h('div', { style: { ...styles.muted, marginTop: 8 } }, '正在应用配置到运行中的 Agent…')
          : null,
        data && data.apply && data.apply.state === 'failed'
          ? h('div', { style: { color: COLORS.error, marginTop: 8 } },
              h('span', null, `上次应用失败：${data.apply.error || '未知错误'}（配置已保存）`),
              h('button', {
                style: { ...styles.button, marginLeft: 8 },
                onClick: retryApply,
              }, '重试应用'))
          : null,
        notice
          ? h('div', { style: { ...styles.notice, marginTop: 8, color: notice.kind === 'error' ? COLORS.error : notice.kind === 'ok' ? COLORS.active : COLORS.inactive } },
              h('span', null, notice.text),
              notice.retry ? h('button', { style: { ...styles.button, marginLeft: 8 }, onClick: notice.retry }, '重试') : null)
          : null,
        state.error ? h('div', { style: { color: COLORS.error, marginTop: 8 } }, `操作失败：${state.error}`) : null,
        state.phase === 'loading' ? h('div', { style: { ...styles.muted, marginTop: 10 } }, '正在读取分层配置…') : null,
        data
          ? h('div', null,
              h('div', { style: styles.tabs }, tabs.map((entry) => h('button', {
                key: entry.id,
                style: styles.tab(tab === entry.id),
                onClick: () => setTab(entry.id),
              }, entry.label))),
              tab === 'mcp' ? h(McpTable, {
                rows: data.mcp,
                lazy: data.mcpLazyLoading,
                busy,
                onToggle: (row, disabled) => toggle('mcp', row, disabled),
                onProbe: (row) => probeRow(row),
                onSetLazy: setLazyLoading,
                onSetEager: setServerEager,
              }) : null,
              tab === 'skills' ? h(SkillTable, {
                rows: data.skills,
                discovery: data.skillDiscovery,
                busy,
                onToggle: (row, disabled) => toggle('skills', row, disabled),
              }) : null,
              tab === 'instructions' ? h(InstructionTable, { data: data.instructions }) : null,
              tab === 'inheritance' ? h(InheritanceTable, {
                rows: data.inheritanceChain,
                busy,
                onInherit: setInherit,
                onSetBoundary: setBoundaryTo,
              }) : null,
              data.warnings && data.warnings.length
                ? h('div', { style: styles.warnings }, data.warnings.map((warning, index) => h('div', { key: index }, `· ${warning}`)))
                : null,
            )
          : null,
      );
    }

    function apply(ctx) {
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          { name: 'settings.section', id: 'pms', order: 20, label: () => '分层配置' },
          PmsPanel,
        ),
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
