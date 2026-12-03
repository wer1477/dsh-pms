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
     */
    async function callRemote(method, args) {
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
      if (result && result.ok === true && Object.prototype.hasOwnProperty.call(result, 'value')) return result.value;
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
      if (row.catalogOk === false) return { text: `探测失败${row.catalogStage ? `（${row.catalogStage}）` : ''}`, color: COLORS.error };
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
      const lazy = {
        enabled: !props.lazy || props.lazy.enabled !== false,
        eagerServers: Array.isArray(props.lazy && props.lazy.eagerServers) ? props.lazy.eagerServers : [],
      };
      const header = h('div', { style: { ...styles.header, marginBottom: 8 } },
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
          h('input', {
            type: 'checkbox',
            checked: lazy.enabled,
            disabled: props.busy === '__lazy__',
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
          return h(Row, { key: `${row.kind}:${row.server}`, dim: row.disabled },
            h(Cell, null, h('div', null, row.server), row.description ? h('div', { style: styles.muted }, row.description) : null),
            h(Cell, null, layerBadge(row.layer, row.layerDepth)),
            h(Cell, { mono: true, title: row.endpoint }, row.transport === 'stdio' ? `stdio · ${row.endpoint}` : `http · ${row.endpoint}`),
            h(Cell, { title: row.catalogSource === 'live' ? '实时注册表' : row.catalogSource === 'cache' ? '本地缓存' : '尚无目录' },
              row.toolCount === null ? '—'
                : row.liveToolCount !== null && row.liveToolCount !== undefined
                    && row.cachedToolCount !== null && row.cachedToolCount !== undefined
                    && row.liveToolCount !== row.cachedToolCount
                  ? `${row.liveToolCount}（缓存 ${row.cachedToolCount}）`
                  : String(row.toolCount)),
            h(Cell, null, h('span', { style: { color: state.color } }, state.text)),
            h(Cell, null,
              lazy.enabled
                ? h('button', {
                    style: { ...styles.button, borderColor: isLazy ? COLORS.warn : COLORS.active, color: isLazy ? COLORS.warn : COLORS.active },
                    disabled: props.busy === row.server,
                    title: isLazy ? '点击设为常驻' : '点击设为延迟',
                    onClick: () => props.onSetEager(row, !isLazy),
                  }, isLazy ? '延迟' : '常驻')
                : h('span', { style: styles.muted }, '常驻')),
            h(Cell, null,
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                h(Toggle, {
                  disabled: row.disabled,
                  busy: props.busy === row.server,
                  onClick: () => props.onToggle(row, !row.disabled),
                }),
                row.canProbe && (row.toolCount === null || row.catalogOk === false)
                  ? h('button', {
                      style: styles.button,
                      disabled: props.busy === row.server,
                      onClick: () => props.onProbe(row),
                      title: '连接一次，读回工具清单并缓存',
                    }, '探测')
                  : null,
              )),
          );
        })),
      ));
    }

    function SkillTable(props) {
      const rows = props.rows || [];
      if (rows.length === 0) return h('div', { style: styles.muted }, '这个目录链没有可用的技能。');
      return h(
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
          h(Cell, null, h('div', null, row.name), row.description ? h('div', { style: styles.muted }, row.description) : null),
          h(Cell, null, layerBadge(row.layer, row.layerDepth)),
          h(Cell, { mono: true }, row.source || '—'),
          h(Cell, null, row.modelInvocable === false ? (row.userInvocable === false ? '关闭' : '仅用户') : '可用'),
          h(Cell, null, h(Toggle, {
            disabled: row.disabled,
            busy: props.busy === row.name,
            onClick: () => props.onToggle(row, !row.disabled),
          })),
        ))),
      );
    }

    function InstructionTable(props) {
      const data = props.data || {};
      const rows = data.rows || [];
      const head = h('div', { style: { ...styles.muted, marginBottom: 8 } },
        `本次渲染 ${data.renderedBytes ?? 0} 字节`,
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
        h('tbody', null, rows.map((row) => h(Row, { key: row.path, dim: row.included === false },
          h(Cell, { mono: true, title: row.path }, row.path),
          h(Cell, null, layerBadge(row.layer, row.layerDepth)),
          h(Cell, null, String(row.bytes)),
          h(Cell, null, row.included === false ? '未纳入' : '纳入'),
        ))),
      ));
    }

    function PmsPanel() {
      const [state, setState] = React.useState({ phase: 'idle', data: null, error: null });
      const [tab, setTab] = React.useState('mcp');
      const [cwdInput, setCwdInput] = React.useState('');
      const [busy, setBusy] = React.useState(null);

      const load = React.useCallback((cwd) => {
        setState((current) => ({ ...current, phase: current.data ? 'refreshing' : 'loading', error: null }));
        const request = typeof cwd === 'string' && cwd.trim().length > 0
          ? callRemote('statusAt', { cwd: cwd.trim() })
          : callRemote('status', {});
        Promise.resolve(request)
          .then((data) => setState({ phase: 'ready', data, error: null }))
          .catch((error) => setState((current) => ({ ...current, phase: current.data ? 'ready' : 'error', error: String(error && error.message || error) })));
      }, []);

      React.useEffect(() => {
        load('');
      }, [load]);

      const probeRow = React.useCallback((row) => {
        const scope = state.data && state.data.scope;
        setBusy(row.server);
        Promise.resolve()
          .then(() => callRemote('probe', { cwdChoice: scope ? scope.cwd : '', serverName: row.server }))
          .then(() => load(scope && scope.requested === 'manual' ? scope.cwd : ''))
          .catch((error) => setState((current) => ({ ...current, error: String((error && error.message) || error) })))
          .finally(() => setBusy(null));
      }, [state.data, load]);

      const toggle = React.useCallback((kind, row, disabled) => {
        const name = kind === 'mcp' ? row.server : row.name;
        setBusy(name);
        const args = { kind, name, disabled };
        if (state.data && state.data.scope && state.data.scope.requested === 'manual') args.cwdChoice = state.data.scope.cwd;
        Promise.resolve()
          .then(() => callRemote('setDisabled', args))
          .then(() => load(state.data && state.data.scope && state.data.scope.requested === 'manual' ? state.data.scope.cwd : ''))
          .catch((error) => setState((current) => ({ ...current, error: String(error && error.message || error) })))
          .finally(() => setBusy(null));
      }, [state.data, load]);

      const setLazyLoading = React.useCallback((enabled) => {
        setBusy('__lazy__');
        Promise.resolve()
          .then(() => callRemote('setLazyLoading', { enabled }))
          .then(() => load(state.data && state.data.scope && state.data.scope.requested === 'manual' ? state.data.scope.cwd : ''))
          .catch((error) => setState((current) => ({ ...current, error: String(error && error.message || error) })))
          .finally(() => setBusy(null));
      }, [state.data, load]);

      const setServerEager = React.useCallback((row, eager) => {
        setBusy(row.server);
        Promise.resolve()
          .then(() => callRemote('setServerEager', { serverName: row.server, eager }))
          .then(() => load(state.data && state.data.scope && state.data.scope.requested === 'manual' ? state.data.scope.cwd : ''))
          .catch((error) => setState((current) => ({ ...current, error: String(error && error.message || error) })))
          .finally(() => setBusy(null));
      }, [state.data, load]);

      const data = state.data;
      const tabs = [
        { id: 'mcp', label: data ? `MCP (${(data.mcp || []).length})` : 'MCP' },
        { id: 'skills', label: data ? `技能 (${(data.skills || []).length})` : '技能' },
        { id: 'instructions', label: '提示词' },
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
        state.error ? h('div', { style: { color: COLORS.error, marginTop: 8 } }, `读取失败：${state.error}`) : null,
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
              tab === 'skills' ? h(SkillTable, { rows: data.skills, busy, onToggle: (row, disabled) => toggle('skills', row, disabled) }) : null,
              tab === 'instructions' ? h(InstructionTable, { data: data.instructions }) : null,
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
