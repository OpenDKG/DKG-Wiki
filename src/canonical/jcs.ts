/** ES2024's `isWellFormed` without the ES2024 lib requirement. */
export function isWellFormedString(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next < 0xdc00 || next > 0xdfff) return false
      index += 1
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false
    }
  }
  return true
}

/**
 * RFC 8785 JSON Canonicalization Scheme. Keys are sorted by UTF-16 code unit,
 * output carries no insignificant whitespace, and lone surrogates are refused
 * because they are not valid I-JSON.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'

  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('JCS numbers must be finite')
      return JSON.stringify(value)
    case 'string':
      if (hasLoneSurrogate(value)) throw new TypeError('JCS strings must be well-formed UTF-16')
      return JSON.stringify(value)
    case 'object':
      break
    default:
      throw new TypeError(`JCS cannot serialize ${typeof value}`)
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }

  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('JCS object must be a plain object')
  }

  const entries = Object.keys(value)
    .sort()
    .map((key) => {
      const item = (value as Record<string, unknown>)[key]
      if (item === undefined) throw new TypeError(`JCS object has undefined key: ${key}`)
      return `${canonicalJson(key)}:${canonicalJson(item)}`
    })
  return `{${entries.join(',')}}`
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}
