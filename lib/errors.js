/**
 * Codex `TurnError` → DSH failure code and message.
 *
 * @module dsh-codex-app-provider/errors
 */

const CODES = {
  unauthorized: 'AUTH',
  usageLimitExceeded: 'QUOTA',
  sessionBudgetExceeded: 'QUOTA',
  apiKeySpendLimitExceeded: 'QUOTA',
  projectSpendLimitExceeded: 'QUOTA',
  organizationSpendLimitExceeded: 'QUOTA',
  gatewaySpendLimitExceeded: 'QUOTA',
  rateLimitExceeded: 'RATE_LIMIT',
  contextWindowExceeded: 'CONTEXT_WINDOW_EXCEEDED',
  serverOverloaded: 'SERVER',
  internalServerError: 'SERVER',
  badRequest: 'INVALID_REQUEST',
  modelNotFound: 'INVALID_REQUEST',
  httpConnectionFailed: 'TRANSPORT',
  responseStreamConnectionFailed: 'TRANSPORT',
  responseStreamDisconnected: 'TRANSPORT',
  responseTooManyFailedAttempts: 'TRANSPORT',
}

/** @param {any} error `Turn.error`. @param {string} status terminal turn status. */
export function failureOf(error, status) {
  const info = error?.codexErrorInfo
  const kind = info !== null && typeof info === 'object' ? Object.keys(info)[0] : info
  const code = CODES[kind] ?? 'CODEX_TURN_FAILED'
  const message = typeof error?.message === 'string' && error.message.length > 0 ? error.message : `Codex turn ${status}`
  return { code, message: code === 'AUTH' ? `${message} Run /codex-login to sign in again.` : message }
}
