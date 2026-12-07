import { getServiceAccountDir } from '@/tests/unit.helpers'
import { describe, expect, it, vi } from 'vitest'
import * as api from './api'
import * as kube from './kube'
import { createKubernetesJob } from './kube'
import { KubernetesEnclave } from './kube-enclave'
import {
    CONTAINER_TYPES,
    KubernetesApiError,
    KubernetesApiJobsResponse,
    KubernetesJob,
    KubernetesPod,
    ManagementAppGetReadyStudiesResponse,
    ManagementAppJob,
} from './types'

vi.mock('./kube')
vi.mock('./api')

// A job cleanup will act on: managed by us, a research container, and finished successfully
const completedJob = {
    metadata: {
        name: 'job-1',
        namespace: 'ns',
        labels: {
            'managed-by': CONTAINER_TYPES.SETUP_APP,
            component: CONTAINER_TYPES.RESEARCH_CONTAINER,
            instance: '1234567890',
        },
    },
    status: {
        conditions: [{ type: 'Complete', status: 'True' }],
    },
} as unknown as KubernetesJob

describe('KubernetesEnclave', () => {
    it('filterJobsInEnclave should return jobs that are not in the enclave', () => {
        const bmaReadysResults: ManagementAppGetReadyStudiesResponse = {
            jobs: [
                {
                    jobId: '1234567890',
                    title: 'Test Job 1',
                    containerLocation: 'test/container-1',
                    researcherId: 'testresearcherid',
                },
                {
                    jobId: '0987654321',
                    title: 'Test Job 2',
                    containerLocation: 'test/container-2',
                    researcherId: 'testresearcherid',
                },
            ],
        }

        const runningJobsInEnclave: KubernetesJob[] = [
            {
                metadata: {
                    name: 'rc-1234567890',
                    namespace: 'test',
                    labels: {
                        app: 'rc-1234567890',
                        component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                        'managed-by': CONTAINER_TYPES.SETUP_APP,
                        role: 'toa-access',
                        instance: '1234567890',
                    },
                },
                spec: {
                    selector: {
                        matchLabels: {
                            studyId: 'rc-1234567890',
                            jobId: '1234567890',
                        },
                    },
                    template: {
                        spec: {
                            containers: [
                                {
                                    name: 'rc-1234567890',
                                },
                            ],
                        },
                    },
                },
                status: {
                    conditions: [
                        {
                            type: 'Completed',
                            status: 'False',
                        },
                    ],
                },
            },
        ]

        const kubernetesEnclave = new KubernetesEnclave()
        const filteredJobs = kubernetesEnclave.filterJobsInEnclave(bmaReadysResults, runningJobsInEnclave)

        expect(filteredJobs).toEqual({
            jobs: [
                {
                    jobId: '0987654321',
                    title: 'Test Job 2',
                    containerLocation: 'test/container-2',
                    researcherId: 'testresearcherid',
                },
            ],
        })
    })

    it('filterJobsInEnclave should return all jobs if none are in the enclave', () => {
        const bmaReadysResults: ManagementAppGetReadyStudiesResponse = {
            jobs: [
                {
                    jobId: '1234567890',
                    title: 'Test Job 1',
                    containerLocation: 'test/container-1',
                    researcherId: 'testresearcherid',
                },
                {
                    jobId: '0987654321',
                    title: 'Test Job 2',
                    containerLocation: 'test/container-2',
                    researcherId: 'testresearcherid',
                },
            ],
        }

        const runningJobsInEnclave: KubernetesJob[] = []

        const kubernetesEnclave = new KubernetesEnclave()
        const filteredJobs = kubernetesEnclave.filterJobsInEnclave(bmaReadysResults, runningJobsInEnclave)

        expect(filteredJobs).toEqual({
            jobs: [
                {
                    jobId: '1234567890',
                    title: 'Test Job 1',
                    containerLocation: 'test/container-1',
                    researcherId: 'testresearcherid',
                },
                {
                    jobId: '0987654321',
                    title: 'Test Job 2',
                    containerLocation: 'test/container-2',
                    researcherId: 'testresearcherid',
                },
            ],
        })
    })

    it('filterJobsInEnclave should return all jobs if none are in the enclave with mixed cases', () => {
        const bmaReadysResults: ManagementAppGetReadyStudiesResponse = {
            jobs: [
                {
                    jobId: '1234567890',
                    title: 'Test Job 1',
                    containerLocation: 'test/container-1',
                    researcherId: 'testresearcherid',
                },
                {
                    jobId: '0987654321',
                    title: 'Test Job 2',
                    containerLocation: 'test/container-2',
                    researcherId: 'testresearcherid',
                },
            ],
        }

        const runningJobsInEnclave: KubernetesJob[] = []

        const kubernetesEnclave = new KubernetesEnclave()
        const filteredJobs = kubernetesEnclave.filterJobsInEnclave(bmaReadysResults, runningJobsInEnclave)

        expect(filteredJobs).toEqual({
            jobs: [
                {
                    jobId: '1234567890',
                    title: 'Test Job 1',
                    containerLocation: 'test/container-1',
                    researcherId: 'testresearcherid',
                },
                {
                    jobId: '0987654321',
                    title: 'Test Job 2',
                    containerLocation: 'test/container-2',
                    researcherId: 'testresearcherid',
                },
            ],
        })
    })

    it('launchStudy should call k8sApiCall with the correct path and data', async () => {
        const enclave = new KubernetesEnclave()

        const job = {
            containerLocation: 'my-image:latest',
            jobId: '123',
            title: 'My Study',
            researcherId: 'testresearcherid',
            toaEndpointWithJobId: 'http://example.com/job/123',
        }
        const kubeJob = {
            apiVersion: 'batch/v1',
            kind: 'Job',
            metadata: {
                name: 'research-container-123',
                namespace: 'default',
                labels: {
                    app: 'research-container-123',
                    component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                    'part-of': 'my-study',
                    instance: '123',
                    'managed-by': CONTAINER_TYPES.SETUP_APP,
                },
            },
            spec: {
                backoffLimit: 0,
                podFailurePolicy: {
                    rules: [{ action: 'Ignore', onPodConditions: [{ type: 'DisruptionTarget' }] }],
                },
                template: {
                    metadata: {
                        labels: {
                            app: 'research-container-123',
                            component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                            'part-of': 'my-study',
                            instance: '123',
                            'managed-by': CONTAINER_TYPES.SETUP_APP,
                            role: 'toa-access',
                        },
                    },
                    spec: {
                        containers: [
                            {
                                name: 'research-container-123',
                                image: 'my-image:latest',
                                ports: [],
                                env: [
                                    {
                                        name: 'TRUSTED_OUTPUT_ENDPOINT',
                                        value: 'http://example.com/job/123',
                                    },
                                ],
                            },
                        ],
                        restartPolicy: 'Never',
                        imagePullSecrets: [{ name: 'secret' }],
                    },
                },
            },
        }
        vi.mocked(api.k8sApiCall).mockResolvedValue({ status: 'Success', items: [] })
        vi.mocked(kube.createKubernetesJob).mockReturnValue(kubeJob)

        await enclave.launchStudy(job, job.toaEndpointWithJobId)

        expect(kube.createKubernetesJob).toHaveBeenCalledWith(
            'my-image:latest',
            '123',
            'My Study',
            'http://example.com/job/123',
        )
        expect(api.k8sApiCall).toHaveBeenCalledWith('batch', 'jobs', 'POST', kubeJob)
    })

    it('launchStudy should throw an error if the k8s API call fails', async () => {
        const enclave = new KubernetesEnclave()

        const job = {
            containerLocation: 'my-image:latest',
            jobId: '123',
            title: 'My Study',
            researcherId: 'testresearcherid',
            toaEndpointWithJobId: 'http://example.com/job/123',
        }
        vi.mocked(api.k8sApiCall).mockRejectedValueOnce(new Error('K8s API Call Error'))

        await expect(enclave.launchStudy(job, job.toaEndpointWithJobId)).rejects.toThrow('K8s API Call Error')
    })
    it('getDeployedStudies should return an empty array if there are no jobs', async () => {
        const realKube = await vi.importActual<typeof kube>('./kube')
        vi.mocked(kube.filterDeployments).mockImplementation(realKube.filterDeployments)

        const enclave = new KubernetesEnclave()
        const getAllStudiesInEnclave = vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue([])

        const result = await enclave.getDeployedStudies()

        expect(result).toEqual([])
        expect(getAllStudiesInEnclave).toHaveBeenCalledOnce()
    })

    it('getDeployedStudies should return a filtered array of jobs', async () => {
        process.env.K8S_SERVICEACCOUNT_PATH = getServiceAccountDir()
        const realKube = await vi.importActual<typeof kube>('./kube')
        vi.mocked(kube.filterDeployments).mockImplementation(realKube.filterDeployments)

        const researchJob = realKube.createKubernetesJob(
            'test/container-1',
            '1234567890',
            'Test Job 1',
            'https://toa:67890/api/job/1234567890',
        ) as unknown as KubernetesJob

        const unrelatedJob = {
            metadata: {
                name: 'other-1',
                namespace: 'mock-namespace',
                labels: {
                    app: 'other-1',
                    component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                },
            },
        } as unknown as KubernetesJob

        const enclave = new KubernetesEnclave()
        const getAllStudiesInEnclave = vi
            .spyOn(enclave, 'getAllStudiesInEnclave')
            .mockResolvedValue([researchJob, unrelatedJob])

        const result = await enclave.getDeployedStudies()

        expect(getAllStudiesInEnclave).toHaveBeenCalledOnce()
        expect(result).toEqual([researchJob])
    })
    it('getAllStudiesInEnclave: should return an empty array if there are no jobs', async () => {
        const k8sApiCall = vi.mocked(api.k8sApiCall).mockResolvedValue({ items: [] })
        const enclave = new KubernetesEnclave()
        const jobs = await enclave.getAllStudiesInEnclave()

        expect(jobs).toEqual([])
        expect(k8sApiCall).toHaveBeenCalledWith('batch', 'jobs', 'GET')
    })
    it('getAllStudiesInEnclave: should propagate an error rather than reporting no jobs', async () => {
        const k8sApiCall = vi.mocked(api.k8sApiCall).mockRejectedValue(new KubernetesApiError(500, { kind: 'Status' }))
        const enclave = new KubernetesEnclave()

        await expect(enclave.getAllStudiesInEnclave()).rejects.toThrow(KubernetesApiError)
        expect(k8sApiCall).toHaveBeenCalledWith('batch', 'jobs', 'GET')
    })
    it('getAllStudiesInEnclave: should return a list of jobs if they exist', async () => {
        const jobs: KubernetesApiJobsResponse = {
            items: [
                {
                    metadata: {
                        name: 'rc-1234567890',
                        namespace: 'test',
                        labels: {
                            app: 'rc-1234567890',
                            component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                            'managed-by': CONTAINER_TYPES.SETUP_APP,
                            role: 'toa-access',
                        },
                    },
                    spec: {
                        selector: {
                            matchLabels: {
                                studyId: 'rc-1234567890',
                                jobId: '1234567890',
                            },
                        },
                        template: {
                            spec: {
                                containers: [
                                    {
                                        name: 'rc-1234567890',
                                    },
                                ],
                            },
                        },
                    },
                    status: {
                        conditions: [
                            {
                                type: 'Completed',
                                status: 'False',
                            },
                        ],
                    },
                },
            ],
        }
        const k8sApiCall = vi.mocked(api.k8sApiCall).mockResolvedValue(jobs)
        const enclave = new KubernetesEnclave()
        const result = await enclave.getAllStudiesInEnclave()

        expect(k8sApiCall).toHaveBeenCalledWith('batch', 'jobs', 'GET')
        expect(result).toEqual(jobs.items)
    })
    it('launchStudy: should successfully deploy the study container', async () => {
        // Mock successful response
        const mockResponse = { status: 'Success', items: [] }
        const k8sApiCall = vi.mocked(api.k8sApiCall).mockResolvedValue(mockResponse)
        const enclave = new KubernetesEnclave()
        const job: ManagementAppJob = {
            jobId: '1234567890',
            title: 'Test Job 1',
            containerLocation: 'test/container-1',
            researcherId: 'testresearcherid',
        }
        const kubeJob = createKubernetesJob(job.containerLocation, job.jobId, job.title, '')
        await enclave.launchStudy(job, '')

        expect(k8sApiCall).toHaveBeenCalledWith('batch', 'jobs', 'POST', kubeJob)
    })

    it('cleanup: should delete completed jobs and their containers', async () => {
        const enclave = new KubernetesEnclave()
        const job: KubernetesJob = {
            metadata: {
                name: 'job-1',
                namespace: 'ns',
                labels: {
                    'managed-by': CONTAINER_TYPES.SETUP_APP,
                    component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                    instance: '1234567890',
                },
            },
            spec: {
                selector: {
                    matchLabels: {
                        'managed-by': CONTAINER_TYPES.SETUP_APP,
                        component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                        instance: '1234567890',
                    },
                },
                template: {
                    spec: {
                        containers: [{ name: 'research-container-1234567890' }],
                    },
                },
            },
            status: {
                conditions: [
                    {
                        type: 'Complete',
                        status: 'True',
                    },
                ],
            },
        }
        // Mock getAllStudiesInEnclave to return a list of jobs
        vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue([job])

        // Mock k8sApiCall to return a list of pods
        vi.mocked(api.k8sApiCall).mockResolvedValueOnce({
            items: [job],
        })

        // Mock k8sApiCall to delete pods and jobs
        vi.mocked(api.k8sApiCall).mockResolvedValue({ status: 'Success', items: [job] })

        await enclave.cleanup()
        expect(api.k8sApiCall).toBeCalledTimes(2)
    })

    it('cleanup: treats a 404 on delete as already done', async () => {
        const enclave = new KubernetesEnclave()
        vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue([completedJob])

        vi.mocked(api.k8sApiCall)
            .mockResolvedValueOnce({ items: [] }) // pods lookup
            .mockRejectedValue(new KubernetesApiError(404, { kind: 'Status', status: 'Failure' }))

        await expect(enclave.cleanup()).resolves.toBeUndefined()
    })

    it('cleanup: propagates a delete failure that is not a 404', async () => {
        const enclave = new KubernetesEnclave()
        vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue([completedJob])

        vi.mocked(api.k8sApiCall)
            .mockResolvedValueOnce({ items: [] }) // pods lookup
            .mockRejectedValue(new KubernetesApiError(403, { kind: 'Status', status: 'Failure' }))

        await expect(enclave.cleanup()).rejects.toThrow(KubernetesApiError)
    })

    it('cleanup: should not delete jobs that are not completed', async () => {
        const enclave = new KubernetesEnclave()
        const job: KubernetesJob = {
            metadata: {
                name: 'job-1',
                namespace: 'ns',
                labels: {
                    'managed-by': CONTAINER_TYPES.SETUP_APP,
                    component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                    instance: '1234567890',
                },
            },
            spec: {
                selector: {
                    matchLabels: {
                        'managed-by': CONTAINER_TYPES.SETUP_APP,
                        component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                        instance: '1234567890',
                    },
                },
                template: {
                    spec: {
                        containers: [{ name: 'research-container-1234567890' }],
                    },
                },
            },
            status: {
                conditions: [
                    {
                        type: 'Complete',
                        status: 'False',
                    },
                ],
            },
        }

        // Mock getAllStudiesInEnclave to return a list of jobs
        vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue([job])

        // Mock k8sApiCall to return a list of pods
        vi.mocked(api.k8sApiCall).mockResolvedValueOnce({
            items: [],
        })

        await enclave.cleanup()

        expect(api.k8sApiCall).not.toHaveBeenCalledWith(undefined, `pods/pod-1`, 'DELETE')
        expect(api.k8sApiCall).not.toHaveBeenCalledWith('batch', `jobs/job-1`, 'DELETE')
    })

    it('cleanup should not delete jobs that are not completed', async () => {
        const enclave = new KubernetesEnclave()
        const job: KubernetesJob = {
            metadata: {
                name: 'job-1',
                namespace: 'ns',
                labels: {
                    'managed-by': CONTAINER_TYPES.SETUP_APP,
                    component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                    instance: '1234567890',
                },
            },
            spec: {
                selector: {
                    matchLabels: {
                        'managed-by': CONTAINER_TYPES.SETUP_APP,
                        component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                        instance: '1234567890',
                    },
                },
                template: {
                    spec: {
                        containers: [{ name: 'research-container-1234567890' }],
                    },
                },
            },
            status: {
                conditions: [
                    {
                        type: 'Complete',
                        status: 'False',
                    },
                ],
            },
        }

        // Mock getAllStudiesInEnclave to return a list of jobs
        vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue([job])

        // Mock k8sApiCall to return a list of pods
        vi.mocked(api.k8sApiCall).mockResolvedValueOnce({
            items: [],
        })

        await enclave.cleanup()

        expect(api.k8sApiCall).not.toHaveBeenCalledWith(undefined, `pods/pod-1`, 'DELETE')
        expect(api.k8sApiCall).not.toHaveBeenCalledWith('batch', `jobs/job-1`, 'DELETE')
    })

    describe('checkForErroredJobs', () => {
        const researchLabels = {
            'managed-by': CONTAINER_TYPES.SETUP_APP,
            component: CONTAINER_TYPES.RESEARCH_CONTAINER,
            instance: '1234567890',
        }
        const job = {
            metadata: { name: 'job-1', namespace: 'ns', labels: researchLabels },
        } as unknown as KubernetesJob
        const podWithExitCode = (exitCode?: number, reason?: string) =>
            ({
                metadata: {
                    name: 'pod-1',
                    namespace: 'ns',
                    labels: { ...researchLabels, 'job-name': 'job-1' },
                },
                status: {
                    containerStatuses: [{ ready: false, started: false, state: { terminated: { exitCode, reason } } }],
                },
            }) as unknown as KubernetesPod
        const testLogs = [{ timestamp: 42, message: 'boom' }]

        const setUp = (enclave: KubernetesEnclave, exitCode?: number, reason?: string) => {
            vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue([job])
            vi.mocked(api.k8sApiCall).mockResolvedValue({ items: [podWithExitCode(exitCode, reason)] })
            vi.mocked(api.k8sGetPodLogs).mockResolvedValue(testLogs)
        }

        it('reports the failure once, forwards the pod logs, then deletes the pod and its job', async () => {
            const enclave = new KubernetesEnclave()
            setUp(enclave, 1)
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })

            await enclave.checkForErroredJobs()

            expect(api.toaUpdateJobStatus).toHaveBeenCalledWith('1234567890', {
                status: 'JOB-ERRORED',
                message: 'Container pod-1 exited with code 1',
            })
            expect(api.k8sGetPodLogs).toHaveBeenCalledWith('pod-1', 'research-container-1234567890')
            expect(api.toaSendLogs).toHaveBeenCalledWith('1234567890', testLogs)
            expect(api.k8sApiCall).toHaveBeenCalledWith(undefined, 'pods/pod-1', 'DELETE')
            expect(api.k8sApiCall).toHaveBeenCalledWith('batch', 'jobs/job-1', 'DELETE')
        })

        it.each([
            {
                name: 'leaves out the generic Error reason',
                exitCode: 1,
                reason: 'Error',
                expected: 'exited with code 1',
            },
            {
                name: 'shows OOMKilled the same way as Docker mode',
                exitCode: 137,
                reason: 'OOMKilled',
                expected: 'exited with code 137 (OOM killed)',
            },
            {
                name: 'shows any other reason as-is',
                exitCode: 128,
                reason: 'ContainerCannotRun',
                expected: 'exited with code 128 (ContainerCannotRun)',
            },
            {
                name: 'falls back to unknown when the exit code is missing',
                exitCode: undefined,
                reason: undefined,
                expected: 'exited with code unknown',
            },
        ])('$name', async ({ exitCode, reason, expected }) => {
            const enclave = new KubernetesEnclave()
            setUp(enclave, exitCode, reason)
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })
            const log = vi.spyOn(console, 'log').mockImplementation(() => {})

            await enclave.checkForErroredJobs()

            const message = `Container pod-1 ${expected}`
            expect(api.toaUpdateJobStatus).toHaveBeenCalledWith('1234567890', { status: 'JOB-ERRORED', message })
            expect(log).toHaveBeenCalledWith(message)
        })

        it('does not report a container that exited cleanly', async () => {
            const enclave = new KubernetesEnclave()
            setUp(enclave, 0)

            await enclave.checkForErroredJobs()

            expect(api.toaUpdateJobStatus).not.toHaveBeenCalled()
            expect(api.toaSendLogs).not.toHaveBeenCalled()
        })

        const podWithStates = (...states: object[]) =>
            ({
                metadata: {
                    name: 'pod-1',
                    namespace: 'ns',
                    labels: { ...researchLabels, 'job-name': 'job-1' },
                },
                status: states.length
                    ? { containerStatuses: states.map((state) => ({ ready: false, started: false, state })) }
                    : {},
            }) as unknown as KubernetesPod
        const setUpPod = (enclave: KubernetesEnclave, pod: KubernetesPod) => {
            vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue([job])
            vi.mocked(api.k8sApiCall).mockResolvedValue({ items: [pod] })
            vi.mocked(api.k8sGetPodLogs).mockResolvedValue(testLogs)
        }
        const pullFailure = { waiting: { reason: 'ImagePullBackOff', message: 'pull secret for registry.example' } }

        it('reports a pod that cannot pull its image, without the waiting message, then deletes it', async () => {
            const enclave = new KubernetesEnclave()
            setUpPod(enclave, podWithStates(pullFailure))
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-PROVISIONING' })

            await enclave.checkForErroredJobs()

            expect(api.toaUpdateJobStatus).toHaveBeenCalledWith('1234567890', {
                status: 'JOB-ERRORED',
                message: 'Container pod-1 exited with code unknown (ImagePullBackOff)',
            })
            expect(api.k8sApiCall).toHaveBeenCalledWith(undefined, 'pods/pod-1', 'DELETE')
            expect(api.k8sApiCall).toHaveBeenCalledWith('batch', 'jobs/job-1', 'DELETE')
        })

        it.each([
            { name: 'still creating', states: [{ waiting: { reason: 'ContainerCreating' } }] },
            {
                name: 'on a first pull failure the kubelet will retry',
                states: [{ waiting: { reason: 'ErrImagePull' } }],
            },
            { name: 'running', states: [{ running: { startedAt: '2026-12-02T00:00:00Z' } }] },
            { name: 'not yet reporting container statuses', states: [] },
        ])('leaves a pod alone while it is $name', async ({ states }) => {
            const enclave = new KubernetesEnclave()
            setUpPod(enclave, podWithStates(...states))

            await enclave.checkForErroredJobs()

            expect(api.managementAppGetJobStatus).not.toHaveBeenCalled()
            expect(api.toaUpdateJobStatus).not.toHaveBeenCalled()
            expect(api.k8sApiCall).not.toHaveBeenCalledWith(undefined, 'pods/pod-1', 'DELETE')
        })

        it('finds a failed container after a healthy one in the same pod', async () => {
            const enclave = new KubernetesEnclave()
            setUpPod(enclave, podWithStates({ running: {} }, { waiting: { reason: 'InvalidImageName' } }))
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-PROVISIONING' })

            await enclave.checkForErroredJobs()

            expect(api.toaUpdateJobStatus).toHaveBeenCalledWith('1234567890', {
                status: 'JOB-ERRORED',
                message: 'Container pod-1 exited with code unknown (InvalidImageName)',
            })
        })

        it('deletes a pod that cannot start without re-reporting when the BMA already has the failure', async () => {
            const enclave = new KubernetesEnclave()
            setUpPod(enclave, podWithStates(pullFailure))
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-ERRORED' })

            await enclave.checkForErroredJobs()

            expect(api.toaUpdateJobStatus).not.toHaveBeenCalled()
            expect(api.k8sApiCall).toHaveBeenCalledWith('batch', 'jobs/job-1', 'DELETE')
        })

        it('deletes without re-reporting when the BMA already has the failure', async () => {
            const enclave = new KubernetesEnclave()
            setUp(enclave, 1)
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-ERRORED' })

            await enclave.checkForErroredJobs()

            expect(api.toaUpdateJobStatus).not.toHaveBeenCalled()
            expect(api.toaSendLogs).not.toHaveBeenCalled()
            expect(api.k8sApiCall).toHaveBeenCalledWith('batch', 'jobs/job-1', 'DELETE')
        })

        it('deletes only the pod when it carries no job-name label', async () => {
            const enclave = new KubernetesEnclave()
            const orphanPod = {
                metadata: { name: 'pod-1', namespace: 'ns', labels: researchLabels },
                status: {
                    containerStatuses: [{ ready: false, started: false, state: { terminated: { exitCode: 1 } } }],
                },
            } as unknown as KubernetesPod
            vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue([job])
            vi.mocked(api.k8sApiCall).mockResolvedValue({ items: [orphanPod] })
            vi.mocked(api.k8sGetPodLogs).mockResolvedValue(testLogs)
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })

            await enclave.checkForErroredJobs()

            expect(api.k8sApiCall).toHaveBeenCalledWith(undefined, 'pods/pod-1', 'DELETE')
            expect(api.k8sApiCall).not.toHaveBeenCalledWith('batch', 'jobs/undefined', 'DELETE')
        })

        it('keeps going when one pod cannot be processed', async () => {
            const enclave = new KubernetesEnclave()
            setUp(enclave, 1)
            vi.mocked(api.managementAppGetJobStatus).mockRejectedValue(new Error('BMA unavailable'))

            await expect(enclave.checkForErroredJobs()).resolves.toBeUndefined()

            expect(api.toaUpdateJobStatus).not.toHaveBeenCalled()
            expect(api.k8sApiCall).not.toHaveBeenCalledWith(undefined, 'pods/pod-1', 'DELETE')
        })

        it('still reports and deletes when log retrieval fails', async () => {
            const enclave = new KubernetesEnclave()
            setUp(enclave, 1)
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })
            vi.mocked(api.k8sGetPodLogs).mockRejectedValue(new Error('pod gone'))

            await enclave.checkForErroredJobs()

            expect(api.toaUpdateJobStatus).toHaveBeenCalledOnce()
            expect(api.toaSendLogs).not.toHaveBeenCalled()
            expect(api.k8sApiCall).toHaveBeenCalledWith('batch', 'jobs/job-1', 'DELETE')
        })
    })

    it('checkForErroredJobs should handle an error when fetching jobs', async () => {
        const enclave = new KubernetesEnclave()

        vi.spyOn(enclave, 'getAllStudiesInEnclave').mockRejectedValue(new Error('Failed to fetch jobs'))

        await expect(enclave.checkForErroredJobs()).rejects.toThrow(
            `An error occurred while cleaning up environment: Error: Failed to fetch jobs`,
        )
    })

    it('checkForErroredJobs should handle an error when fetching pods', async () => {
        const enclave = new KubernetesEnclave()

        vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue([])
        vi.mocked(api.k8sApiCall).mockRejectedValueOnce(new Error('Failed to fetch pods'))

        await expect(enclave.checkForErroredJobs()).rejects.toThrow(
            'An error occurred while cleaning up environment: Error: Failed to fetch pods',
        )
    })
})
