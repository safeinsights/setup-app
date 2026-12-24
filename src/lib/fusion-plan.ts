import { deriveTunnelToken } from './fusion-keys'
import type { FusionLeg, Role } from './fusion-schemas'
import type { ManagementAppJob } from './types'
import { ensureValueWithError } from './utils'

// What a backend needs to start a fusion job: one tunnel per leg next to the research container, and
// the research container's side of the SDK environment contract (fusion-sdk spec/env.md).

export const TUNNEL_BASE_PORT = 3003

export type FusionJobRef = ManagementAppJob & { studyId: string; fusion: NonNullable<ManagementAppJob['fusion']> }

export const isFusionJob = (job: ManagementAppJob): job is FusionJobRef => !!job.fusion && !!job.studyId

export type TunnelPlan = {
    leg: FusionLeg
    index: number
    // Distinct per leg, because on Kubernetes and ECS the tunnels of a job share one network namespace
    port: number
    provisionToken: string
    localApiToken: string
}

export type FusionPlan = { role: Role; tunnels: TunnelPlan[] }

export const tunnelImage = (): string =>
    ensureValueWithError(process.env.FUSION_TUNNEL_IMAGE, 'Env var FUSION_TUNNEL_IMAGE not found')

// An enclave that cannot run a tunnel must not be handed fusion jobs: it would launch each side on its own
export const fusionEnabled = (): boolean => !!process.env.FUSION_TUNNEL_IMAGE

export const planFusionJob = (job: FusionJobRef): FusionPlan => ({
    role: job.fusion.legs[0].role,
    tunnels: job.fusion.legs.map((leg, index) => ({
        leg,
        index,
        port: TUNNEL_BASE_PORT + index,
        provisionToken: deriveTunnelToken('provision', job.jobId, leg.legId),
        localApiToken: deriveTunnelToken('local-api', job.jobId, leg.legId),
    })),
})

export type ResearchFusionEnv = { plain: Record<string, string>; secret: Record<string, string> }

// Single values for one leg, JSON maps keyed by peer for several. `secret` holds the bearer tokens,
// which go in as secrets wherever the backend has them.
export const researchFusionEnv = (plan: FusionPlan, endpointOf: (tunnel: TunnelPlan) => string): ResearchFusionEnv => {
    if (plan.tunnels.length === 1) {
        const [tunnel] = plan.tunnels
        return {
            plain: { FUSION_ROLE: plan.role, FUSION_TUNNEL_ENDPOINT: endpointOf(tunnel) },
            secret: { FUSION_TUNNEL_TOKEN: tunnel.localApiToken },
        }
    }
    const byPeer = (valueOf: (tunnel: TunnelPlan) => string) =>
        JSON.stringify(Object.fromEntries(plan.tunnels.map((tunnel) => [tunnel.leg.peerOrgSlug, valueOf(tunnel)])))
    return {
        plain: { FUSION_ROLE: plan.role, FUSION_TUNNEL_ENDPOINTS: byPeer(endpointOf) },
        secret: { FUSION_TUNNEL_TOKENS: byPeer((tunnel) => tunnel.localApiToken) },
    }
}
