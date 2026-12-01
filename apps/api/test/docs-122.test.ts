// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const doc = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../../docs/architecture/${name}`, import.meta.url)), 'utf8')

describe('provider ToS compliance docs (#122)', () => {
  const spec = doc('PROVIDER_TOS_COMPLIANCE.md')

  it('covers Path A vs Path B for every named runtime and provider', () => {
    expect(spec).toMatch(/Path A/)
    expect(spec).toMatch(/Path B/)
    for (const name of ['Antigravity', 'Claude Code', 'OpenCode', 'Cursor', 'Ollama', 'Gemini Developer API', 'Anthropic API', 'OpenAI API']) {
      expect(spec, name).toContain(name)
    }
  })

  it('documents egress policy semantics and the explicit never-do list', () => {
    for (const term of ['`local_only`', '`byok_approved`', '`disabled`', 'most restrictive', 'consent']) {
      expect(spec, term).toContain(term)
    }
    expect(spec).toMatch(/## \d+\. What OpenDKG Will Never Do/)
    for (const term of ['sk-ant-oat', 'claude.ai', 'chatgpt.com', 'gemini.google.com', 'Spawn a consumer CLI']) {
      expect(spec, term).toContain(term)
    }
  })

  it('is recorded as ADR-0019 and cross-linked from 09, 10 and 12', () => {
    const adr = doc('12-ARCHITECTURE_DECISIONS.md')
    expect(adr).toMatch(/### ADR-0019 — Sanctioned two-path AI provider architecture and egress policy/)
    expect(adr).toContain('PROVIDER_TOS_COMPLIANCE.md')
    expect(adr.match(/### ADR-0019\b/g)).toHaveLength(1)

    const security = doc('09-SECURITY_AND_THREAT_MODEL.md')
    expect(security).toContain('PROVIDER_TOS_COMPLIANCE.md')
    expect(security).toMatch(/### 7a\. AI provider egress and credentials/)
    for (const term of ['x-api-key', 'x-goog-api-key', 'authorization', 'sk-ant-', 'OPENDKG_LLM_API_KEY']) {
      expect(security, term).toContain(term)
    }

    const ops = doc('10-DEPLOYMENT_AND_OPERATIONS.md')
    expect(ops).toContain('PROVIDER_TOS_COMPLIANCE.md')
    for (const variable of ['OPENDKG_LLM_PROVIDER', 'OPENDKG_LLM_ALLOW_CUSTOM_GATEWAY', 'OPENDKG_MASTER_SECRET', 'OPENDKG_ENRICH_URL']) {
      expect(ops, variable).toContain(variable)
    }

    expect(spec).toContain('12-ARCHITECTURE_DECISIONS.md')
    expect(spec).toContain('09-SECURITY_AND_THREAT_MODEL.md')
    expect(spec).toContain('10-DEPLOYMENT_AND_OPERATIONS.md')
  })
})
