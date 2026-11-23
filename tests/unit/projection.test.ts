import { describe, expect, it } from 'vitest'
import { WJD_NS } from '../../src/adapters/dkg/quads.js'
import { computeContentHash } from '../../src/domain/revisions/envelope.js'
import {
  categoryForKind,
  detectAssetKind,
  markdownToQuads,
  parseMarkdownStatus,
  parseProvenanceHeader,
  renderAssetMarkdown,
  renderGraphIndex,
  renderOrchestrationBoard,
  stripProvenanceHeader
} from '../../src/projection/markdown.js'

function stringifyObject(obj: string | { value: string; datatype?: string; language?: string }): string {
  if (typeof obj === 'string') return obj
  const quoted = JSON.stringify(obj.value)
  if (obj.datatype) return `${quoted}^^<${obj.datatype}>`
  return quoted
}

describe('RDF <-> Markdown projection', () => {
  it('detects asset kinds and maps categories by layer', () => {
    expect(
      detectAssetKind([
        {
          subject: 'urn:dkg:coding:session:2026-11-23-test',
          predicate: 'rdf:type',
          object: 'urn:dkg:coding:SessionHandoff'
        }
      ])
    ).toBe('handoff')
    expect(
      detectAssetKind([
        {
          subject: 'https://openchamber.local/task/t1/r1',
          predicate: 'rdf:type',
          object: 'https://openchamber.local/ns/code-queue#Task'
        }
      ])
    ).toBe('orchestration')
    expect(
      detectAssetKind([
        { subject: 'urn:wjd:doc:opendkg:axiom:p1', predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: `${WJD_NS}DevPlan` }
      ])
    ).toBe('plan')
    expect(detectAssetKind([], 'decisions')).toBe('decision')
    expect(detectAssetKind([])).toBe('generic')

    expect(categoryForKind('plan', 'wm')).toBe('drafts')
    expect(categoryForKind('handoff', 'swm')).toBe('handoffs')
    expect(categoryForKind('decision', 'archived-in-wiki')).toBe('decisions')
    expect(categoryForKind('orchestration', 'swm')).toBe('orchestration')
    expect(categoryForKind('generic', 'swm')).toBe('plans')
  })

  it('renders structured session handoffs, generic assets, boards, and graph indexes', () => {
    const handoff = renderAssetMarkdown({
      contextGraphId: '0xabc/opendkg',
      graphSlug: 'opendkg',
      subGraph: 'sessions',
      kaName: 'ag-session-2026-11-23-test',
      layer: 'swm',
      lastSwmSeenAt: '2026-11-23T12:00:00.000Z',
      quads: [
        {
          subject: 'urn:dkg:coding:session:1',
          predicate: 'rdf:type',
          object: 'urn:dkg:coding:SessionHandoff'
        },
        {
          subject: 'urn:dkg:coding:session:1',
          predicate: 'rdfs:label',
          object: '"Handoff Checkpoint"'
        },
        {
          subject: 'urn:dkg:coding:session:1',
          predicate: 'urn:dkg:coding:goal',
          object: '"Ship connector"'
        },
        {
          subject: 'urn:dkg:coding:session:1',
          predicate: 'urn:dkg:coding:nextAction',
          object: '"Run E2E suite"'
        }
      ]
    })

    expect(handoff.kind).toBe('handoff')
    expect(handoff.title).toBe('Handoff Checkpoint')
    expect(handoff.markdown).toContain('## Goal')
    expect(handoff.markdown).toContain('- Ship connector')
    expect(handoff.markdown).toContain('## Next Actions')
    expect(parseProvenanceHeader(handoff.markdown)).toMatchObject({
      kaName: 'ag-session-2026-11-23-test',
      layer: 'swm',
      lastSwmSeenAt: '2026-11-23T12:00:00.000Z'
    })

    // Updating lastSwmSeenAt or archiving leaves stripped body contentHash identical
    const archived = renderAssetMarkdown({
      contextGraphId: '0xabc/opendkg',
      graphSlug: 'opendkg',
      subGraph: 'sessions',
      kaName: 'ag-session-2026-11-23-test',
      layer: 'archived-in-wiki',
      quads: [
        {
          subject: 'urn:dkg:coding:session:1',
          predicate: 'rdf:type',
          object: 'urn:dkg:coding:SessionHandoff'
        },
        {
          subject: 'urn:dkg:coding:session:1',
          predicate: 'rdfs:label',
          object: '"Handoff Checkpoint"'
        },
        {
          subject: 'urn:dkg:coding:session:1',
          predicate: 'urn:dkg:coding:goal',
          object: '"Ship connector"'
        },
        {
          subject: 'urn:dkg:coding:session:1',
          predicate: 'urn:dkg:coding:nextAction',
          object: '"Run E2E suite"'
        }
      ]
    })
    expect(archived.contentHash).toBe(handoff.contentHash)
    expect(archived.markdown).toContain('Archived in Wiki.js (SWM expired')

    const generic = renderAssetMarkdown({
      contextGraphId: '0xabc/opendkg',
      graphSlug: 'opendkg',
      subGraph: 'axiom',
      kaName: 'registry-entry',
      layer: 'swm',
      quads: [
        { subject: 'https://opendkg.local/registry/axiom', predicate: 'https://opendkg.local/ns/registry#project', object: '"axiom"' }
      ]
    })
    expect(generic.kind).toBe('generic')
    expect(generic.markdown).toContain('| project | axiom |')

    const board = renderOrchestrationBoard({
      contextGraphId: '0xabc/opendkg',
      graphSlug: 'opendkg',
      subGraph: 'axiom',
      generatedAt: '2026-11-23T12:00:00.000Z',
      items: [
        {
          subject: 'https://openchamber.local/task/w1/r1',
          type: 'Task',
          status: 'needs-review',
          owner: 'build-1',
          summary: 'Implement H2'
        }
      ]
    })
    expect(board.markdown).toContain('Read-only DKG Orchestration Board')
    expect(board.markdown).toContain('| Task | `https://openchamber.local/task/w1/r1` | needs-review | build-1 | Implement H2 |')

    const index = renderGraphIndex({
      contextGraphId: '0xabc/opendkg',
      graphSlug: 'opendkg',
      updatedAt: '2026-11-23T12:00:00.000Z',
      subgraphs: [{ name: 'axiom', drafts: 1, activeSwm: 2, archived: 1, orchestrationItems: 3 }]
    })
    expect(index.markdown).toContain('| `axiom` | 1 | 2 | 1 | 3 |')
  })

  it('round-trips multi-chunk Markdown to RDF quads and back cleanly', () => {
    const body = `# Dev Plan\n\n- **Status:** active\n\n${'Paragraph line.\n'.repeat(40)}`
    const quads = markdownToQuads({
      contextGraphId: '0xabc/opendkg',
      graphSlug: 'opendkg',
      subGraphName: 'axiom',
      kaName: 'dev-plan-1',
      category: 'plans',
      title: 'Dev Plan',
      markdown: `<!-- wikijs-dkg:v1 {"contextGraphId":"0xabc/opendkg","subGraph":"axiom","kaName":"dev-plan-1","kind":"plan","layer":"wm","status":"draft","contentHash":"sha256:${'0'.repeat(64)}"} -->\n> **DKG Memory:** Working Memory\n\n${body}`,
      status: 'active',
      updatedAt: '2026-11-23T12:00:00.000Z',
      authorIdentity: 'did:dkg:agent:0xabc',
      chunkBudgetBytes: 256
    })

    const chunkQuads = quads.filter((q) => q.predicate === `${WJD_NS}body`)
    expect(chunkQuads.length).toBeGreaterThan(1)

    const simple = quads.map((q) => ({
      subject: q.subject,
      predicate: q.predicate,
      object: stringifyObject(q.object)
    }))
    const rerendered = renderAssetMarkdown({
      contextGraphId: '0xabc/opendkg',
      graphSlug: 'opendkg',
      subGraph: 'axiom',
      kaName: 'dev-plan-1',
      layer: 'swm',
      quads: simple
    })

    expect(rerendered.kind).toBe('plan')
    expect(rerendered.status).toBe('active')
    expect(stripProvenanceHeader(rerendered.markdown).trim()).toBe(body.trim())
    expect(rerendered.contentHash).toBe(computeContentHash(body.trim()))
    expect(parseMarkdownStatus(rerendered.markdown, 'published')).toBe('active')
    expect(parseMarkdownStatus('- **Status:** completed\n', 'published')).toBe('completed')
    expect(parseMarkdownStatus('anything', 'draft')).toBe('draft')
  })
})
