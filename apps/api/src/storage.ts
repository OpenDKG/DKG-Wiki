// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { resolveStoragePath } from './paths.js'

export const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024 // 25 MiB

export class StoragePathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StoragePathError'
  }
}

export class FileTooLargeError extends Error {
  constructor(
    readonly byteSize: number,
    readonly maxFileBytes: number
  ) {
    super(`File size ${byteSize} bytes exceeds limit of ${maxFileBytes} bytes`)
    this.name = 'FileTooLargeError'
  }
}

export class StorageBackendError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'StorageBackendError'
  }
}

export interface ObjectPutResult {
  key: string
  sha256: string
  byteSize: number
}

export interface ObjectStorage {
  readonly kind: 'local' | 's3'
  readonly maxFileBytes: number
  put(key: string, data: Buffer, contentType?: string): Promise<ObjectPutResult>
  get(key: string): Promise<Buffer | null>
  delete(key: string): Promise<boolean>
}

export function sha256BufferHex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function contentAddressedKey(sha256: string): string {
  if (!/^[a-f0-9]{64}$/i.test(sha256)) {
    throw new StoragePathError('Invalid SHA-256 hash for content-addressed key')
  }
  const lower = sha256.toLowerCase()
  return `blobs/${lower.slice(0, 2)}/${lower}`
}

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/

/**
 * Validate and split an object storage key into safe relative path segments.
 * Rejects leading slashes, backslashes, null bytes, `.` / `..`, and non-ASCII/special traversal forms.
 */
export function assertSafeObjectKey(key: string): string[] {
  if (typeof key !== 'string' || key.length === 0) {
    throw new StoragePathError('Object key must be a non-empty string')
  }
  if (key.includes('\0') || key.includes('\\') || key.startsWith('/') || key.endsWith('/')) {
    throw new StoragePathError(`Unsafe object key: ${key}`)
  }
  let decoded = key
  try {
    decoded = decodeURIComponent(key)
  } catch {
    throw new StoragePathError(`Malformed object key encoding: ${key}`)
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    throw new StoragePathError(`Unsafe object key: ${key}`)
  }

  const segments = key.split('/')
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..' || !SAFE_SEGMENT_RE.test(seg)) {
      throw new StoragePathError(`Invalid object key segment "${seg}"`)
    }
  }
  return segments
}

export interface LocalFsObjectStorageOptions {
  rootDir: string
  maxFileBytes?: number
}

/**
 * Content-addressed local filesystem object store (`STORAGE_KIND=local`).
 * Enforces canonical root-jail path-traversal guards and maximum file size limits.
 */
export class LocalFsObjectStorage implements ObjectStorage {
  readonly kind = 'local' as const
  readonly maxFileBytes: number
  private readonly rootReal: string

  constructor(options: LocalFsObjectStorageOptions) {
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    mkdirSync(options.rootDir, { recursive: true })
    this.rootReal = realpathSync(options.rootDir)
  }

  private resolveSafePath(key: string): string {
    const segments = assertSafeObjectKey(key)
    const candidate = resolve(this.rootReal, ...segments)
    if (candidate !== this.rootReal && !candidate.startsWith(this.rootReal + sep)) {
      throw new StoragePathError(`Object key escapes storage root: ${key}`)
    }

    // Verify no existing ancestor or target is a symlink escaping rootReal
    let cursor = this.rootReal
    for (const seg of segments) {
      cursor = resolve(cursor, seg)
      if (existsSync(cursor)) {
        const stat = lstatSync(cursor)
        if (stat.isSymbolicLink()) {
          throw new StoragePathError(`Symlink disallowed in object storage path: ${key}`)
        }
        const real = realpathSync(cursor)
        if (real !== this.rootReal && !real.startsWith(this.rootReal + sep)) {
          throw new StoragePathError(`Resolved path escapes storage root: ${key}`)
        }
      }
    }

    return candidate
  }

  async put(key: string, data: Buffer): Promise<ObjectPutResult> {
    if (data.length > this.maxFileBytes) {
      throw new FileTooLargeError(data.length, this.maxFileBytes)
    }
    const target = this.resolveSafePath(key)
    const dir = dirname(target)
    await mkdir(dir, { recursive: true })
    // Re-check resolved parent after mkdir
    const realDir = realpathSync(dir)
    if (realDir !== this.rootReal && !realDir.startsWith(this.rootReal + sep)) {
      throw new StoragePathError(`Target directory escapes storage root: ${key}`)
    }

    const sha256 = sha256BufferHex(data)
    if (!existsSync(target)) {
      const tmp = resolve(realDir, `.tmp-${randomUUID()}`)
      await writeFile(tmp, data)
      await rename(tmp, target)
    }
    return { key, sha256, byteSize: data.length }
  }

  async get(key: string): Promise<Buffer | null> {
    const target = this.resolveSafePath(key)
    try {
      const stat = lstatSync(target)
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new StoragePathError(`Invalid object file: ${key}`)
      }
      return await readFile(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async delete(key: string): Promise<boolean> {
    const target = this.resolveSafePath(key)
    try {
      await unlink(target)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }
}

export interface S3ObjectStorageOptions {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  prefix?: string
  forcePathStyle?: boolean
  maxFileBytes?: number
  fetchFn?: typeof fetch
}

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

export function buildSigV4Headers(input: {
  method: 'PUT' | 'GET' | 'DELETE'
  url: URL
  region: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  contentType?: string
  payloadHash: string
  now?: Date
}): Record<string, string> {
  const now = input.now ?? new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)

  const headerMap = new Map<string, string>()
  headerMap.set('host', input.url.host)
  headerMap.set('x-amz-content-sha256', input.payloadHash)
  headerMap.set('x-amz-date', amzDate)
  if (input.contentType) {
    headerMap.set('content-type', input.contentType)
  }
  if (input.sessionToken) {
    headerMap.set('x-amz-security-token', input.sessionToken)
  }

  const sortedKeys = [...headerMap.keys()].sort()
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headerMap.get(k)!.trim()}\n`).join('')
  const signedHeaders = sortedKeys.join(';')

  const canonicalUri = input.url.pathname
    .split('/')
    .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
    .join('/')

  const queryPairs = [...input.url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))
  const canonicalQuery = queryPairs
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&')

  const canonicalRequest = [
    input.method,
    canonicalUri || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    input.payloadHash
  ].join('\n')

  const credentialScope = `${dateStamp}/${input.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256BufferHex(canonicalRequest)].join('\n')

  const kDate = hmacSha256(`AWS4${input.secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, input.region)
  const kService = hmacSha256(kRegion, 's3')
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = hmacSha256(kSigning, stringToSign).toString('hex')

  const out: Record<string, string> = {}
  for (const [k, v] of headerMap.entries()) {
    if (k !== 'host') out[k] = v
  }
  out.authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return out
}

/**
 * S3-compatible object storage (`STORAGE_KIND=s3`) using standard AWS SigV4 signed `fetch`.
 */
export class S3ObjectStorage implements ObjectStorage {
  readonly kind = 's3' as const
  readonly maxFileBytes: number
  private readonly endpoint: URL
  private readonly region: string
  private readonly bucket: string
  private readonly accessKeyId: string
  private readonly secretAccessKey: string
  private readonly sessionToken?: string
  private readonly prefix: string
  private readonly forcePathStyle: boolean
  private readonly fetchFn: typeof fetch

  constructor(options: S3ObjectStorageOptions) {
    this.endpoint = new URL(options.endpoint)
    this.region = options.region
    this.bucket = options.bucket
    this.accessKeyId = options.accessKeyId
    this.secretAccessKey = options.secretAccessKey
    this.sessionToken = options.sessionToken
    this.prefix = options.prefix ? assertSafeObjectKey(options.prefix).join('/') : ''
    this.forcePathStyle = options.forcePathStyle ?? true
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.fetchFn = options.fetchFn ?? fetch
  }

  private buildObjectUrl(key: string): URL {
    const segments = assertSafeObjectKey(key)
    const objectPath = this.prefix ? `${this.prefix}/${segments.join('/')}` : segments.join('/')
    const encodedPath = objectPath.split('/').map(encodeRfc3986).join('/')

    if (this.forcePathStyle) {
      const basePath = this.endpoint.pathname.replace(/\/+$/, '')
      const url = new URL(this.endpoint.toString())
      url.pathname = `${basePath}/${encodeRfc3986(this.bucket)}/${encodedPath}`
      return url
    }

    const url = new URL(this.endpoint.toString())
    url.hostname = `${this.bucket}.${url.hostname}`
    const basePath = this.endpoint.pathname.replace(/\/+$/, '')
    url.pathname = `${basePath}/${encodedPath}`
    return url
  }

  async put(key: string, data: Buffer, contentType = 'application/octet-stream'): Promise<ObjectPutResult> {
    if (data.length > this.maxFileBytes) {
      throw new FileTooLargeError(data.length, this.maxFileBytes)
    }
    const url = this.buildObjectUrl(key)
    const sha256 = sha256BufferHex(data)
    const headers = buildSigV4Headers({
      method: 'PUT',
      url,
      region: this.region,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      sessionToken: this.sessionToken,
      contentType,
      payloadHash: sha256
    })
    const response = await this.fetchFn(url, {
      method: 'PUT',
      headers,
      body: new Uint8Array(data)
    })
    if (!response.ok) {
      throw new StorageBackendError(response.status, `S3 PUT failed with status ${response.status}`)
    }
    return { key, sha256, byteSize: data.length }
  }

  async get(key: string): Promise<Buffer | null> {
    const url = this.buildObjectUrl(key)
    const headers = buildSigV4Headers({
      method: 'GET',
      url,
      region: this.region,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      sessionToken: this.sessionToken,
      payloadHash: EMPTY_SHA256
    })
    const response = await this.fetchFn(url, { method: 'GET', headers })
    if (response.status === 404) return null
    if (!response.ok) {
      throw new StorageBackendError(response.status, `S3 GET failed with status ${response.status}`)
    }
    return Buffer.from(await response.arrayBuffer())
  }

  async delete(key: string): Promise<boolean> {
    const url = this.buildObjectUrl(key)
    const headers = buildSigV4Headers({
      method: 'DELETE',
      url,
      region: this.region,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      sessionToken: this.sessionToken,
      payloadHash: EMPTY_SHA256
    })
    const response = await this.fetchFn(url, { method: 'DELETE', headers })
    if (response.status === 404) return false
    if (!response.ok) {
      throw new StorageBackendError(response.status, `S3 DELETE failed with status ${response.status}`)
    }
    return true
  }
}

export function createObjectStorageFromEnv(env: NodeJS.ProcessEnv = process.env): ObjectStorage {
  const kind = (env.STORAGE_KIND ?? 'local').toLowerCase()
  const rawMax = env.STORAGE_MAX_FILE_BYTES ? Number(env.STORAGE_MAX_FILE_BYTES) : DEFAULT_MAX_FILE_BYTES
  const maxFileBytes = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : DEFAULT_MAX_FILE_BYTES

  if (kind === 's3') {
    const endpoint = env.S3_ENDPOINT
    const bucket = env.S3_BUCKET
    const accessKeyId = env.S3_ACCESS_KEY_ID
    const secretAccessKey = env.S3_SECRET_ACCESS_KEY
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
      throw new Error('STORAGE_KIND=s3 requires S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY')
    }
    return new S3ObjectStorage({
      endpoint,
      region: env.S3_REGION ?? 'us-east-1',
      bucket,
      accessKeyId,
      secretAccessKey,
      sessionToken: env.S3_SESSION_TOKEN,
      prefix: env.S3_PREFIX,
      forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false',
      maxFileBytes
    })
  }

  return new LocalFsObjectStorage({
    rootDir: resolveStoragePath(env.STORAGE_PATH, env),
    maxFileBytes
  })
}
