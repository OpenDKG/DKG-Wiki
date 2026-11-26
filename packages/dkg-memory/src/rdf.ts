// SPDX-License-Identifier: GPL-3.0-or-later
import {
  DKG_RDF_LITERAL_SAFE_MUTF8_BYTES,
  chunkMarkdown,
  contentHash,
  mutf8Bytes,
  sha256Hex,
  type Chunk
} from '@opendkg/core'
import type { RevisionRef } from './service.js'

const ONTOLOGY = 'https://opendkg.ai/ontology#'
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const XSD_INTEGER = 'http://www.w3.org/2001/XMLSchema#integer'

const BASIC_ESCAPES: Record<string, string> = {
  '\\': '\\\\',
  '"': '\\"',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t'
}

/**
 * Escape a string for an N-Quads literal term: quotes, backslashes, \n, \r, \t,
 * all C0 control characters (< 0x20), and DEL (U+007F -> \u007F).
 */
export function escapeRdfLiteral(value: string): string {
  let out = ''
  for (const char of value) {
    const basic = BASIC_ESCAPES[char]
    if (basic !== undefined) {
      out += basic
      continue
    }
    const cp = char.codePointAt(0)!
    if (cp < 0x20 || cp === 0x7f) {
      out += `\\u${cp.toString(16).toUpperCase().padStart(4, '0')}`
      continue
    }
    out += char
  }
  return out
}

/** Reverse N-Quads string literal escaping back to the original string. */
export function unescapeRdfLiteral(escaped: string): string {
  return escaped.replace(
    /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([\\"nrtbf]))/g,
    (_, u4?: string, u8?: string, short?: string) => {
      if (u4) return String.fromCodePoint(Number.parseInt(u4, 16))
      if (u8) return String.fromCodePoint(Number.parseInt(u8, 16))
      switch (short) {
        case '\\':
          return '\\'
        case '"':
          return '"'
        case 'n':
          return '\n'
        case 'r':
          return '\r'
        case 't':
          return '\t'
        case 'b':
          return '\b'
        case 'f':
          return '\f'
        default:
          return short ?? ''
      }
    }
  )
}

/** Format a literal value as an N-Quads term, optionally typed with a datatype IRI. */
export function formatRdfLiteral(value: string, datatypeIri?: string): string {
  const escaped = escapeRdfLiteral(value)
  return datatypeIri ? `"${escaped}"^^<${encodeIri(datatypeIri)}>` : `"${escaped}"`
}

function encodeIri(iri: string): string {
  return iri.replace(/[<>" {}|^`\\\x00-\x20\x7f]/g, (ch) =>
    `%${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(2, '0')}`
  )
}

function escapedLiteralMut8Bytes(text: string): number {
  return mutf8Bytes(escapeRdfLiteral(text)) + 2 + 2 + 'xsd:string'.length
}

/**
 * Chunk via `@opendkg/core`'s `chunkMarkdown`, then enforce the 60 KB MUTF-8
 * ceiling after full N-Quads control/DEL escaping (where each control/DEL char
 * expands to a 6-byte `\u00XX` escape).
 */
function chunkForNQuads(content: string, budgetBytes: number): Chunk[] {
  const initial = chunkMarkdown(content, budgetBytes)
  const out: Chunk[] = []

  const pushChunk = (text: string): void => {
    out.push({
      index: out.length,
      text,
      rdfLiteralBytes: escapedLiteralMut8Bytes(text),
      sha256: sha256Hex(text)
    })
  }

  for (const chunk of initial) {
    if (escapedLiteralMut8Bytes(chunk.text) <= DKG_RDF_LITERAL_SAFE_MUTF8_BYTES) {
      pushChunk(chunk.text)
      continue
    }

    let current = ''
    let currentBytes = escapedLiteralMut8Bytes('')
    for (const char of chunk.text) {
      const charBytes = mutf8Bytes(escapeRdfLiteral(char))
      if (current.length > 0 && currentBytes + charBytes > budgetBytes) {
        pushChunk(current)
        current = char
        currentBytes = escapedLiteralMut8Bytes(char)
      } else {
        current += char
        currentBytes += charBytes
      }
    }
    if (current.length > 0) pushChunk(current)
  }

  return out
}

export interface SerializeQuadsOptions {
  budgetBytes?: number
  /** Where chunk body literals live: `private` (default) or `public`. */
  visibility?: 'private' | 'public'
  /** Optional named graph IRI added as the 4th term of each quad. */
  graph?: string
}

export interface AssertionQuads {
  public: string[]
  private: string[]
  publicNQuads: string
  privateNQuads: string
  contentHash: string
  chunks: Chunk[]
}

function quad(subject: string, predicate: string, object: string, graph?: string): string {
  return graph ? `${subject} ${predicate} ${object} <${encodeIri(graph)}> .` : `${subject} ${predicate} ${object} .`
}

/**
 * Deterministically serialize a `RevisionRef` into public and private DKG Assertion
 * N-Quads, splitting oversized bodies via `chunkMarkdown()`.
 */
export function serializeRevisionToQuads(
  ref: RevisionRef,
  options: SerializeQuadsOptions = {}
): AssertionQuads {
  const budgetBytes = options.budgetBytes ?? 48 * 1024
  const visibility = options.visibility ?? 'private'
  const graph = options.graph
  const hash = contentHash(ref.content)
  const chunks = chunkForNQuads(ref.content, budgetBytes)

  const revIdEsc = encodeURIComponent(ref.revisionId)
  const revIri = `<urn:opendkg:revision:${revIdEsc}>`
  const nodeIri = `<urn:opendkg:node:${encodeURIComponent(ref.nodeId)}>`
  const wsIri = `<urn:opendkg:workspace:${encodeURIComponent(ref.workspaceId)}>`

  const pub: string[] = [
    quad(revIri, `<${RDF_TYPE}>`, `<${ONTOLOGY}Revision>`, graph),
    quad(revIri, `<${ONTOLOGY}revisionId>`, formatRdfLiteral(ref.revisionId), graph),
    quad(revIri, `<${ONTOLOGY}aboutNode>`, nodeIri, graph),
    quad(revIri, `<${ONTOLOGY}inWorkspace>`, wsIri, graph),
    quad(revIri, `<${ONTOLOGY}subgraph>`, formatRdfLiteral(ref.subgraph), graph),
    quad(revIri, `<${ONTOLOGY}contentHash>`, formatRdfLiteral(hash), graph),
    quad(revIri, `<${ONTOLOGY}chunkCount>`, formatRdfLiteral(String(chunks.length), XSD_INTEGER), graph)
  ]

  const priv: string[] = []
  const bodyTarget = visibility === 'public' ? pub : priv

  if (chunks.length === 0) {
    bodyTarget.push(quad(revIri, `<${ONTOLOGY}contentText>`, formatRdfLiteral(''), graph))
  } else {
    for (const chunk of chunks) {
      const chunkIri = `<urn:opendkg:revision:${revIdEsc}:chunk:${chunk.index}>`
      pub.push(
        quad(revIri, `<${ONTOLOGY}hasChunk>`, chunkIri, graph),
        quad(chunkIri, `<${ONTOLOGY}chunkIndex>`, formatRdfLiteral(String(chunk.index), XSD_INTEGER), graph),
        quad(chunkIri, `<${ONTOLOGY}chunkSha256>`, formatRdfLiteral(chunk.sha256), graph)
      )
      bodyTarget.push(
        quad(chunkIri, `<${RDF_TYPE}>`, `<${ONTOLOGY}ContentChunk>`, graph),
        quad(chunkIri, `<${ONTOLOGY}chunkIndex>`, formatRdfLiteral(String(chunk.index), XSD_INTEGER), graph),
        quad(chunkIri, `<${ONTOLOGY}contentText>`, formatRdfLiteral(chunk.text), graph)
      )
    }
  }

  return {
    public: pub,
    private: priv,
    publicNQuads: pub.join('\n'),
    privateNQuads: priv.join('\n'),
    contentHash: hash,
    chunks
  }
}

const QUAD_LINE_RE =
  /^\s*(<[^>]+>)\s+(<[^>]+>)\s+"((?:[^"\\]|\\.)*)"(?:\^\^<[^>]+>|@[a-zA-Z-]+)?(?:\s+<[^>]+>)?\s*\.\s*$/

/**
 * Reconstruct revision text from serialized N-Quads (or lines) emitted by
 * `serializeRevisionToQuads`. Returns `null` if no contentText triples exist.
 */
export function extractContentFromQuads(input: string | readonly string[]): string | null {
  const lines = typeof input === 'string' ? input.split(/\r?\n/) : input
  const indices = new Map<string, number>()
  const texts = new Map<string, string>()
  let rootText: string | null = null

  for (const line of lines) {
    if (!line.trim()) continue
    const match = QUAD_LINE_RE.exec(line)
    if (!match) continue
    const [, subject, predicate, rawLiteral] = match
    if (!subject || !predicate || rawLiteral === undefined) continue
    const value = unescapeRdfLiteral(rawLiteral)

    if (predicate === `<${ONTOLOGY}chunkIndex>`) {
      const idx = Number.parseInt(value, 10)
      if (Number.isInteger(idx)) indices.set(subject, idx)
    } else if (predicate === `<${ONTOLOGY}contentText>`) {
      if (subject.includes(':chunk:')) {
        texts.set(subject, value)
      } else {
        rootText = value
      }
    }
  }

  if (texts.size === 0) return rootText

  const ordered = [...texts.entries()].sort(([subjA], [subjB]) => {
    const idxA = indices.get(subjA) ?? parseChunkSuffix(subjA)
    const idxB = indices.get(subjB) ?? parseChunkSuffix(subjB)
    return idxA - idxB
  })
  return ordered.map(([, text]) => text).join('')
}

function parseChunkSuffix(subject: string): number {
  const match = /:chunk:(\d+)>$/.exec(subject)
  return match ? Number.parseInt(match[1]!, 10) : 0
}
