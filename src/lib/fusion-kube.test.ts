import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getServiceAccountDir } from '@/tests/unit.helpers'
import { JOB_ID, fusionJob, hubJob, useOrgKey } from '@/tests/fusion.helpers'
import { k8sApiCall } from './api'
import {
    createFusionKubernetesResources,
    deleteFusionSecret,
    launchFusionKubernetesJob,
    locateKubernetesTunnel,
} from './fusion-kube'
import { planFusionJob } from './fusion-plan'
import { KubernetesApiError } from './types'

vi.mock('./api')

const TOA = 'https://toa:67890/api/job/' + JOB_ID
const SECRET = `fusion-${JOB_ID}`

type Container = { name: string; image: string; env: Array<Record<string, unknown>>; [key: string]: unknown }

describe('fusion on Kubernetes', () => {
    beforeEach(() => {
        useOrgKey()
        process.env.K8S_SERVICEACCOUNT_PATH = getServiceAccountDir()
        process.env.FUSION_TUNNEL_IMAGE = 'registry/tunnel:1'
        delete process.env.FUSION_TUNNEL_PULL_SECRET
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    const podOf = (job = fusionJob()) => {
        const { secret, kubeJob } = createFusionKubernetesResources(job, TOA)
        const spec = kubeJob.spec.template.spec as { containers: Container[]; imagePullSecrets: unknown[] }
        return { secret, kubeJob, spec, plan: planFusionJob(job) }
    }

    it('adds the tunnel as a sidecar that keeps its own image', () => {
        const { kubeJob, spec, plan } = podOf()
        const [research, tunnel] = spec.containers

        expect(spec.containers).toHaveLength(2)
        expect(research.image).toBe('harbor.example/dp-a/code:tag')
        expect(tunnel).toEqual({
            name: 'fusion-tunnel-0',
            image: 'registry/tunnel:1',
            ports: [{ containerPort: 3003 }],
            env: [
                { name: 'PORT', value: '3003' },
                { name: 'FUSION_PROVISION_TOKEN', valueFrom: { secretKeyRef: { name: SECRET, key: 'provision-0' } } },
            ],
            securityContext: { readOnlyRootFilesystem: true, allowPrivilegeEscalation: false },
        })
        expect(kubeJob.metadata.labels).toMatchObject({ 'fusion-role': 'source', instance: JOB_ID })
        expect(kubeJob.spec.template.metadata.labels).toMatchObject({ 'fusion-role': 'source' })
        expect(spec.imagePullSecrets).toEqual([{ name: 'si-docker-config' }])
        expect(plan.tunnels).toHaveLength(1)
    })

    it('keeps every token in the Secret and out of the Job', () => {
        const { secret, kubeJob, spec, plan } = podOf()
        const [tunnel] = plan.tunnels

        expect(secret).toMatchObject({
            kind: 'Secret',
            metadata: { name: SECRET, namespace: 'mock-namespace', labels: { instance: JOB_ID } },
            stringData: { FUSION_TUNNEL_TOKEN: tunnel.localApiToken, 'provision-0': tunnel.provisionToken },
        })
        const text = JSON.stringify(kubeJob)
        expect(text).not.toContain(tunnel.localApiToken)
        expect(text).not.toContain(tunnel.provisionToken)

        expect(spec.containers[0].env).toEqual([
            { name: 'TRUSTED_OUTPUT_ENDPOINT', value: TOA },
            { name: 'FUSION_ROLE', value: 'source' },
            { name: 'FUSION_TUNNEL_ENDPOINT', value: 'http://127.0.0.1:3003' },
            { name: 'FUSION_TUNNEL_TOKEN', valueFrom: { secretKeyRef: { name: SECRET, key: 'FUSION_TUNNEL_TOKEN' } } },
        ])
        // The research container is never pointed at a provisioning token
        expect(JSON.stringify(spec.containers[0])).not.toContain('provision-')
    })

    it('gives a hub one sidecar per leg, each on its own port', () => {
        process.env.FUSION_TUNNEL_PULL_SECRET = 'tunnel-registry'
        const { secret, spec } = podOf(hubJob())

        expect(spec.containers.map((container) => container.name)).toEqual([
            `research-container-${JOB_ID}`,
            'fusion-tunnel-0',
            'fusion-tunnel-1',
        ])
        expect(spec.containers.slice(1).map((container) => container.ports)).toEqual([
            [{ containerPort: 3003 }],
            [{ containerPort: 3004 }],
        ])
        expect(Object.keys(secret.stringData).sort()).toEqual(['FUSION_TUNNEL_TOKENS', 'provision-0', 'provision-1'])
        const endpoints = spec.containers[0].env.find((entry) => entry.name === 'FUSION_TUNNEL_ENDPOINTS')
        expect(JSON.parse(String(endpoints?.value))).toEqual({
            'dp-a': 'http://127.0.0.1:3003',
            'dp-b': 'http://127.0.0.1:3004',
        })
        expect(spec.imagePullSecrets).toEqual([{ name: 'si-docker-config' }, { name: 'tunnel-registry' }])
    })

    it('creates the Secret, then the Job', async () => {
        vi.mocked(k8sApiCall).mockResolvedValue({} as never)

        await launchFusionKubernetesJob(fusionJob(), TOA)

        expect(vi.mocked(k8sApiCall).mock.calls.map(([group, path, method]) => [group, path, method])).toEqual([
            [undefined, 'secrets', 'POST'],
            ['batch', 'jobs', 'POST'],
        ])
    })

    it('reuses a Secret an earlier attempt left behind', async () => {
        vi.mocked(k8sApiCall)
            .mockRejectedValueOnce(new KubernetesApiError(409, { reason: 'AlreadyExists' }))
            .mockResolvedValue({} as never)

        await launchFusionKubernetesJob(fusionJob(), TOA)

        expect(k8sApiCall).toHaveBeenCalledTimes(2)
    })

    it('removes the Secret again when the Job cannot be created', async () => {
        vi.mocked(k8sApiCall)
            .mockResolvedValueOnce({} as never)
            .mockRejectedValueOnce(new Error('admission denied'))
            .mockRejectedValueOnce(new Error('and the delete failed too'))

        await expect(launchFusionKubernetesJob(fusionJob(), TOA)).rejects.toThrow(
            `Failed to deploy fusion job ${JOB_ID}. Cause: admission denied`,
        )
        expect(vi.mocked(k8sApiCall).mock.calls.at(-1)).toEqual([undefined, `secrets/${SECRET}`, 'DELETE'])
    })

    it('fails the launch when the Secret cannot be created', async () => {
        vi.mocked(k8sApiCall).mockRejectedValueOnce(new KubernetesApiError(403, { reason: 'Forbidden' }))

        await expect(launchFusionKubernetesJob(fusionJob(), TOA)).rejects.toThrow('Failed to deploy fusion job')
    })

    it('deletes a Secret, and does not mind one that is gone', async () => {
        vi.mocked(k8sApiCall).mockRejectedValueOnce(new KubernetesApiError(404, {}))
        await expect(deleteFusionSecret(JOB_ID)).resolves.toBeUndefined()

        vi.mocked(k8sApiCall).mockRejectedValueOnce(new KubernetesApiError(500, {}))
        await expect(deleteFusionSecret(JOB_ID)).rejects.toThrow()
    })

    describe('locateKubernetesTunnel', () => {
        const job = hubJob()
        const pods = (status?: Record<string, unknown>) =>
            vi.mocked(k8sApiCall).mockResolvedValue({
                items: status === undefined ? [] : [{ metadata: { name: 'pod', namespace: 'ns', labels: {} }, status }],
            } as never)
        const second = () => planFusionJob(job).tunnels[1]

        it('finds the pod of the job by its labels', async () => {
            pods()

            expect(await locateKubernetesTunnel(job, second())).toEqual({ state: 'pending' })
            expect(vi.mocked(k8sApiCall).mock.calls[0]).toEqual([
                undefined,
                `pods?labelSelector=${encodeURIComponent(`instance=${JOB_ID},managed-by=setup-app`)}`,
                'GET',
            ])
        })

        it('gives the pod address and the port of that leg once the sidecar runs', async () => {
            pods({
                podIP: '10.1.2.3',
                containerStatuses: [
                    { name: 'fusion-tunnel-0', state: { running: {} } },
                    { name: 'fusion-tunnel-1', state: { running: {} } },
                ],
            })

            expect(await locateKubernetesTunnel(job, second())).toEqual({
                state: 'running',
                url: 'http://10.1.2.3:3004',
            })
        })

        it('gives the exit code of a sidecar that ended', async () => {
            pods({
                podIP: '10.1.2.3',
                containerStatuses: [{ name: 'fusion-tunnel-1', state: { terminated: { exitCode: 2 } } }],
            })

            expect(await locateKubernetesTunnel(job, second())).toEqual({ state: 'exited', exitCode: 2 })
        })

        it.each([
            [
                'the sidecar is still waiting',
                { podIP: '10.1.2.3', containerStatuses: [{ name: 'fusion-tunnel-1', state: { waiting: {} } }] },
            ],
            [
                'the pod has no address yet',
                { containerStatuses: [{ name: 'fusion-tunnel-1', state: { running: {} } }] },
            ],
            ['the pod reports no containers yet', {}],
        ])('waits while %s', async (_, status) => {
            pods(status)

            expect(await locateKubernetesTunnel(job, second())).toEqual({ state: 'pending' })
        })
    })
})
