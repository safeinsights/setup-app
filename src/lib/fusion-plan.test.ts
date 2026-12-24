import { beforeEach, describe, expect, it } from 'vitest'
import { fusionJob, hubJob, useOrgKey } from '@/tests/fusion.helpers'
import { fusionEnabled, isFusionJob, planFusionJob, researchFusionEnv, tunnelImage } from './fusion-plan'

describe('fusion plan', () => {
    beforeEach(useOrgKey)

    it('tells a fusion job from an ordinary one', () => {
        const job = fusionJob()
        expect(isFusionJob(job)).toBe(true)
        expect(isFusionJob({ ...job, fusion: undefined })).toBe(false)
        expect(isFusionJob({ ...job, studyId: undefined })).toBe(false)
    })

    it('is enabled by naming a tunnel image', () => {
        expect(fusionEnabled()).toBe(false)
        expect(() => tunnelImage()).toThrow('FUSION_TUNNEL_IMAGE')
        process.env.FUSION_TUNNEL_IMAGE = 'registry/tunnel:1'
        expect(fusionEnabled()).toBe(true)
        expect(tunnelImage()).toBe('registry/tunnel:1')
    })

    it('plans one tunnel for a two-party job and gives the research container single values', () => {
        const plan = planFusionJob(fusionJob())
        expect(plan.role).toBe('source')
        expect(plan.tunnels).toHaveLength(1)
        expect(plan.tunnels[0].port).toBe(3003)
        expect(plan.tunnels[0].provisionToken).not.toBe(plan.tunnels[0].localApiToken)

        expect(researchFusionEnv(plan, (tunnel) => `http://t:${tunnel.port}`)).toEqual({
            plain: { FUSION_ROLE: 'source', FUSION_TUNNEL_ENDPOINT: 'http://t:3003' },
            secret: { FUSION_TUNNEL_TOKEN: plan.tunnels[0].localApiToken },
        })
    })

    it('plans one tunnel per leg for a hub and keys the research container maps by peer', () => {
        const plan = planFusionJob(hubJob())
        expect(plan.role).toBe('destination')
        expect(plan.tunnels.map((tunnel) => tunnel.port)).toEqual([3003, 3004])
        const tokens = plan.tunnels.flatMap((tunnel) => [tunnel.provisionToken, tunnel.localApiToken])
        expect(new Set(tokens).size).toBe(4)

        const env = researchFusionEnv(plan, (tunnel) => `http://127.0.0.1:${tunnel.port}`)
        expect(env.plain.FUSION_ROLE).toBe('destination')
        expect(JSON.parse(env.plain.FUSION_TUNNEL_ENDPOINTS)).toEqual({
            'dp-a': 'http://127.0.0.1:3003',
            'dp-b': 'http://127.0.0.1:3004',
        })
        expect(JSON.parse(env.secret.FUSION_TUNNEL_TOKENS)).toEqual({
            'dp-a': plan.tunnels[0].localApiToken,
            'dp-b': plan.tunnels[1].localApiToken,
        })
        expect(env.plain.FUSION_TUNNEL_ENDPOINT).toBeUndefined()
    })
})
