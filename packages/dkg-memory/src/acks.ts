// SPDX-License-Identifier: GPL-3.0-or-later
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { canonicalJson, sha256Hex } from '@opendkg/core'

export interface PeerIdentity {
  peerId: string
  privateKeyPem: string
  publicKeyPem: string
}

/** Ed25519 key pair for one peer. Keys stay PEM so they can be stored and pinned. */
export function createPeerIdentity(peerId: string): PeerIdentity {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    peerId,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString()
  }
}

export interface AckPayload {
  ackVersion: 1
  revisionId: string
  contentHash: string
  subgraph: string
  peerId: string
  peerPublicKey: string
  manifestDigest: string
  receivedAt: string
}

export interface AckEnvelope extends AckPayload {
  signature: string
}

/** Digest of the manifest a peer acknowledges; recomputed, never trusted. */
export function manifestDigestFor(revisionId: string, contentHash: string, subgraph: string): string {
  return `sha256:${sha256Hex(canonicalJson({ revisionId, contentHash, subgraph }))}`
}

export function buildAckPayload(input: {
  revisionId: string
  contentHash: string
  subgraph: string
  identity: Pick<PeerIdentity, 'peerId' | 'publicKeyPem'>
  receivedAt?: string
}): AckPayload {
  return {
    ackVersion: 1,
    revisionId: input.revisionId,
    contentHash: input.contentHash,
    subgraph: input.subgraph,
    peerId: input.identity.peerId,
    peerPublicKey: input.identity.publicKeyPem,
    manifestDigest: manifestDigestFor(input.revisionId, input.contentHash, input.subgraph),
    receivedAt: input.receivedAt ?? new Date().toISOString()
  }
}

export function signAck(identity: PeerIdentity, payload: AckPayload): AckEnvelope {
  const signature = sign(
    null,
    Buffer.from(canonicalJson(payload), 'utf8'),
    createPrivateKey(identity.privateKeyPem)
  ).toString('base64')
  return { ...payload, signature }
}

/** Verifies the signature only; the caller must still compare the pinned key. */
export function verifyAck(envelope: AckEnvelope): boolean {
  if (envelope.ackVersion !== 1) return false
  try {
    const { signature, ...payload } = envelope
    return verify(
      null,
      Buffer.from(canonicalJson(payload), 'utf8'),
      createPublicKey(envelope.peerPublicKey),
      Buffer.from(signature, 'base64')
    )
  } catch {
    return false
  }
}
