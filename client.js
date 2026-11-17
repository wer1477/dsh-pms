/**
 * dsh-pms — browser half (hand-written bundle, no build step).
 *
 * Registers the "分层配置" section in Settings. Phase 1 renders a placeholder;
 * later phases add the three tabs, the scope selector and the layer badges.
 */
window.__ModuleLoader__.load({
  id: 'dsh-pms',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require('react');

    const inject = ['slots'];

    const styles = {
      muted: { fontSize: 13, opacity: 0.7, lineHeight: 1.6 },
      card: {
        border: '1px solid var(--dsw-alias-border-subtle, #8884)',
        borderRadius: 8,
        padding: '12px 14px',
      },
    };

    function PmsPanel() {
      return React.createElement(
        'div',
        { style: styles.card },
        React.createElement('div', { style: styles.muted }, 'dsh-pms 已加载。分层视图、MCP 网关与技能列表将在后续阶段接入。'),
      );
    }

    function apply(ctx) {
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'pms',
            order: 20,
            label: () => '分层配置',
          },
          PmsPanel,
        ),
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
