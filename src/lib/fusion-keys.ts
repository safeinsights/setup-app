import { createPrivateKey, hkdfSync, sign as rsaSign, type KeyObject } from 'node:crypto'
import { ensureValueWithError } from './utils'

// Byte-for-byte the tunnel's signature payload (fusion-tunnel-app src/schemas/bma.ts). The peer's
// tunnel verifies the blob against this organization's pinned key, so a difference here rejects it.
const TUNNEL_KEY_DOMAIN = 'SI-FUSION-TUNNEL-KEY-v1'

export type KeyBlobSignatureInput = {
    studyId: string
    jobId: string
    legId: string
    connectionId: string
    publicKey: Buffer
    popKey: Buffer
}

const lengthPrefixed = (value: string): Buffer => {
    const bytes = Buffer.from(value, 'utf8')
    if (bytes.byteLength > 0xffff) throw new RangeError('signature field exceeds 65535 bytes')
    const length = Buffer.alloc(2)
    length.writeUInt16BE(bytes.byteLength, 0)
    return Buffer.concat([length, bytes])
}

export const keyBlobSignaturePayload = (input: KeyBlobSignatureInput): Buffer =>
    Buffer.concat([
        Buffer.from(TUNNEL_KEY_DOMAIN, 'ascii'),
        lengthPrefixed(input.studyId),
        lengthPrefixed(input.jobId),
        lengthPrefixed(input.legId),
        lengthPrefixed(input.connectionId),
        input.publicKey,
        input.popKey,
    ])

export const orgPrivateKey = (): KeyObject =>
    createPrivateKey(ensureValueWithError(process.env.MANAGEMENT_APP_PRIVATE_KEY, 'MANAGEMENT_APP_PRIVATE_KEY not set'))

export const signKeyBlob = (input: KeyBlobSignatureInput): string =>
    rsaSign('sha256', keyBlobSignaturePayload(input), orgPrivateKey()).toString('base64url')

export type TunnelTokenKind = 'provision' | 'local-api'

// One token per tunnel and purpose, derived rather than stored: a restarted Setup App has to present
// the same provisioning token to a tunnel it finds running, and it keeps no state. The derivation is
// one way, so a token says nothing about the key or about any other tunnel's token.
export const deriveTunnelToken = (kind: TunnelTokenKind, jobId: string, legId: string): string => {
    const secret = orgPrivateKey().export({ type: 'pkcs8', format: 'der' })
    const info = Buffer.concat([Buffer.from('si-setup-app-fusion-v1'), ...[kind, jobId, legId].map(lengthPrefixed)])
    return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), info, 32)).toString('base64url')
}
