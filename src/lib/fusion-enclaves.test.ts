// The fusion paths of the ready poll, the shared run loop and the Docker and Kubernetes enclaves.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getServiceAccountDir } from '@/tests/unit.helpers'
import { JOB_ID, PEER_KEY, STUDY_ID, fusionJob, useOrgKey } from '@/tests/fusion.helpers'
import * as api from './api'
import { DockerEnclave } from './docker-enclave'
import { Enclave } from './enclave'
import { cleanupFusionJobs, launchFusionStudy, locateDockerTunnel } from './fusion-docker'
import { deleteFusionSecret, launchFusionKubernetesJob, locateKubernetesTunnel } from './fusion-kube'
import { fusionSupervisor } from './fusion-supervisor'
import { KubernetesEnclave } from './kube-enclave'
import { CONTAINER_TYPES, type DockerApiContainersResponse, type KubernetesJob, type KubernetesPod } from './types'

vi.mock('./api', async (original) => {
    const actual = await original<typeof import('./api')>()
    return {
        ...actual,
        managementAppGetReadyStudiesRequest: vi.fn(actual.managementAppGetReadyStudiesRequest),
        toaUpdateJobStatus: vi.fn(),
        toaSendLogs: vi.fn(),
        dockerApiCall: vi.fn(),
        k8sApiCall: vi.fn(),
        k8sGetPodLogs: vi.fn(),
        managementAppGetJobStatus: vi.fn(),
        dockerGetContainerLogs: vi.fn(),
    }
})
vi.mock('./fusion-docker', async (original) => ({
    ...(await original<typeof import('./fusion-docker')>()),
    launchFusionStudy: vi.fn(),
    locateDockerTunnel: vi.fn(),
    cleanupFusionJobs: vi.fn(),
}))
vi.mock('./fusion-kube', async (original) => ({
    ...(await original<typeof import('./fusion-kube')>()),
    launchFusionKubernetesJob: vi.fn(),
    locateKubernetesTunnel: vi.fn(),
    deleteFusionSecret: vi.fn(),
}))

const TOA = `https://toa:67890/api/job/${JOB_ID}`
const ordinary = { jobId: 'ordinary', title: 'Ordinary', containerLocation: 'image', researcherId: 'r' }
const tunnel = { index: 0 } as never

beforeEach(() => {
    useOrgKey()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(fusionSupervisor, 'reconcile').mockImplementation(() => {})
    vi.spyOn(fusionSupervisor, 'ensure').mockImplementation(() => {})
})

describe('the ready poll', () => {
    const wireLeg = {
        legId: 'leg-a',
        role: 'source',
        peerOrgSlug: 'dp-b',
        peerOrgPublicKeyPem: PEER_KEY.publicKey,
        direction: 'dp-a->dp-b',
        caps: null,
    }
    const wireJob = (fusion: unknown, more: Record<string, unknown> = { studyId: STUDY_ID }) => ({
        ...ordinary,
        jobId: JOB_ID,
        ...more,
        fusion,
    })
    const answer = (...jobs: unknown[]) => {
        const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ jobs })))
        global.fetch = fetchMock
        return fetchMock
    }
    const fusion = { relayEndpoint: 'wss://relay.example/ws', legs: [wireLeg] }

    it('asks for fusion jobs only when a tunnel image is set, without following redirects and with a timeout', async () => {
        process.env.FUSION_TUNNEL_IMAGE = 'registry/tunnel:1'
        const fetchMock = answer(ordinary, wireJob(fusion))

        const { jobs } = await api.managementAppGetReadyStudiesRequest()

        const [url, init] = fetchMock.mock.calls[0]
        expect(url).toBe('https://bma:12345/api/studies/ready?fusion=1')
        expect(init.redirect).toBe('error')
        expect(init.signal).toBeInstanceOf(AbortSignal)
        expect(jobs).toHaveLength(2)
        expect(jobs[0]).toEqual(ordinary)
        // Limits the study did not set arrive as null and are read as none
        expect(jobs[1].fusion?.legs[0].caps).toEqual({})
    })

    it.each([
        ['has a leg that does not fit the contract', wireJob({ ...fusion, legs: [{ ...wireLeg, role: 'observer' }] })],
        ['names the same peer on two legs', wireJob({ ...fusion, legs: [wireLeg, { ...wireLeg, legId: 'leg-b' }] })],
        [
            'mixes roles',
            wireJob({
                ...fusion,
                legs: [wireLeg, { ...wireLeg, legId: 'leg-b', peerOrgSlug: 'dp-c', role: 'destination' }],
            }),
        ],
        [
            'points at a relay that is not a WebSocket endpoint',
            wireJob({ ...fusion, relayEndpoint: 'file:///etc/passwd' }),
        ],
        ['has no study id', wireJob(fusion, {})],
    ])('leaves out a fusion job that %s, and still runs the others', async (_, job) => {
        process.env.FUSION_TUNNEL_IMAGE = 'registry/tunnel:1'
        answer(job, ordinary)

        expect(await api.managementAppGetReadyStudiesRequest()).toEqual({ jobs: [ordinary] })
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`Leaving out fusion job ${JOB_ID}`))
    })

    it('never runs a fusion job as an ordinary one when it was not asked for', async () => {
        const fetchMock = answer(wireJob(fusion), ordinary)

        expect(await api.managementAppGetReadyStudiesRequest()).toEqual({ jobs: [ordinary] })
        expect(fetchMock.mock.calls[0][0]).toBe('https://bma:12345/api/studies/ready')
    })
})

describe('the run loop', () => {
    class TestEnclave extends Enclave<{ jobId: string }> {
        launchStudy = vi.fn()
        cleanup = vi.fn()
        getDeployedStudies = vi.fn().mockResolvedValue([])
        getAllStudiesInEnclave = vi.fn().mockResolvedValue([])
        checkForErroredJobs = vi.fn()
        filterJobsInEnclave = vi.fn((ready) => ready)
    }

    it('brokers every listed fusion job each poll, and only fusion jobs', async () => {
        process.env.FUSION_TUNNEL_IMAGE = 'registry/tunnel:1'
        const job = fusionJob()
        vi.mocked(api.managementAppGetReadyStudiesRequest).mockResolvedValue({ jobs: [ordinary, job] })
        const enclave = new TestEnclave()
        // Already deployed: nothing is launched, and the leg is brokered all the same
        enclave.filterJobsInEnclave.mockReturnValue({ jobs: [] })

        await enclave.runStudies()

        expect(enclave.launchStudy).not.toHaveBeenCalled()
        expect(fusionSupervisor.reconcile).toHaveBeenCalledWith([job])
        expect(fusionSupervisor.ensure).toHaveBeenCalledExactlyOnceWith(job, expect.any(Function))
        expect(enclave.cleanup).toHaveBeenCalledOnce()
    })

    it('does not broker a fusion job whose launch just failed', async () => {
        process.env.FUSION_TUNNEL_IMAGE = 'registry/tunnel:1'
        vi.mocked(api.managementAppGetReadyStudiesRequest).mockResolvedValue({ jobs: [fusionJob()] })
        const enclave = new TestEnclave()
        enclave.launchStudy.mockRejectedValue(new Error('no image'))

        await enclave.runStudies()

        expect(api.toaUpdateJobStatus).toHaveBeenCalledWith(JOB_ID, {
            status: 'JOB-ERRORED',
            message: 'Error: no image',
        })
        expect(fusionSupervisor.ensure).not.toHaveBeenCalled()
    })

    it('leaves the supervisor alone when this enclave runs no fusion jobs', async () => {
        vi.mocked(api.managementAppGetReadyStudiesRequest).mockResolvedValue({ jobs: [ordinary] })

        await new TestEnclave().runStudies()

        expect(fusionSupervisor.reconcile).not.toHaveBeenCalled()
    })

    it('cannot locate a tunnel on a backend that has not said how', async () => {
        process.env.FUSION_TUNNEL_IMAGE = 'registry/tunnel:1'
        const job = fusionJob()
        vi.mocked(api.managementAppGetReadyStudiesRequest).mockResolvedValue({ jobs: [job] })

        await new TestEnclave().runStudies()

        const [, locate] = vi.mocked(fusionSupervisor.ensure).mock.calls[0]
        await expect(locate(job, tunnel)).rejects.toThrow('not implemented')
    })
})

describe('DockerEnclave', () => {
    it('launches a fusion job with its tunnels and finds them again', async () => {
        const job = fusionJob()
        const enclave = new DockerEnclave()

        await enclave.launchStudy(job, TOA)
        await enclave.locateTunnel(job, tunnel)

        expect(launchFusionStudy).toHaveBeenCalledExactlyOnceWith(job, TOA)
        expect(locateDockerTunnel).toHaveBeenCalledExactlyOnceWith(job, tunnel)
        expect(api.dockerApiCall).not.toHaveBeenCalled()
    })

    const exited = (Id: string, labels: Record<string, string>): DockerApiContainersResponse => ({
        Id,
        Image: 'image',
        Names: [Id],
        ImageID: 'sha',
        Command: 'run',
        Labels: { component: CONTAINER_TYPES.RESEARCH_CONTAINER, 'managed-by': 'setup-app', ...labels },
        State: 'exited',
        Status: 'exited',
    })
    const daemon = (all: DockerApiContainersResponse[], ExitCode: number) => {
        vi.mocked(api.dockerApiCall).mockImplementation(
            async (method, path) =>
                (method === 'GET' && path.startsWith('containers/json') ? all : { State: { ExitCode } }) as never,
        )
        return () => vi.mocked(api.dockerApiCall).mock.calls.map(([method, path]) => `${method} ${path}`)
    }

    it('leaves the containers of a fusion job to the fusion cleanup', async () => {
        const all = [
            exited('fusion-rc', { instance: JOB_ID, 'fusion-role': 'source', 'fusion-enclave': 'dp-a' }),
            exited('plain-rc', { instance: 'ordinary' }),
        ]
        const touched = daemon(all, 0)

        await new DockerEnclave().cleanup()

        expect(cleanupFusionJobs).toHaveBeenCalledExactlyOnceWith(all)
        expect(touched().some((call) => call.includes('fusion-rc'))).toBe(false)
        expect(touched()).toContain('DELETE containers/plain-rc')
    })

    it('reports its own failed fusion research container, and not that of another organization', async () => {
        vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' } as never)
        vi.mocked(api.dockerGetContainerLogs).mockResolvedValue([])
        const touched = daemon(
            [
                exited('own-rc', { instance: JOB_ID, 'fusion-role': 'source', 'fusion-enclave': 'dp-a' }),
                exited('foreign-rc', { instance: 'their-job', 'fusion-role': 'destination', 'fusion-enclave': 'dp-b' }),
            ],
            1,
        )

        await new DockerEnclave().checkForErroredJobs()

        expect(api.toaUpdateJobStatus).toHaveBeenCalledExactlyOnceWith(
            JOB_ID,
            expect.objectContaining({ status: 'JOB-ERRORED' }),
        )
        expect(touched()).toContain('DELETE containers/own-rc')
        expect(touched().some((call) => call.includes('foreign-rc'))).toBe(false)
    })
})

describe('KubernetesEnclave', () => {
    const labels = (role?: string) => ({
        'managed-by': CONTAINER_TYPES.SETUP_APP,
        component: CONTAINER_TYPES.RESEARCH_CONTAINER,
        instance: JOB_ID,
        ...(role ? { 'fusion-role': role } : {}),
    })
    const completedJob = (role?: string) =>
        ({
            metadata: { name: 'job-1', namespace: 'ns', labels: labels(role) },
            status: { conditions: [{ type: 'Complete', status: 'True' }] },
        }) as unknown as KubernetesJob
    const pod = (role?: string) =>
        ({
            metadata: { name: 'pod-1', namespace: 'ns', labels: { ...labels(role), 'job-name': 'job-1' } },
        }) as unknown as KubernetesPod
    const cluster = (job: KubernetesJob, ...pods: KubernetesPod[]) =>
        vi.mocked(api.k8sApiCall).mockImplementation(async (group, _path, method) => {
            if (method !== 'GET') return {} as never
            return { items: group === 'batch' ? [job] : pods } as never
        })
    const deleted = () =>
        vi
            .mocked(api.k8sApiCall)
            .mock.calls.filter(([, , method]) => method === 'DELETE')
            .map(([, path]) => path)
    const logs = [{ timestamp: 1, message: 'served two rounds' }]

    beforeEach(() => {
        process.env.K8S_SERVICEACCOUNT_PATH = getServiceAccountDir()
        vi.mocked(api.k8sGetPodLogs).mockResolvedValue(logs)
        vi.spyOn(fusionSupervisor, 'isListed').mockReturnValue(false)
        vi.spyOn(fusionSupervisor, 'isServing').mockReturnValue(false)
        vi.spyOn(fusionSupervisor, 'needsLogUpload').mockReturnValue(true)
        vi.spyOn(fusionSupervisor, 'markLogUploaded').mockImplementation(() => {})
    })

    it('launches a fusion job with its tunnels and finds them again', async () => {
        const job = fusionJob()
        const enclave = new KubernetesEnclave()

        await enclave.launchStudy(job, TOA)
        await enclave.locateTunnel(job, tunnel)

        expect(launchFusionKubernetesJob).toHaveBeenCalledExactlyOnceWith(job, TOA)
        expect(locateKubernetesTunnel).toHaveBeenCalledExactlyOnceWith(job, tunnel)
        expect(api.k8sApiCall).not.toHaveBeenCalled()
    })

    it('sends the log of a finished source, then deletes its pod, Job and Secret', async () => {
        cluster(completedJob('source'), pod('source'))

        await new KubernetesEnclave().cleanup()

        expect(api.k8sGetPodLogs).toHaveBeenCalledWith('pod-1', `research-container-${JOB_ID}`)
        expect(api.toaSendLogs).toHaveBeenCalledExactlyOnceWith(JOB_ID, logs)
        expect(fusionSupervisor.markLogUploaded).toHaveBeenCalledWith(JOB_ID)
        expect(deleted()).toEqual(['pods/pod-1', 'jobs/job-1'])
        expect(deleteFusionSecret).toHaveBeenCalledExactlyOnceWith(JOB_ID)
    })

    it.each(['isListed', 'isServing'] as const)(
        'keeps a finished fusion job while the supervisor says %s, so it is not launched twice',
        async (still) => {
            vi.mocked(fusionSupervisor[still]).mockReturnValue(true)
            vi.mocked(fusionSupervisor.needsLogUpload).mockReturnValue(false)
            cluster(completedJob('source'), pod('source'))

            await new KubernetesEnclave().cleanup()

            expect(api.toaSendLogs).not.toHaveBeenCalled()
            expect(deleted()).toEqual([])
            expect(deleteFusionSecret).not.toHaveBeenCalled()
        },
    )

    it('sends the log of a finished destination only once its results are in', async () => {
        vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' } as never)
        cluster(completedJob('destination'), pod('destination'))
        await new KubernetesEnclave().cleanup()
        expect(api.toaSendLogs).not.toHaveBeenCalled()
        expect(deleted()).toEqual(['pods/pod-1', 'jobs/job-1'])

        vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'RUN-COMPLETE' } as never)
        cluster(completedJob('destination'), pod('destination'))
        await new KubernetesEnclave().cleanup()
        expect(api.toaSendLogs).toHaveBeenCalledExactlyOnceWith(JOB_ID, logs)
    })

    it('tries a failed source upload again next poll', async () => {
        vi.mocked(api.toaSendLogs).mockRejectedValue(new Error('TOA is down'))
        cluster(completedJob('source'), pod('source'))
        await new KubernetesEnclave().cleanup()
        expect(fusionSupervisor.markLogUploaded).not.toHaveBeenCalled()
    })

    it('deletes no Secret for an ordinary job', async () => {
        cluster(completedJob(), pod())

        await new KubernetesEnclave().cleanup()

        expect(deleted()).toEqual(['pods/pod-1', 'jobs/job-1'])
        expect(deleteFusionSecret).not.toHaveBeenCalled()
        expect(api.toaSendLogs).not.toHaveBeenCalled()
    })

    it('deletes the Secret of a failed fusion job with it, and none for an ordinary one', async () => {
        const enclave = new KubernetesEnclave()

        await enclave.removeFailedJob(pod('destination'))
        expect(deleteFusionSecret).toHaveBeenCalledExactlyOnceWith(JOB_ID)

        await enclave.removeFailedJob(pod())
        expect(deleteFusionSecret).toHaveBeenCalledOnce()
    })
})
