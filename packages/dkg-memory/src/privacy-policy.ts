// SPDX-License-Identifier: GPL-3.0-or-later
export interface SecretRule {
  id: string
  description: string
  pattern: string
}

export interface PublicationBoundaryPolicy {
  version: number
  sourceDoc: string
  private: {
    deny: string[]
  }
  excludePaths: string[]
  secretRules: SecretRule[]
}

export interface PublicationBoundaryDecision {
  allowed: boolean
  decision: 'allow' | 'deny_path' | 'deny_secret'
  matchedRule: string | null
  normalizedPath: string
  reason: string
}

/**
 * Reference `private.deny` / `excludePaths` boundary policy derived from
 * `OpenDKG/handbook/meta/publication-boundaries.md`.
 */
export const OPENDKG_HANDBOOK_PUBLICATION_POLICY: PublicationBoundaryPolicy = {
  version: 1,
  sourceDoc: 'OpenDKG/handbook/meta/publication-boundaries.md',
  private: {
    deny: [
      'handbook/**',
      'meta/**',
      'strategy/**',
      'finance/**',
      'revenue/**',
      'meetings/**',
      'drafts/**',
      'roadmap/**',
      'axiom/**',
      'private/**',
      'credentials/**'
    ]
  },
  excludePaths: [
    '**/*.env',
    '**/.env*',
    '**/*.pem',
    '**/*.key',
    '**/secrets/**',
    '**/internal-notes/**',
    '**/wallet-backup*'
  ],
  secretRules: [
    {
      id: 'pem_private_key',
      description: 'PEM private key header',
      pattern: '-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----'
    },
    {
      id: 'github_token',
      description: 'GitHub personal access or installation token',
      pattern: '\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\\b|\\bgithub_pat_[A-Za-z0-9_]{20,}\\b'
    },
    {
      id: 'api_secret_prefix',
      description: 'Bearer/OpenAI/Stripe style API secret token',
      pattern: '\\b(?:sk-proj-|sk-live-|sk_test_|xox[baprs]-)[A-Za-z0-9_-]{12,}\\b'
    },
    {
      id: 'recovery_phrase_label',
      description: 'Explicit mnemonic or recovery phrase block',
      pattern: '(?:recovery\\s+phrase|seed\\s+phrase|mnemonic)\\s*[:=]'
    }
  ]
}

export function normalizeBoundaryPath(rawPath: string): string {
  const cleaned = rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .trim()
  if (!cleaned) return ''
  const parts = cleaned.split('/')
  if (parts.some((part) => part === '..' || part === '.')) {
    throw new Error(`unsafe_boundary_path:${rawPath}`)
  }
  return cleaned.toLowerCase()
}

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
  let out = '^'
  let i = 0
  while (i < norm.length) {
    const ch = norm[i]!
    if (ch === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') {
        out += '(?:.*/)?'
        i += 3
        continue
      }
      out += '.*'
      i += 2
      continue
    }
    if (ch === '*') {
      out += '[^/]*'
      i += 1
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      i += 1
      continue
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    i += 1
  }
  out += '$'
  return new RegExp(out)
}

export function matchBoundaryGlob(rawPath: string, pattern: string): boolean {
  const normalized = normalizeBoundaryPath(rawPath)
  if (!normalized) return false
  return globToRegExp(pattern).test(normalized)
}

/**
 * Evaluates a mount/page path and optional content against the OpenDKG
 * publication boundary rules (`private.deny`, `excludePaths`, and secret scanners).
 */
export function evaluatePublicationBoundary(input: {
  path: string
  content?: string
  policy?: PublicationBoundaryPolicy
}): PublicationBoundaryDecision {
  const policy = input.policy ?? OPENDKG_HANDBOOK_PUBLICATION_POLICY

  let normalizedPath: string
  try {
    normalizedPath = normalizeBoundaryPath(input.path)
  } catch {
    return {
      allowed: false,
      decision: 'deny_path',
      matchedRule: 'path_traversal',
      normalizedPath: input.path,
      reason: 'Path contains disallowed traversal segments.'
    }
  }

  for (const rule of policy.private.deny) {
    if (matchBoundaryGlob(normalizedPath, rule)) {
      return {
        allowed: false,
        decision: 'deny_path',
        matchedRule: `private.deny:${rule}`,
        normalizedPath,
        reason: `Blocked by handbook boundary rule private.deny (${rule}).`
      }
    }
  }

  for (const rule of policy.excludePaths) {
    if (matchBoundaryGlob(normalizedPath, rule)) {
      return {
        allowed: false,
        decision: 'deny_path',
        matchedRule: `excludePaths:${rule}`,
        normalizedPath,
        reason: `Blocked by excludePaths rule (${rule}).`
      }
    }
  }

  if (input.content) {
    for (const secretRule of policy.secretRules) {
      const regex = new RegExp(secretRule.pattern, 'i')
      if (regex.test(input.content)) {
        return {
          allowed: false,
          decision: 'deny_secret',
          matchedRule: `secret:${secretRule.id}`,
          normalizedPath,
          reason: `Content matched sensitive pattern (${secretRule.description}); never publish credentials or recovery phrases.`
        }
      }
    }
  }

  return {
    allowed: true,
    decision: 'allow',
    matchedRule: null,
    normalizedPath,
    reason: 'Path and content satisfy OpenDKG public publication boundaries.'
  }
}
