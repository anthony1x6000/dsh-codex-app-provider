import assert from 'node:assert/strict'
import test from 'node:test'

import { agentInstructions, buildTurnInput } from '../lib/input.js'
import { assistant, user } from './helpers.mjs'

const text = items => items.filter(item => item.type === 'text').map(item => item.text).join('\n')

test('every unanswered user message is sent, not only the newest', async () => {
  const items = await buildTurnInput([user('one'), assistant('done'), user('two'), user('three'), user('noise', 'time-context')], { fresh: false })
  assert.equal(text(items), 'two\n\nthree')
})

test('goal rounds and other host prompts reach Codex', async () => {
  assert.equal(text(await buildTurnInput([assistant('x'), user('Work on the goal', 'goal')], { fresh: false })), 'Work on the goal')
})

test('injected context is never the prompt, with or without a source', async () => {
  const items = await buildTurnInput([
    user('real task'),
    user('skills', 'skill-catalog'),
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nA skill is…' }] },
  ], { fresh: true })
  assert.equal(text(items), 'real task')
})

test('a fresh thread receives the earlier conversation; a resumed one only what other providers added', async () => {
  const messages = [user('a'), assistant('codex said'), user('b'), assistant('claude said', 'claude-code'), user('c')]
  const fresh = text(await buildTurnInput(messages, { fresh: true }))
  assert.match(fresh, /codex said[\s\S]*claude said[\s\S]*\nc$/)
  const resumed = text(await buildTurnInput(messages, { fresh: false }))
  assert.doesNotMatch(resumed, /codex said/)
  assert.match(resumed, /claude said[\s\S]*\nc$/)
})

test('images and files are forwarded', async () => {
  const items = await buildTurnInput([{ role: 'user', source: { kind: 'user' }, content: [
    { type: 'text', text: 'look' },
    { type: 'image', attachment: { id: 'i' } },
    { type: 'file', attachment: { name: 'a.txt' } },
  ] }], { fresh: true, readImage: async () => ({ data: new Uint8Array([1, 2, 3]), ref: { mediaType: 'image/png' } }), describeFile: ref => `[File ${ref.name} at /tmp/a.txt]` })
  assert.deepEqual(items.find(item => item.type === 'image'), { type: 'image', url: 'data:image/png;base64,AQID' })
  assert.match(text(items), /a\.txt at \/tmp\/a\.txt/)
})

test('agent instructions are collected for the thread', () => {
  assert.equal(agentInstructions([user('rules', 'agent-instructions'), user('hi')]), 'rules')
  assert.equal(agentInstructions([user('hi')]), undefined)
})
