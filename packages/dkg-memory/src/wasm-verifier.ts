// SPDX-License-Identifier: GPL-3.0-or-later
import { sha256Hex } from '@opendkg/core'

function encodeUleb128(value: number): number[] {
  const bytes: number[] = []
  let v = value >>> 0
  do {
    let byte = v & 0x7f
    v >>>= 7
    if (v !== 0) byte |= 0x80
    bytes.push(byte)
  } while (v !== 0)
  return bytes
}

function encodeSleb128(value: number): number[] {
  const bytes: number[] = []
  let v = value | 0
  let more = true
  while (more) {
    const byte = v & 0x7f
    v >>= 7
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false
      bytes.push(byte)
    } else {
      bytes.push(byte | 0x80)
    }
  }
  return bytes
}

function encodeString(value: string): number[] {
  const encoded = Array.from(Buffer.from(value, 'utf8'))
  return [...encodeUleb128(encoded.length), ...encoded]
}

function encodeSection(id: number, payload: number[]): number[] {
  return [id, ...encodeUleb128(payload.length), ...payload]
}

function encodeVec(items: number[][]): number[] {
  const out = [...encodeUleb128(items.length)]
  for (const item of items) out.push(...item)
  return out
}

/**
 * Builds a deterministic WebAssembly 1.0 binary module exporting:
 * - `verify_hash_eq(ptrA, ptrB, len) -> i32` (constant-time byte comparison)
 * - `verify_dag_versions(ptrVersions, count) -> i32` (strict monotonic 1..N check)
 * - `compute_witness_checksum(ptrData, len) -> i32` (FNV-1a 32-bit witness digest)
 */
function buildWasmVerifierBinary(): Uint8Array {
  // Type section: 0: (i32, i32, i32)->i32, 1: (i32, i32)->i32
  const typeSection = encodeSection(
    1,
    encodeVec([
      [0x60, 0x03, 0x7f, 0x7f, 0x7f, 0x01, 0x7f],
      [0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f]
    ])
  )

  // Function section: func 0 -> type 0, func 1 -> type 1, func 2 -> type 1
  const funcSection = encodeSection(3, encodeVec([[0x00], [0x01], [0x01]]))

  // Memory section: 1 memory, min 4 pages (256 KiB)
  const memorySection = encodeSection(5, encodeVec([[0x00, 0x04]]))

  // Export section
  const exportSection = encodeSection(
    7,
    encodeVec([
      [...encodeString('memory'), 0x02, 0x00],
      [...encodeString('verify_hash_eq'), 0x00, 0x00],
      [...encodeString('verify_dag_versions'), 0x00, 0x01],
      [...encodeString('compute_witness_checksum'), 0x00, 0x02]
    ])
  )

  // Func 0: verify_hash_eq(ptrA=0, ptrB=1, len=2) -> i32
  // Locals: 1 group of 2 i32s (i=3, acc=4)
  const func0Body: number[] = [
    0x01, 0x02, 0x7f,
    0x20, 0x02, // local.get 2 (len)
    0x41, 0x00, // i32.const 0
    0x4c,       // i32.le_s
    0x04, 0x40, // if void
      0x41, 0x00, // i32.const 0
      0x0f,       // return
    0x0b,       // end
    0x41, 0x00, 0x21, 0x03, // i = 0
    0x41, 0x00, 0x21, 0x04, // acc = 0
    0x02, 0x40, // block
      0x03, 0x40, // loop
        0x20, 0x03, 0x20, 0x02, 0x4f, // i >=_u len
        0x0d, 0x01, // br_if 1
        0x20, 0x00, 0x20, 0x03, 0x6a, 0x2d, 0x00, 0x00, // mem[ptrA + i]
        0x20, 0x01, 0x20, 0x03, 0x6a, 0x2d, 0x00, 0x00, // mem[ptrB + i]
        0x73, // i32.xor
        0x20, 0x04, 0x72, // acc | diff
        0x21, 0x04, // acc = ...
        0x20, 0x03, 0x41, 0x01, 0x6a, 0x21, 0x03, // i += 1
        0x0c, 0x00, // br 0
      0x0b, // end loop
    0x0b, // end block
    0x20, 0x04, 0x45, // acc == 0 ? 1 : 0
    0x0b // end func
  ]

  // Func 1: verify_dag_versions(ptrVersions=0, count=1) -> i32
  // Locals: 1 group of 1 i32 (i=2)
  const func1Body: number[] = [
    0x01, 0x01, 0x7f,
    0x20, 0x01, // local.get 1 (count)
    0x41, 0x01, // i32.const 1
    0x48,       // i32.lt_s
    0x04, 0x40, // if void
      0x41, 0x00, // i32.const 0
      0x0f,       // return
    0x0b,       // end
    0x41, 0x00, 0x21, 0x02, // i = 0
    0x02, 0x40, // block
      0x03, 0x40, // loop
        0x20, 0x02, 0x20, 0x01, 0x4f, // i >=_u count
        0x0d, 0x01, // br_if 1
        0x20, 0x00, // ptrVersions
        0x20, 0x02, 0x41, 0x04, 0x6c, // i * 4
        0x6a, // ptrVersions + i*4
        0x28, 0x02, 0x00, // i32.load align=2 offset=0
        0x20, 0x02, 0x41, 0x01, 0x6a, // i + 1
        0x47, // i32.ne
        0x04, 0x40, // if
          0x41, 0x00,
          0x0f,
        0x0b,
        0x20, 0x02, 0x41, 0x01, 0x6a, 0x21, 0x02, // i += 1
        0x0c, 0x00, // br 0
      0x0b, // end loop
    0x0b, // end block
    0x41, 0x01, // return 1
    0x0b // end func
  ]

  // Func 2: compute_witness_checksum(ptrData=0, len=1) -> i32
  // Locals: 1 group of 2 i32s (i=2, hash=3)
  const func2Body: number[] = [
    0x01, 0x02, 0x7f,
    0x41, ...encodeSleb128(-2128831035), 0x21, 0x03, // hash = 0x811c9dc5 (FNV-1a 32-bit offset basis)
    0x41, 0x00, 0x21, 0x02, // i = 0
    0x02, 0x40, // block
      0x03, 0x40, // loop
        0x20, 0x02, 0x20, 0x01, 0x4f, // i >=_u len
        0x0d, 0x01, // br_if 1
        0x20, 0x03, // hash
        0x20, 0x00, 0x20, 0x02, 0x6a, 0x2d, 0x00, 0x00, // mem[ptrData + i]
        0x73, // hash ^ byte
        0x41, ...encodeSleb128(16777619), // FNV prime 0x01000193
        0x6c, // i32.mul
        0x21, 0x03, // hash = ...
        0x20, 0x02, 0x41, 0x01, 0x6a, 0x21, 0x02, // i += 1
        0x0c, 0x00, // br 0
      0x0b, // end loop
    0x0b, // end block
    0x20, 0x03, // return hash
    0x0b // end func
  ]

  const codeSection = encodeSection(
    10,
    encodeVec([
      [...encodeUleb128(func0Body.length), ...func0Body],
      [...encodeUleb128(func1Body.length), ...func1Body],
      [...encodeUleb128(func2Body.length), ...func2Body]
    ])
  )

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, // \0asm
    0x01, 0x00, 0x00, 0x00, // version 1
    ...typeSection,
    ...funcSection,
    ...memorySection,
    ...exportSection,
    ...codeSection
  ])
}

export const WASM_VERIFIER_BYTES = buildWasmVerifierBinary()
export const WASM_VERIFIER_SHA256 = sha256Hex(Buffer.from(WASM_VERIFIER_BYTES).toString('hex'))

interface WasmNamespace {
  validate(bytes: Uint8Array): boolean
  compile(bytes: Uint8Array): Promise<object>
  instantiate(module: object): Promise<{ exports: Record<string, unknown> }>
}

function getWasmRuntime(): WasmNamespace {
  const runtime = (globalThis as unknown as { WebAssembly?: WasmNamespace }).WebAssembly
  if (!runtime) {
    throw new Error('WebAssembly runtime is unavailable in this environment')
  }
  return runtime
}

interface WasmVerifierExports {
  memory: { buffer: ArrayBuffer }
  verify_hash_eq: (ptrA: number, ptrB: number, len: number) => number
  verify_dag_versions: (ptrVersions: number, count: number) => number
  compute_witness_checksum: (ptrData: number, len: number) => number
}

let cachedModulePromise: Promise<object> | null = null

async function getCompiledWasmModule(): Promise<object> {
  if (!cachedModulePromise) {
    const wasm = getWasmRuntime()
    if (!wasm.validate(WASM_VERIFIER_BYTES)) {
      throw new Error('WASM verifier kernel failed WebAssembly.validate')
    }
    cachedModulePromise = wasm.compile(WASM_VERIFIER_BYTES)
  }
  return cachedModulePromise
}

export interface WasmKernelMetadata {
  wasmModuleSha256: string
  byteLength: number
  exports: string[]
  validated: boolean
}

export function getWasmKernelMetadata(): WasmKernelMetadata {
  const wasm = (globalThis as unknown as { WebAssembly?: WasmNamespace }).WebAssembly
  return {
    wasmModuleSha256: WASM_VERIFIER_SHA256,
    byteLength: WASM_VERIFIER_BYTES.byteLength,
    exports: ['memory', 'verify_hash_eq', 'verify_dag_versions', 'compute_witness_checksum'],
    validated: wasm ? wasm.validate(WASM_VERIFIER_BYTES) : false
  }
}

export interface WasmRevisionKernelInput {
  expectedDigest: string
  actualDigest: string
  versions: number[]
  chunkHashes: readonly { expected: string; actual: string }[]
  witnessPayload: string
}

export interface WasmRevisionKernelResult {
  ok: boolean
  digestMatch: boolean
  dagValid: boolean
  chunksValid: boolean
  witnessHex: string
  wasmModuleSha256: string
  durationMs: number
}

/**
 * Executes deterministic revision digest equality, chunk hash equality, DAG
 * version monotonicity, and witness checksum computation inside an isolated
 * WebAssembly instance.
 */
export async function runWasmRevisionKernel(
  input: WasmRevisionKernelInput
): Promise<WasmRevisionKernelResult> {
  const startedAt = performance.now()
  const wasm = getWasmRuntime()
  const module = await getCompiledWasmModule()
  const instance = await wasm.instantiate(module)
  const exports = instance.exports as unknown as WasmVerifierExports

  const memBytes = new Uint8Array(exports.memory.buffer)
  const memView = new DataView(exports.memory.buffer)

  const compareStringsInWasm = (left: string, right: string): boolean => {
    const a = Buffer.from(left, 'utf8')
    const b = Buffer.from(right, 'utf8')
    if (a.length === 0 || a.length !== b.length) return false
    if (a.length * 2 > memBytes.length) return false
    memBytes.set(a, 0)
    memBytes.set(b, a.length)
    return exports.verify_hash_eq(0, a.length, a.length) === 1
  }

  const digestMatch = compareStringsInWasm(input.expectedDigest, input.actualDigest)

  let chunksValid = true
  for (const chunk of input.chunkHashes) {
    if (!compareStringsInWasm(chunk.expected, chunk.actual)) {
      chunksValid = false
      break
    }
  }

  const versionBase = 4096
  const versions = input.versions
  const maxVersions = Math.floor((memBytes.length - versionBase) / 4)
  let dagValid = false
  if (versions.length > 0 && versions.length <= maxVersions) {
    for (let i = 0; i < versions.length; i += 1) {
      memView.setInt32(versionBase + i * 4, versions[i] ?? 0, true)
    }
    dagValid = exports.verify_dag_versions(versionBase, versions.length) === 1
  }

  const witnessBytes = Buffer.from(input.witnessPayload, 'utf8')
  const witnessPtr = 16384
  const maxWitnessLen = memBytes.length - witnessPtr
  const boundedWitness = witnessBytes.subarray(0, Math.max(0, maxWitnessLen))
  memBytes.set(boundedWitness, witnessPtr)
  const rawChecksum = exports.compute_witness_checksum(witnessPtr, boundedWitness.length) >>> 0
  const witnessHex = `0x${rawChecksum.toString(16).padStart(8, '0')}`

  const durationMs = Math.max(0, Math.round((performance.now() - startedAt) * 1000) / 1000)
  return {
    ok: digestMatch && dagValid && chunksValid,
    digestMatch,
    dagValid,
    chunksValid,
    witnessHex,
    wasmModuleSha256: WASM_VERIFIER_SHA256,
    durationMs
  }
}
