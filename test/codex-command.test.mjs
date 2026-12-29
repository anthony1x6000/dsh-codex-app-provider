import assert from 'node:assert/strict'
import test from 'node:test'

import { githubShellEnvironmentArgs } from '../lib/codex-command.js'

test('githubShellEnvironmentArgs returns nothing when no GitHub token is set', () => {
  assert.deepEqual(githubShellEnvironmentArgs({ PATH: '/usr/bin', HOME: '/home/u' }), [])
  assert.deepEqual(githubShellEnvironmentArgs({ PATH: '/usr/bin', GH_TOKEN: '', GITHUB_TOKEN: '' }), [])
})

test('githubShellEnvironmentArgs allowlists only non-secret vars and present GitHub tokens', () => {
  const args = githubShellEnvironmentArgs({
    PATH: '/usr/bin',
    HOME: '/home/u',
    GH_TOKEN: 'gho_example',
    OPENAI_API_KEY: 'sk-nope',
    AWS_SECRET_ACCESS_KEY: 'secret-nope',
    NPM_TOKEN: 'npm-nope',
    'BAD-NAME': 'ignored',
  })
  assert.equal(args.length, 4)
  assert.equal(args[0], '--config')
  assert.equal(args[1], 'shell_environment_policy.ignore_default_excludes=true')
  assert.equal(args[2], '--config')
  assert.ok(args[3].startsWith('shell_environment_policy.include_only='))
  const included = JSON.parse(args[3].slice('shell_environment_policy.include_only='.length))
  assert.deepEqual(included, ['PATH', 'HOME', 'GH_TOKEN'])
})

test('githubShellEnvironmentArgs accepts GITHUB_TOKEN and GH_ENTERPRISE_TOKEN', () => {
  const args = githubShellEnvironmentArgs({
    PATH: '/usr/bin',
    GITHUB_TOKEN: 'ghp_example',
    GH_ENTERPRISE_TOKEN: 'ghe_example',
  })
  const included = JSON.parse(args[3].slice('shell_environment_policy.include_only='.length))
  assert.deepEqual(included, ['PATH', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'])
})
