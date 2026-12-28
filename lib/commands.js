/**
 * `/codex-login` and `/codex-fresh`.
 *
 * @module dsh-codex-app-provider/commands
 */

/** @param {{ adapter: any, supervisor: any }} options */
export function createCommands({ adapter, supervisor }) {
  const request = async (method, params) => (await supervisor.acquire()).request(method, params, { timeoutMs: 30_000 })
  return [{
    name: 'codex-login',
    description: 'Sign in to Codex with a device code (/codex-login status shows the current account type)',
    async handler(invocation) {
      const arg = String(invocation?.rawInput ?? '').replace(/^\s*\/?codex-login\b/i, '').trim()
      try {
        if (arg === 'status') {
          const { account } = await request('account/read', {})
          return { kind: 'success', text: account ? `Codex is signed in (${[account.type, account.planType].filter(Boolean).join(', ')}).` : 'Codex is not signed in. Run /codex-login.' }
        }
        const login = await request('account/login/start', { type: 'chatgptDeviceCode' })
        return { kind: 'success', text: `Open ${login.verificationUrl} and enter the code ${login.userCode}. The sign-in finishes by itself; then resend your last message.` }
      } catch (error) {
        return { kind: 'error', text: `Codex sign-in failed: ${error?.message ?? error}` }
      }
    },
  }, {
    name: 'codex-fresh',
    description: 'Start a fresh Codex thread on the next turn, seeded with this conversation',
    handler(invocation) {
      const sessionId = invocation?.agent?.session?.id
      if (sessionId === undefined) return { kind: 'error', text: 'codex-fresh: no session is attached to this command.' }
      adapter.startFresh(sessionId)
      return { kind: 'success', text: 'The next Codex turn starts a new thread seeded with this conversation.' }
    },
  }]
}
