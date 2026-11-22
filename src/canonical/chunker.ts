import { createHash } from 'node:crypto'

/** Verified DKG constant (`packages/core/src/rdf-literal-size.ts`, v10.0.27). */
export const DKG_RDF_LITERAL_SAFE_MUTF8_BYTES = 60_000

export interface Chunk {
  readonly index: number
  readonly text: string
  /** Serialized RDF literal size in Java modified UTF-8 bytes, quotes included. */
  readonly rdfLiteralBytes: number
  readonly sha256: string
}

/**
 * Java modified UTF-8 length: U+0000 is two bytes and supplementary characters
 * are encoded as a surrogate pair, which is what the DKG literal limit counts.
 */
export function mutf8Bytes(text: string): number {
  let bytes = 0
  for (const char of text) {
    const cp = char.codePointAt(0)!
    if (cp === 0) bytes += 2
    else if (cp <= 0x7f) bytes += 1
    else if (cp <= 0x7ff) bytes += 2
    else if (cp <= 0xffff) bytes += 3
    else bytes += 6
  }
  return bytes
}

const escapes: Record<string, string> = {
  '\\': '\\\\',
  '"': '\\"',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t'
}

/** Literal size as the DKG measures it: escaped body plus quotes plus datatype. */
export function rdfLiteralBytes(text: string, datatype = 'xsd:string'): number {
  const escaped = text.replace(/[\\"\n\r\t]/g, (char) => escapes[char]!)
  // ^^ and the datatype IRI: the caller's suffix is part of the same literal term.
  return mutf8Bytes(escaped) + 2 + 2 + datatype.length
}

/** Byte cost of one source code point once the literal escaping is applied. */
function literalBytesFor(char: string): number {
  return escapes[char] ? 2 : mutf8Bytes(char)
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Split Markdown into ordered parts that each fit one RDF literal.
 *
 * Greedy by code point (never splitting a surrogate pair), backing off to the
 * last paragraph break when that keeps at least half the budget. `chunks.map(c =>
 * c.text).join('')` always returns the input byte for byte.
 */
export function chunkMarkdown(
  markdown: string,
  budgetBytes: number = 48 * 1024,
  datatype = 'xsd:string'
): Chunk[] {
  if (budgetBytes <= 0 || budgetBytes > DKG_RDF_LITERAL_SAFE_MUTF8_BYTES) {
    throw new RangeError(`budgetBytes must be within 1..${DKG_RDF_LITERAL_SAFE_MUTF8_BYTES}`)
  }

  const chunks: Chunk[] = []
  let current = ''
  let currentBytes = rdfLiteralBytes('', datatype)
  // Local slice of the input that the next part starts from.
  let cursor = 0

  const push = (text: string): void => {
    if (text.length === 0) return
    chunks.push({
      index: chunks.length,
      text,
      rdfLiteralBytes: rdfLiteralBytes(text, datatype),
      sha256: sha256Hex(text)
    })
  }

  while (cursor < markdown.length) {
    const char = String.fromCodePoint(markdown.codePointAt(cursor)!)
    const charBytes = literalBytesFor(char)

    if (currentBytes + charBytes > budgetBytes) {
      // shortcut: backtrack to the last paragraph break only, not to sentences.
      // Upgrade if pages routinely exceed one chunk with poor splits.
      const breakAt = current.lastIndexOf('\n\n')
      if (breakAt > 0 && breakAt >= current.length / 2) {
        push(current.slice(0, breakAt + 2))
        const rest = current.slice(breakAt + 2)
        current = rest
        currentBytes = rdfLiteralBytes(current, datatype)
        continue
      }
      // A single code point can never exceed the smallest allowed budget, but
      // emitting it here keeps the loop progressing if that invariant changes.
      if (current === '') {
        push(char)
        cursor += char.length
        continue
      }
      push(current)
      current = ''
      currentBytes = rdfLiteralBytes('', datatype)
      continue
    }

    current += char
    currentBytes += charBytes
    cursor += char.length
  }

  push(current)
  return chunks
}
