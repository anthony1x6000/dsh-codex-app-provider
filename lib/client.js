/**
 * Client half of dsh-codex-app-provider.
 *
 * Adds one read-only tab under Settings → Plugins. It reads the existing
 * `pluginInventory` remote (the same source the built-in plugin list uses) and
 * shows whether this host provider is loaded, which loader entry it owns, and
 * its current fiber phase. No host route, no new service, no config writes.
 */

window.__ModuleLoader__.load({
  id: 'dsh-codex-app-provider',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { useEffect, useState, useCallback } = React
    const h = React.createElement

    const PROVIDER = 'dsh-codex-app-provider'
    const STYLE = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        maxWidth: '760px',
        color: 'var(--dsw-alias-label-primary)',
      },
      section: {
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: '12px',
        background: 'var(--dsw-alias-settings-card-fill)',
        padding: '16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
      },
      title: {
        margin: 0,
        fontSize: '15px',
        fontWeight: 600,
        lineHeight: 1.4,
      },
      desc: {
        margin: 0,
        fontSize: '12.5px',
        lineHeight: 1.6,
        color: 'var(--dsw-alias-label-tertiary)',
      },
      row: {
        display: 'grid',
        gridTemplateColumns: '112px minmax(0,1fr)',
        gap: '8px 12px',
        margin: 0,
        fontSize: '12.5px',
        lineHeight: 1.5,
      },
      key: { color: 'var(--dsw-alias-label-tertiary)' },
      value: {
        margin: 0,
        color: 'var(--dsw-alias-label-secondary)',
        overflowWrap: 'anywhere',
      },
      mono: {
        fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)',
        fontSize: '12px',
      },
      dot: {
        display: 'inline-block',
        width: '8px',
        height: '8px',
        borderRadius: '50%',
        marginRight: '6px',
        background: 'var(--dsw-alias-state-success-primary, #4caf50)',
      },
      dotBad: {
        background: 'var(--dsw-alias-state-error-primary, #e5484d)',
      },
      status: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        fontSize: '12.5px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      button: {
        alignSelf: 'flex-start',
        border: '0.5px solid var(--dsw-alias-border-l3)',
        borderRadius: '6px',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: '12px',
        padding: '6px 12px',
        cursor: 'pointer',
      },
      hint: {
        margin: 0,
        fontSize: '12px',
        lineHeight: 1.6,
        color: 'var(--dsw-alias-label-tertiary)',
      },
    }

    function CodexAppPanel(props) {
      const { list } = props
      const [state, setState] = useState({ status: 'loading' })

      const load = useCallback(() => {
        setState({ status: 'loading' })
        Promise.resolve()
          .then(() => list())
          .then((snapshot) => {
            const entry = (snapshot?.entries || []).find(
              (item) => item.moduleName === PROVIDER,
            )
            setState({ status: 'ready', entry, snapshot })
          })
          .catch((error) => {
            setState({ status: 'error', error: String(error?.message || error) })
          })
      }, [list])

      useEffect(() => {
        load()
      }, [load])

      const entry = state.status === 'ready' ? state.entry : undefined
      const running = state.status === 'ready' && entry?.fiberPhase === 'active'
      const failed = entry?.fiberPhase === 'failed'

      return h(
        'div',
        { style: STYLE.root, 'data-codex-app-settings': true },
        h(
          'section',
          { style: STYLE.section },
          h('h3', { style: STYLE.title }, 'Codex App Server'),
          h(
            'p',
            { style: STYLE.desc },
            'Use Codex as DSH\'s persistent LLM provider. Each conversation reuses one Codex thread, and history is stored in Codex\'s own sessions directory.',
          ),
          h(
            'div',
            { style: STYLE.status },
            h('span', {
              style: {
                ...STYLE.dot,
                ...(state.status === 'ready' && !running ? STYLE.dotBad : {}),
              },
            }),
            state.status === 'loading'
              ? 'Reading plugin status…'
              : state.status === 'error'
                ? 'Failed to read plugin status'
                : running
                  ? 'Running'
                  : failed
                    ? 'Failed to start'
                    : entry
                      ? 'Loaded, waiting for first call'
                      : 'Not found in plugin inventory',
          ),
        ),
        state.status === 'error'
          ? h('p', { style: { ...STYLE.hint, color: 'var(--dsw-alias-state-error-primary)' } }, state.error)
          : null,
        state.status === 'ready'
          ? h(
              'dl',
              { style: STYLE.row },
              h('dt', { style: STYLE.key }, 'provider'),
              h('dd', { style: { ...STYLE.value, ...STYLE.mono } }, 'codex-app'),
              h('dt', { style: STYLE.key }, 'Module'),
              h('dd', { style: { ...STYLE.value, ...STYLE.mono } }, entry?.moduleName || PROVIDER),
              h('dt', { style: STYLE.key }, 'Loader entry'),
              h('dd', { style: { ...STYLE.value, ...STYLE.mono } }, entry?.entryId || 'not found'),
              h('dt', { style: STYLE.key }, 'Fiber phase'),
              h('dd', { style: { ...STYLE.value, ...STYLE.mono } }, entry?.fiberPhase || 'unobserved'),
              h('dt', { style: STYLE.key }, 'Enabled'),
              h('dd', { style: { ...STYLE.value, ...STYLE.mono } }, entry?.enabled ? 'true' : 'false'),
            )
          : null,
        h('button', { type: 'button', style: STYLE.button, onClick: load }, 'Refresh status'),
        h(
          'p',
          { style: STYLE.hint },
          'Models and working directory are configured in the profile\'s cordis.patch.yml; Codex commands and file changes are recorded in the session as activity entries.',
        ),
      )
    }

    function apply(ctx) {
      const list = async () => {
        const result = await ctx.remote.pluginInventory.list()
        if (!result.ok) {
          throw new Error(`${result.error.code}: ${result.error.message}`)
        }
        return result.value
      }
      ctx.slots.inject('settings.plugins.tab', () =>
        ctx.slots.register(
          {
            name: 'settings.plugins.tab',
            id: 'codex-app',
            order: 80,
            label: () => 'Codex App Server',
            inject: () => ({ list }),
          },
          CodexAppPanel,
        ),
      )
    }

    exports.apply = apply
    exports.inject = ['slots', 'remote', 'remote.pluginInventory']
    return module.exports
  },
})
