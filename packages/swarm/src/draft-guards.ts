// SPDX-License-Identifier: MIT
// Ported from OpenDKG/dkgswarm (draft-guards.mjs) with TypeScript strict types.

/** Draft name prefixes written only by the collector/curator; ordinary writers cannot claim them. */
export const RESERVED_DRAFT_PREFIXES = [
  'curator-',
  'raw-x-post-',
  'x-insight-',
  'collective-push-x-'
] as const

export function isReservedDraftName(slug: string): boolean {
  const lower = String(slug).toLowerCase()
  return RESERVED_DRAFT_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

export function normalizeDraftName(name: string): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
}

export function isCollectivePushName(slug: string): boolean {
  return /collective[-_]?push/i.test(String(slug || ''))
}

/** Canonical http(s) URL that is safe to emit as an RDF IRIREF, or an error. */
export function safeSourceIri(raw: string): string {
  if (typeof raw !== 'string' || raw.length > 2048 || /[<>"{}|^`\\\s\u0000-\u001f]/.test(raw)) {
    throw new Error('sourceUrl contains characters not allowed in an IRI')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('sourceUrl is not a valid URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('sourceUrl must use http or https')
  }
  if (url.username || url.password) {
    throw new Error('sourceUrl must not embed credentials')
  }
  const href = url.href
  if (href.length > 2048 || /[<>"{}|^`\\\s\u0000-\u001f]/.test(href)) {
    throw new Error('sourceUrl contains characters not allowed in an IRI')
  }
  return href
}
