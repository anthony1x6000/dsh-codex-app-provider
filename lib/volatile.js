// `.volatile()` config fields resolve to a wrapper that the host rewrites in
// place when a settings form is saved, so they must be unwrapped on every read.
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** The live value of a volatile field, or the value itself when it is plain. */
export function unwrapVolatile(value) {
  return typeof value === 'object' && value !== null && typeof value[VOLATILE_WRITE] === 'function' ? value.get() : value
}
