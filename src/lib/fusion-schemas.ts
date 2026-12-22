import { z } from 'zod'

// The Setup App side of the fusion contract, copied from fusion-tunnel-app at daca228:
// src/schemas/{provisioning,broker,bma}.ts, src/lib/lifecycle.ts and the budget and terminal code in
// src/schemas/channel.ts. That repo owns it. Change it there first, then copy.

const KEY_BYTES = 32
const MAX_KEY_GENERATION = 0xffff_ffff

const base64urlBytes = (bytes: number) =>
    z.base64url().refine((value) => Buffer.from(value, 'base64url').byteLength === bytes, {
        message: `must decode to ${bytes} bytes`,
    })
const Id = z.string().min(1).max(128)
const OrgSlug = z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)

export const TUNNEL_STATES = [
    'AWAITING_CONFIG',
    'CONFIGURED',
    'PEER_KEY_VERIFIED',
    'RELAY_ATTACHED',
    'CHANNEL_UP',
    'CLOSING',
    'CLOSED',
    'ERRORED',
    'LIMIT_EXCEEDED',
] as const
export type TunnelState = (typeof TUNNEL_STATES)[number]
export const TERMINAL_STATES: ReadonlySet<TunnelState> = new Set<TunnelState>(['CLOSED', 'ERRORED', 'LIMIT_EXCEEDED'])

export const RoleSchema = z.enum(['source', 'destination'])
export type Role = z.infer<typeof RoleSchema>

// ---- provisioning (the tunnel's /local/identity and /local/configure) -------------------------

export const IdentityResponseSchema = z.object({
    connectionId: z.uuid(),
    publicKey: base64urlBytes(KEY_BYTES),
    popKey: base64urlBytes(KEY_BYTES),
    fingerprint: base64urlBytes(KEY_BYTES),
})
export type IdentityResponse = z.infer<typeof IdentityResponseSchema>

export const CapsSchema = z.object({
    maxRounds: z.int().positive().optional(),
    maxRoundsPerHour: z.int().positive().optional(),
    maxResponsePlaintextBytesPerRound: z.int().positive().optional(),
    maxCumulativeResponsePlaintextBytes: z.int().positive().optional(),
    maxQueryPlaintextBytesPerRound: z.int().positive().optional(),
    maxCumulativeQueryPlaintextBytes: z.int().positive().optional(),
})
export type Caps = z.infer<typeof CapsSchema>

export const CapsConsumedSchema = z.object({
    rounds: z.int().nonnegative(),
    responsePlaintextBytes: z.int().nonnegative(),
    queryPlaintextBytes: z.int().nonnegative(),
})
export type CapsConsumed = z.infer<typeof CapsConsumedSchema>

export const GuardsSchema = z.object({
    maxDistinctPersonIds: z.int().positive().optional(),
    minGroupSize: z.int().positive().optional(),
})

export const OperationSchema = z.object({
    name: z.string().min(1).max(128),
    cardinality: z.enum(['aggregate', 'per-group', 'per-record']),
})

export const PemPublicKeySchema = z
    .string()
    .max(16_384)
    .regex(/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----\s*$/, {
        message: 'must be an SPKI public key PEM',
    })

const RelayEndpointSchema = z.url({ protocol: /^(wss|ws|https|http)$/ })

export const ConfigurationBundleSchema = z.object({
    studyId: Id,
    jobId: Id,
    legId: Id,
    role: RoleSchema,
    direction: z.string().min(1).max(128),
    orgSlug: OrgSlug,
    peerOrgSlug: OrgSlug,
    keyGeneration: z.int().positive().max(MAX_KEY_GENERATION),
    relay: z.object({
        endpoint: RelayEndpointSchema,
        sessionId: Id,
        token: z.string().min(1).max(8192),
    }),
    sessionNonce: base64urlBytes(KEY_BYTES),
    peerOrgPublicKey: PemPublicKeySchema,
    localApiToken: z.string().min(16).max(512),
    caps: CapsSchema.default({}),
    capsConsumed: CapsConsumedSchema.optional(),
    guards: GuardsSchema.optional(),
    operations: z.array(OperationSchema).max(256).optional(),
})
export type ConfigurationBundle = z.input<typeof ConfigurationBundleSchema>

// ---- Management App (/tunnel/*) ---------------------------------------------------------------

const KeyBlobSchema = z.object({
    connectionId: z.uuid(),
    publicKey: base64urlBytes(KEY_BYTES),
    popKey: base64urlBytes(KEY_BYTES),
    fingerprint: base64urlBytes(KEY_BYTES),
    keySignature: z.base64url().min(1),
})

export const PublishKeyResponseSchema = z.object({ generation: z.int().positive().max(MAX_KEY_GENERATION) })

export const PeerKeyResponseSchema = KeyBlobSchema.extend({
    studyId: Id,
    jobId: Id,
    legId: Id,
    orgSlug: OrgSlug,
    generation: z.int().positive().max(MAX_KEY_GENERATION),
})
export type PeerKeyResponse = z.infer<typeof PeerKeyResponseSchema>

export const RelaySessionResponseSchema = z.object({
    relayEndpoint: RelayEndpointSchema,
    relaySessionId: Id,
    relayToken: z.string().min(1),
    relayTokenExpiresAt: z.iso.datetime(),
    role: RoleSchema,
    direction: z.string().min(1).max(128),
    peerOrgSlug: OrgSlug,
    sessionNonce: base64urlBytes(KEY_BYTES),
})
export type RelaySessionResponse = z.infer<typeof RelaySessionResponseSchema>

const BudgetSchema = z.object({
    roundsUsed: z.int().nonnegative(),
    roundsMax: z.int().positive().optional(),
    responseBytesUsed: z.int().nonnegative(),
    responseBytesMax: z.int().positive().optional(),
    queryBytesUsed: z.int().nonnegative(),
    queryBytesMax: z.int().positive().optional(),
    roundsPerHourUsed: z.int().nonnegative().optional(),
    roundsPerHourMax: z.int().positive().optional(),
})

// Strict, so a report can carry counters and identifiers but never payload content. The one free
// text field, `terminal.reason`, is forwarded inside the report and used nowhere else.
export const StatusReportSchema = z.strictObject({
    studyId: Id,
    jobId: Id,
    legId: Id,
    orgSlug: OrgSlug,
    role: RoleSchema,
    connectionId: z.uuid(),
    state: z.enum(TUNNEL_STATES),
    relayAdmitted: z.boolean(),
    epochTag: z
        .string()
        .regex(/^[0-9a-f]{16}$/)
        .optional(),
    ownGeneration: z.int().positive(),
    peerGeneration: z.int().positive().optional(),
    framesSent: z.int().nonnegative(),
    messagesSent: z.int().nonnegative(),
    messagesAcked: z.int().nonnegative(),
    messagesReceived: z.int().nonnegative(),
    roundsCompleted: z.int().nonnegative(),
    outboxDepth: z.int().nonnegative(),
    pendingAcks: z.int().nonnegative(),
    caps: z.strictObject({ consumed: CapsConsumedSchema, budget: BudgetSchema }).optional(),
    peerKeyRejected: z.boolean(),
    terminal: z
        .strictObject({
            code: z.enum(['STUDY_COMPLETE', 'SESSION_ERRORED', 'LIMIT_EXCEEDED']),
            reason: z.string().max(256),
        })
        .optional(),
    reason: z.enum(['interval', 'near_limit', 'transition', 'terminal', 'shutdown']),
    reportedAt: z.iso.datetime(),
})
export type StatusReport = z.infer<typeof StatusReportSchema>

// ---- broker (the tunnel's /local/status, /local/peer-key, /local/relay-token) -----------------

export const LocalStatusResponseSchema = z.strictObject({
    state: z.enum(TUNNEL_STATES),
    report: StatusReportSchema.optional(),
    reportSeq: z.int().positive().optional(),
    awaitingPeerGeneration: z.int().positive().optional(),
    relayTokenExpiresAt: z.iso.datetime().optional(),
    relayTokenRefused: z.literal(true).optional(),
})
export type LocalStatusResponse = z.infer<typeof LocalStatusResponseSchema>

export const StatusAckResponseSchema = z.object({ state: z.enum(TUNNEL_STATES), acknowledged: z.boolean() })

// ---- the ready poll (management-app src/server/fusion/ready.ts) -------------------------------

export const FusionLegSchema = z.object({
    legId: Id,
    role: RoleSchema,
    peerOrgSlug: OrgSlug,
    peerOrgPublicKeyPem: PemPublicKeySchema,
    direction: z.string().min(1).max(128),
    caps: CapsSchema.nullish().transform((caps) => caps ?? {}),
    guards: GuardsSchema.optional(),
    operations: z.array(OperationSchema).max(256).optional(),
})
export type FusionLeg = z.infer<typeof FusionLegSchema>

// One peer per leg: the research container's endpoints are keyed by it.
export const FusionJobSchema = z
    .object({
        relayEndpoint: RelayEndpointSchema,
        legs: z.array(FusionLegSchema).min(1).max(64),
    })
    .refine(({ legs }) => new Set(legs.map((leg) => leg.peerOrgSlug)).size === legs.length, {
        message: 'two legs name the same peer',
    })
    .refine(({ legs }) => new Set(legs.map((leg) => leg.role)).size === 1, {
        message: 'the legs of one job disagree on its role',
    })
export type FusionJob = z.infer<typeof FusionJobSchema>
