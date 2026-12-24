import { beforeEach, describe, expect, it, vi } from 'vitest'
import { JOB_ID, fusionJob, hubJob, useOrgKey } from '@/tests/fusion.helpers'
import { dockerApiCall, dockerGetContainerLogs, managementAppGetJobStatus, toaSendLogs } from './api'
import { createContainerObject, pullContainer } from './docker'
import {
    cleanupFusionJobs,
    isForeignFusionContainer,
    isFusionContainer,
    launchFusionStudy,
    locateDockerTunnel,
    registryOf,
} from './fusion-docker'
import { planFusionJob } from './fusion-plan'
import { FusionSupervisor } from './fusion-supervisor'
import { CONTAINER_TYPES, DockerApiContainersResponse, DockerApiError } from './types'

vi.mock('./api')
vi.mock('./docker', async (original) => ({
    ...(await original<typeof import('./docker')>()),
    pullContainer: vi.fn(),
}))

const TOA = 'https://toa:67890/api/job/' + JOB_ID
const NETWORK = `fusion-${JOB_ID}`

type DockerCall = { method: string; path: string; body: unknown }
// Answers every Docker call; `answers` overrides by "METHOD path-prefix"
const docker = (answers: Record<string, (call: DockerCall) => unknown> = {}) => {
    const calls: DockerCall[] = []
    vi.mocked(dockerApiCall).mockImplementation(async (method, path, body) => {
        const call = { method, path, body }
        calls.push(call)
        const key = Object.keys(answers).find((prefix) => `${method} ${path}`.startsWith(prefix))
        if (key) return answers[key](call) as never
        return (path.startsWith('containers/create') ? { Id: `id-of-${path.split('name=')[1]}` } : {}) as never
    })
    return calls
}
const paths = (calls: DockerCall[]) => calls.map((call) => `${call.method} ${call.path}`)

describe('launchFusionStudy', () => {
    beforeEach(() => {
        useOrgKey()
        process.env.FUSION_TUNNEL_IMAGE = 'registry/tunnel:1'
        process.env.HOSTNAME = 'setup-app-container'
        delete process.env.SETUP_APP_CONTAINER
        delete process.env.RESEARCH_CONTAINER_NETWORK
        delete process.env.FUSION_TUNNEL_EGRESS_NETWORK
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    it('starts one tunnel and the research container on a network of the job', async () => {
        const job = fusionJob()
        const [tunnel] = planFusionJob(job).tunnels
        const calls = docker()

        await launchFusionStudy(job, TOA)

        expect(paths(calls)).toEqual([
            'POST networks/create',
            `POST networks/${NETWORK}/connect`,
            `POST containers/create?name=fusion-tunnel-${JOB_ID}-0`,
            `POST containers/id-of-fusion-tunnel-${JOB_ID}-0/start`,
            `POST containers/create?name=rc-${JOB_ID}`,
            `POST containers/id-of-rc-${JOB_ID}/start`,
        ])
        expect(calls[0].body).toMatchObject({ Name: NETWORK, Internal: true })
        expect(calls[1].body).toEqual({ Container: 'setup-app-container' })
        // The tunnel image is kept elsewhere than the study image, so the study registry's credential is not used for it
        expect(vi.mocked(pullContainer).mock.calls).toEqual([[job.containerLocation]])

        // The tunnel keeps its own image, holds the provisioning token, and is the only one with a way out
        expect(calls[2].body).toEqual({
            Image: 'registry/tunnel:1',
            Labels: {
                app: `fusion-tunnel-${JOB_ID}`,
                component: 'fusion-tunnel',
                'part-of': 'fusion_study',
                instance: JOB_ID,
                'managed-by': 'setup-app',
                'fusion-role': 'source',
                'fusion-leg': 'leg-a',
                'fusion-enclave': 'dp-a',
            },
            Env: ['PORT=3003', `FUSION_PROVISION_TOKEN=${tunnel.provisionToken}`],
            HostConfig: { NetworkMode: 'bridge', ReadonlyRootfs: true },
            NetworkingConfig: { EndpointsConfig: { bridge: {}, [NETWORK]: {} } },
        })

        const research = calls[4].body as ReturnType<typeof createContainerObject> & { NetworkingConfig: unknown }
        expect(research.Image).toBe(job.containerLocation)
        expect(research.Labels).toMatchObject({
            component: 'research-container',
            instance: JOB_ID,
            'fusion-role': 'source',
        })
        expect(research.Env).toEqual([
            `TRUSTED_OUTPUT_ENDPOINT=${TOA}`,
            'FUSION_ROLE=source',
            `FUSION_TUNNEL_ENDPOINT=http://fusion-tunnel-${JOB_ID}-0:3003`,
            `FUSION_TUNNEL_TOKEN=${tunnel.localApiToken}`,
        ])
        // The research container never gets the provisioning token
        expect(JSON.stringify(research)).not.toContain(tunnel.provisionToken)
        expect(research.HostConfig).toEqual({ NetworkMode: NETWORK })
        expect(research.NetworkingConfig).toEqual({ EndpointsConfig: { [NETWORK]: {} } })
    })

    it('starts a tunnel per leg for a hub and keeps the research container on its usual network too', async () => {
        process.env.RESEARCH_CONTAINER_NETWORK = 'toa-net'
        process.env.FUSION_TUNNEL_EGRESS_NETWORK = 'relay-egress'
        process.env.SETUP_APP_CONTAINER = 'named-setup-app'
        const job = hubJob()
        const calls = docker()

        await launchFusionStudy(job, TOA)

        const created = calls.filter((call) => call.path.startsWith('containers/create'))
        expect(created.map((call) => call.path.split('name=')[1])).toEqual([
            `fusion-tunnel-${JOB_ID}-0`,
            `fusion-tunnel-${JOB_ID}-1`,
            `rc-${JOB_ID}`,
        ])
        expect(calls[1].body).toEqual({ Container: 'named-setup-app' })
        expect(created[0].body).toMatchObject({
            HostConfig: { NetworkMode: 'relay-egress' },
            NetworkingConfig: { EndpointsConfig: { 'relay-egress': {}, [NETWORK]: {} } },
        })
        const research = created[2].body as { Env: string[]; HostConfig: unknown; NetworkingConfig: unknown }
        expect(research.HostConfig).toEqual({ NetworkMode: 'toa-net' })
        expect(research.NetworkingConfig).toEqual({ EndpointsConfig: { [NETWORK]: {}, 'toa-net': {} } })
        const endpoints = research.Env.find((entry) => entry.startsWith('FUSION_TUNNEL_ENDPOINTS='))
        expect(JSON.parse(String(endpoints).slice('FUSION_TUNNEL_ENDPOINTS='.length))).toEqual({
            'dp-a': `http://fusion-tunnel-${JOB_ID}-0:3003`,
            'dp-b': `http://fusion-tunnel-${JOB_ID}-1:3003`,
        })
        expect(research.Env.some((entry) => entry.startsWith('FUSION_TUNNEL_TOKENS='))).toBe(true)
    })

    it('pulls the tunnel image only from the registry the study image is in', async () => {
        process.env.FUSION_TUNNEL_IMAGE = 'harbor.example/safeinsights/tunnel:1'
        docker()

        await launchFusionStudy(fusionJob(), TOA)

        expect(vi.mocked(pullContainer).mock.calls).toEqual([
            ['harbor.example/safeinsights/tunnel:1'],
            ['harbor.example/dp-a/code:tag'],
        ])
        expect(registryOf('tunnel:1')).toBe('docker.io')
        expect(registryOf('safeinsights/tunnel:1')).toBe('docker.io')
        expect(registryOf('localhost/tunnel:1')).toBe('localhost')
        expect(registryOf('registry:5000/tunnel:1')).toBe('registry:5000')
    })

    it('carries on when this Setup App is already on the network', async () => {
        const calls = docker({
            [`POST networks/${NETWORK}/connect`]: () => {
                throw new DockerApiError(403, 'endpoint already exists in network')
            },
        })

        await launchFusionStudy(fusionJob(), TOA)

        expect(paths(calls)).toContain(`POST containers/create?name=rc-${JOB_ID}`)
    })

    it('fails the launch on any other Docker error', async () => {
        docker({
            [`POST networks/${NETWORK}/connect`]: () => {
                throw new DockerApiError(404, 'no such container')
            },
        })

        await expect(launchFusionStudy(fusionJob(), TOA)).rejects.toThrow(
            `Failed to deploy fusion job ${JOB_ID}. Cause: no such container`,
        )
    })

    it('fails the launch when Docker does not create a container', async () => {
        docker({ 'POST containers/create': () => ({}) })

        await expect(launchFusionStudy(fusionJob(), TOA)).rejects.toThrow(
            `Docker did not create fusion-tunnel-${JOB_ID}-0`,
        )
    })

    it('fails the launch when it cannot tell which container the Setup App is', async () => {
        delete process.env.HOSTNAME
        docker()

        await expect(launchFusionStudy(fusionJob(), TOA)).rejects.toThrow('Set SETUP_APP_CONTAINER')
    })
})

describe('locateDockerTunnel', () => {
    const job = fusionJob()
    let tunnel: ReturnType<typeof planFusionJob>['tunnels'][number]
    const NAME = `fusion-tunnel-${JOB_ID}-0`

    beforeEach(() => {
        useOrgKey()
        process.env.HOSTNAME = 'setup-app-container'
        tunnel = planFusionJob(job).tunnels[0]
    })

    const inspected = (State: Record<string, unknown>) => docker({ [`GET containers/${NAME}/json`]: () => ({ State }) })

    it('gives the address of a running tunnel and makes sure it can be reached', async () => {
        const calls = inspected({ Running: true, Status: 'running' })

        expect(await locateDockerTunnel(job, tunnel)).toEqual({ state: 'running', url: `http://${NAME}:3003` })
        expect(paths(calls)).toContain(`POST networks/${NETWORK}/connect`)
    })

    it.each(['exited', 'dead'])('gives the exit code of a tunnel that is %s', async (Status) => {
        inspected({ Running: false, Status, ExitCode: 2 })

        expect(await locateDockerTunnel(job, tunnel)).toEqual({ state: 'exited', exitCode: 2 })
    })

    it('waits for a tunnel that is created and not started', async () => {
        inspected({ Running: false, Status: 'created' })

        expect(await locateDockerTunnel(job, tunnel)).toEqual({ state: 'pending' })
    })

    it('calls a removed tunnel exited', async () => {
        docker({
            'GET containers/': () => {
                throw new DockerApiError(404, 'No such container')
            },
        })

        expect(await locateDockerTunnel(job, tunnel)).toEqual({ state: 'exited' })
    })

    it('passes on any other Docker error', async () => {
        docker({
            'GET containers/': () => {
                throw new Error('socket hang up')
            },
        })

        await expect(locateDockerTunnel(job, tunnel)).rejects.toThrow('socket hang up')
    })
})

describe('cleanupFusionJobs', () => {
    let supervisor: FusionSupervisor

    beforeEach(() => {
        process.env.HOSTNAME = 'setup-app-container'
        vi.spyOn(console, 'log').mockImplementation(() => {})
        supervisor = new FusionSupervisor()
        vi.mocked(dockerGetContainerLogs).mockResolvedValue([{ timestamp: 1, message: 'served two rounds' }])
        vi.mocked(toaSendLogs).mockResolvedValue({ success: true })
    })

    const container = (
        Id: string,
        component: CONTAINER_TYPES,
        State: string,
        role = 'source',
        jobId = JOB_ID,
    ): DockerApiContainersResponse => ({
        Id,
        Image: 'image',
        Names: [Id],
        ImageID: 'sha',
        Command: 'run',
        Labels: {
            component,
            instance: jobId,
            'managed-by': 'setup-app',
            'fusion-role': role,
            'fusion-enclave': 'openstax',
        },
        State,
        Status: State,
    })
    const research = (State: string, role?: string) => container('rc', CONTAINER_TYPES.RESEARCH_CONTAINER, State, role)
    const tunnel = (State: string, Id = 'tunnel') => container(Id, CONTAINER_TYPES.FUSION_TUNNEL, State)
    const finished = (ExitCode: number, agoMs = 1_000) => ({
        'GET containers/rc/json': () => ({
            State: { ExitCode, FinishedAt: new Date(Date.now() - agoMs).toISOString() },
        }),
    })

    it('tells a fusion container from an ordinary one', () => {
        expect(isFusionContainer(research('exited'))).toBe(true)
        expect(isFusionContainer({ ...research('exited'), Labels: { instance: JOB_ID } })).toBe(false)
    })

    it('leaves ordinary containers alone', async () => {
        const calls = docker()
        const ordinary = { ...research('exited'), Labels: { component: 'research-container', instance: JOB_ID } }

        await cleanupFusionJobs([ordinary], supervisor)

        expect(calls).toEqual([])
    })

    it('leaves the fusion job of another organization on the same daemon alone', async () => {
        const calls = docker(finished(0))
        const foreign = [research('exited'), tunnel('running')].map((container) => ({
            ...container,
            Labels: { ...container.Labels, 'fusion-enclave': 'another-org' },
        }))

        await cleanupFusionJobs(foreign, supervisor)

        expect(foreign.every(isForeignFusionContainer)).toBe(true)
        expect(isForeignFusionContainer(research('exited'))).toBe(false)
        expect(calls).toEqual([])
        expect(toaSendLogs).not.toHaveBeenCalled()
    })

    it('leaves a job alone while its research container runs', async () => {
        const calls = docker()

        await cleanupFusionJobs([research('running'), tunnel('running')], supervisor)

        expect(calls).toEqual([])
    })

    it('sends the log of a source that finished, once, and keeps the job while its tunnel closes', async () => {
        const calls = docker(finished(0))
        const containers = [research('exited'), tunnel('running')]

        await cleanupFusionJobs(containers, supervisor)
        await cleanupFusionJobs(containers, supervisor)

        expect(toaSendLogs).toHaveBeenCalledOnce()
        expect(toaSendLogs).toHaveBeenCalledWith(JOB_ID, [{ timestamp: 1, message: 'served two rounds' }])
        expect(paths(calls).filter((path) => !path.startsWith('GET'))).toEqual([])
    })

    it('sends the log of a destination whose results are in, once', async () => {
        vi.mocked(managementAppGetJobStatus).mockResolvedValue({ status: 'RUN-COMPLETE' })
        docker(finished(0))
        const containers = [research('exited', 'destination'), tunnel('running')]

        await cleanupFusionJobs(containers, supervisor)
        await cleanupFusionJobs(containers, supervisor)

        expect(managementAppGetJobStatus).toHaveBeenCalledExactlyOnceWith(JOB_ID)
        expect(toaSendLogs).toHaveBeenCalledExactlyOnceWith(JOB_ID, [{ timestamp: 1, message: 'served two rounds' }])
    })

    it('sends no log for a destination that ended without results: it would read as a failed run', async () => {
        vi.mocked(managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })
        docker(finished(0))
        const containers = [research('exited', 'destination'), tunnel('exited')]

        await cleanupFusionJobs(containers, supervisor)
        await cleanupFusionJobs(containers, supervisor)

        expect(managementAppGetJobStatus).toHaveBeenCalledOnce()
        expect(toaSendLogs).not.toHaveBeenCalled()
    })

    it('keeps a finished job while the Management App lists it, so it is not launched twice', async () => {
        const calls = docker(finished(0))
        supervisor.reconcile([fusionJob()])

        await cleanupFusionJobs([research('exited'), tunnel('exited')], supervisor)

        expect(paths(calls).some((path) => path.startsWith('DELETE'))).toBe(false)
    })

    it('keeps a finished job while a broker still serves it', async () => {
        const calls = docker(finished(0))
        vi.spyOn(supervisor, 'isServing').mockReturnValue(true)

        await cleanupFusionJobs([research('exited'), tunnel('exited')], supervisor)

        expect(paths(calls).some((path) => path.startsWith('DELETE'))).toBe(false)
    })

    it('removes the containers and the network once the job is over everywhere', async () => {
        const calls = docker({
            ...finished(0),
            'DELETE containers/t2': () => {
                throw new DockerApiError(404, 'No such container')
            },
        })

        await cleanupFusionJobs([research('exited'), tunnel('exited', 't1'), tunnel('dead', 't2')], supervisor)

        expect(paths(calls).slice(1)).toEqual([
            'DELETE containers/t1',
            'DELETE containers/t2',
            'DELETE containers/rc',
            `POST networks/${NETWORK}/disconnect`,
            `DELETE networks/${NETWORK}`,
        ])
        expect(calls.at(-2)?.body).toEqual({ Container: 'setup-app-container', Force: true })
    })

    it('stops a tunnel that outlives a cleanly finished research container for too long', async () => {
        const calls = docker(finished(0, 10 * 60_000))
        supervisor.markLogUploaded(JOB_ID)

        await cleanupFusionJobs(
            [research('exited', 'destination'), tunnel('running'), tunnel('exited', 't2')],
            supervisor,
        )

        expect(paths(calls)).toEqual(['GET containers/rc/json', 'POST containers/tunnel/stop?t=40'])
    })

    it('leaves a failed research container to the errored-jobs check', async () => {
        const calls = docker(finished(1))

        await cleanupFusionJobs([research('exited'), tunnel('running')], supervisor)

        expect(paths(calls)).toEqual(['GET containers/rc/json'])
        expect(toaSendLogs).not.toHaveBeenCalled()
    })

    it('stops the tunnels of a job whose research container is gone, then removes them', async () => {
        const calls = docker()

        await cleanupFusionJobs([tunnel('running')], supervisor)
        expect(paths(calls)).toEqual(['POST containers/tunnel/stop?t=40'])

        calls.length = 0
        await cleanupFusionJobs([tunnel('exited')], supervisor)
        expect(paths(calls)).toEqual([
            'DELETE containers/tunnel',
            `POST networks/${NETWORK}/disconnect`,
            `DELETE networks/${NETWORK}`,
        ])
    })

    it('tolerates a network it cannot leave or that is already gone', async () => {
        const calls = docker({
            'POST networks/': () => {
                throw new DockerApiError(404, 'not connected')
            },
            'DELETE networks/': () => {
                throw new DockerApiError(404, 'no such network')
            },
        })

        await cleanupFusionJobs([tunnel('exited')], supervisor)

        expect(paths(calls)).toHaveLength(3)
    })

    it('carries on with the next job when one cannot be cleaned up', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        const other = container('other-tunnel', CONTAINER_TYPES.FUSION_TUNNEL, 'exited', 'source', 'job-2')
        const calls = docker({
            'DELETE containers/tunnel': () => {
                throw new DockerApiError(500, 'daemon error')
            },
            'DELETE networks/fusion-job-2': () => {
                throw new DockerApiError(403, 'network has active endpoints')
            },
        })

        await cleanupFusionJobs([tunnel('exited'), other], supervisor)

        expect(paths(calls)).toContain('DELETE containers/other-tunnel')
        expect(consoleError).toHaveBeenCalledTimes(2)
        expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('daemon error'))
    })
})
