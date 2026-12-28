import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

function loadClient() {
  let plugin
  const React = { Fragment: 'fragment', createElement: (type, props, ...children) => ({ type, props, children }), useState: value => [typeof value === 'function' ? value() : value, () => {}], useEffect() {}, useCallback: fn => fn, useRef: current => ({ current }) }
  const window = { __ModuleLoader__: { load: ({ factory }) => { plugin = factory(name => (name === 'react' ? React : {})) } } }
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), { window, console })
  const slots = []
  plugin.apply({ slots: { inject: (_name, run) => run(), register: (slot, component) => { slots.push({ ...slot, component }) } }, inject() {}, remote: {}, configForms: {} })
  return { plugin, slots }
}

test('the client mounts the Models card, the dock usage pill and the plugin tab', () => {
  const { plugin, slots } = loadClient()
  const slot = name => slots.find(entry => entry.name === name)
  assert.equal(slot('settings.models.provider-card').key, 'codex-app')
  assert.equal(slot('conversation.composer.dock').id, 'codex-usage')
  assert.ok(slot('settings.plugins.tab'))
  for (const service of ['slots', 'remote', 'remote.llm', 'remote.pluginInventory', 'configForms']) assert.ok(plugin.inject.includes(service), service)
})

test('the pill shows only while the session uses Codex', () => {
  const Meter = loadClient().slots.find(entry => entry.name === 'conversation.composer.dock').component
  const render = provider => Meter({ useProjection: () => ({ next: { provider } }) })
  assert.equal(render('claude-code'), null)
  assert.notEqual(render('codex-app'), null)
})
