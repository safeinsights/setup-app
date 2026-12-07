import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from './api'
import * as docker from './docker'
import { DockerEnclave } from './docker-enclave'
import {
    CONTAINER_TYPES,
    DockerApiContainerResponse,
    DockerApiError,
    DockerApiContainersResponse,
    ManagementAppGetReadyStudiesResponse,
} from './types'

vi.mock('./docker')
vi.mock('./api')

describe('DockerEnclave', () => {
    describe('filterJobsInEnclave', () => {
        const runningContainer = (jobId: string): DockerApiContainersResponse => ({
            Id: jobId,
            Image: 'test',
            Names: [`research-container-${jobId}`],
            ImageID: `sha256:${jobId}`,
            Command: 'test/container',
            Labels: {
                instance: jobId,
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            State: 'running',
            Status: 'running',
        })

        const job1 = {
            jobId: '1234567890',
            title: 'Test Job 1',
            containerLocation: 'test/container-1',
            researcherId: 'testresearcherid',
        }
        const job2 = {
            jobId: '0987654321',
            title: 'Test Job 2',
            containerLocation: 'test/container-2',
            researcherId: 'testresearcherid',
        }

        it('excludes jobs already running in the enclave', () => {
            const bmaReadysResults: ManagementAppGetReadyStudiesResponse = { jobs: [job1, job2] }
            const runningJobsInEnclave = [runningContainer(job1.jobId), runningContainer(job2.jobId)]

            const filteredJobs = new DockerEnclave().filterJobsInEnclave(bmaReadysResults, runningJobsInEnclave)

            expect(filteredJobs).toEqual({ jobs: [] })
        })

        it('returns only jobs not already running', () => {
            const bmaReadysResults: ManagementAppGetReadyStudiesResponse = { jobs: [job1, job2] }
            const runningJobsInEnclave = [runningContainer(job1.jobId)]

            const filteredJobs = new DockerEnclave().filterJobsInEnclave(bmaReadysResults, runningJobsInEnclave)

            expect(filteredJobs).toEqual({ jobs: [job2] })
        })

        it('returns all jobs when none are running', () => {
            const bmaReadysResults: ManagementAppGetReadyStudiesResponse = { jobs: [job1, job2] }

            const filteredJobs = new DockerEnclave().filterJobsInEnclave(bmaReadysResults, [])

            expect(filteredJobs).toEqual({ jobs: [job1, job2] })
        })
    })

    it('cleanup: should remove successfully ran studies', async () => {
        const enclave = new DockerEnclave()

        const jobs: DockerApiContainersResponse[] = [
            {
                Id: '1234567890',
                Image: 'test',
                Names: ['research-container-1234567890'],
                ImageID: 'sha256:1234567890',
                Command: 'test/container-1',
                Labels: {
                    instance: '1234567890',
                    component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                    'managed-by': CONTAINER_TYPES.SETUP_APP,
                },
                State: 'completed',
                Status: 'completed',
            },
            {
                Id: '0987654321',
                Image: 'test',
                Names: ['research-container-0987654321'],
                ImageID: 'sha256:0987654321',
                Command: 'test/container-2',
                Labels: {
                    instance: '0987654321',
                    component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                    'managed-by': CONTAINER_TYPES.SETUP_APP,
                },
                State: 'completed',
                Status: 'completed',
            },
        ]

        const statuses: DockerApiContainerResponse[] = [
            {
                Id: '1234567890',
                Image: 'test',
                State: {
                    Status: 'exited',
                    Running: false,
                    Paused: false,
                    Restarting: false,
                    OOMKilled: false,
                    Dead: true,
                    StartedAt: '',
                    FinishedAt: '',
                    ExitCode: 0,
                    Error: 'error',
                },
            },
            {
                Id: '0987654321',
                Image: 'test',
                State: {
                    Status: 'exited',
                    Running: false,
                    Paused: false,
                    Restarting: false,
                    OOMKilled: false,
                    Dead: true,
                    StartedAt: '',
                    FinishedAt: '',
                    ExitCode: 0,
                    Error: 'error',
                },
            },
        ]
        const dockerApiCall = vi
            .mocked(api.dockerApiCall)
            .mockResolvedValueOnce(statuses[0])
            .mockResolvedValueOnce(statuses[1])
        vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue(jobs)
        const removeContainerSpy = vi.spyOn(enclave, 'removeContainer').mockImplementation(vi.fn())
        vi.mocked(docker.filterContainers).mockReturnValue(jobs)
        await enclave.cleanup()
        expect(dockerApiCall).toHaveBeenCalledTimes(2)
        expect(dockerApiCall).toHaveBeenCalledWith('GET', 'containers/1234567890/json')
        expect(dockerApiCall).toHaveBeenCalledWith('GET', 'containers/0987654321/json')
        expect(removeContainerSpy).toHaveBeenCalledTimes(2)
        expect(removeContainerSpy).toBeCalledWith('1234567890')
        expect(removeContainerSpy).toBeCalledWith('0987654321')
    })

    describe('cleanup: a container that cannot be inspected', () => {
        const exitedContainer = (id: string): DockerApiContainersResponse => ({
            Id: id,
            Image: 'test',
            Names: [`research-container-${id}`],
            ImageID: `sha256:${id}`,
            Command: 'test/container',
            Labels: {
                instance: id,
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            State: 'exited',
            Status: 'exited',
        })
        const containers = [exitedContainer('1234567890'), exitedContainer('0987654321')]

        beforeEach(() => {
            vi.mocked(docker.filterContainers).mockReturnValue(containers)
        })

        it('skips one the errored-job check removed after it was listed and cleans up the rest', async () => {
            const enclave = new DockerEnclave()
            vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue(containers)
            const removeContainerSpy = vi.spyOn(enclave, 'removeContainer').mockImplementation(vi.fn())
            vi.mocked(api.dockerApiCall)
                .mockReset()
                .mockRejectedValueOnce(new DockerApiError(404, 'No such container: 1234567890'))
                .mockResolvedValueOnce({ Id: '0987654321', State: { ExitCode: 0 } } as DockerApiContainerResponse)

            await enclave.cleanup()

            expect(removeContainerSpy).toHaveBeenCalledTimes(1)
            expect(removeContainerSpy).toHaveBeenCalledWith('0987654321')
        })

        it('still fails on any other inspect error', async () => {
            const enclave = new DockerEnclave()
            vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue(containers)
            const removeContainerSpy = vi.spyOn(enclave, 'removeContainer').mockImplementation(vi.fn())
            const error = new DockerApiError(500, 'server error')
            vi.mocked(api.dockerApiCall).mockReset().mockRejectedValueOnce(error)

            await expect(enclave.cleanup()).rejects.toBe(error)
            expect(removeContainerSpy).not.toHaveBeenCalled()
        })
    })

    it('removeContainer: should call dockerApiCall with the correct arguments', async () => {
        const enclave = new DockerEnclave()
        const dockerApiCall = vi.mocked(api.dockerApiCall)
        await enclave.removeContainer('1234567890')
        expect(dockerApiCall).toBeCalledTimes(1)
        expect(dockerApiCall).toHaveBeenCalledWith('DELETE', 'containers/1234567890')
    })

    it('getAllStudiesInEnclave: should return an empty array if there are no containers', async () => {
        const dockerApiCall = vi.mocked(api.dockerApiCall).mockResolvedValue([])
        const enclave = new DockerEnclave()
        const containers = await enclave.getAllStudiesInEnclave()

        expect(containers).toEqual([])
        expect(dockerApiCall).toHaveBeenCalledWith('GET', 'containers/json?all=true')
    })

    it('getAllStudiesInEnclave: Return empty when the api call throws an error', async () => {
        const dockerApiCall = vi.mocked(api.dockerApiCall).mockRejectedValue(new Error('Error'))
        const enclave = new DockerEnclave()
        const containers = await enclave.getAllStudiesInEnclave()
        expect(containers).toEqual([])
        expect(dockerApiCall).toHaveBeenCalledWith('GET', 'containers/json?all=true')
    })

    it('getAllStudiesInEnclave: should return a list of containers if they exist', async () => {
        const jobs: DockerApiContainersResponse[] = [
            {
                Id: '1234567890',
                Image: 'test',
                Names: ['research-container-1234567890'],
                ImageID: 'sha256:1234567890',
                Command: 'test/container-1',
                Labels: {
                    instance: '1234567890',
                    component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                    'managed-by': CONTAINER_TYPES.SETUP_APP,
                },
                State: 'completed',
                Status: 'completed',
            },
            {
                Id: '0987654321',
                Image: 'test',
                Names: ['research-container-0987654321'],
                ImageID: 'sha256:0987654321',
                Command: 'test/container-2',
                Labels: {
                    instance: '0987654321',
                    component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                    'managed-by': CONTAINER_TYPES.SETUP_APP,
                },
                State: 'completed',
                Status: 'completed',
            },
        ]
        const dockerApiCall = vi.mocked(api.dockerApiCall).mockResolvedValue(jobs)

        const enclave = new DockerEnclave()
        const result = await enclave.getAllStudiesInEnclave()

        expect(result).toEqual(jobs)
        expect(dockerApiCall).toHaveBeenCalledWith('GET', 'containers/json?all=true')
    })

    it('getRunningStudies: should return an empty array if there are no containers', async () => {
        const enclave = new DockerEnclave()
        const filterContainers = vi.mocked(docker.filterContainers).mockResolvedValue([])
        const getAllStudiesInEnclave = vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue([])
        const containers = await enclave.getDeployedStudies()

        expect(containers).toEqual([])
        expect(getAllStudiesInEnclave).toHaveBeenCalledOnce()
        expect(filterContainers).toHaveBeenCalledWith(
            [],
            {
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            ['running', 'created', 'restarting', 'removing', 'paused', 'exited', 'dead'],
        )
    })

    it('getRunningStudies: should return a filtered array ', async () => {
        const running = {
            Id: '1234567890',
            Image: 'test',
            Names: ['research-container-1234567890'],
            ImageID: 'sha256:1234567890',
            Command: 'test/container-1',
            Labels: {
                instance: '1234567890',
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            State: 'running',
            Status: 'running',
        }
        const completed = {
            Id: '0987654321',
            Image: 'test',
            Names: ['research-container-0987654321'],
            ImageID: 'sha256:0987654321',
            Command: 'test/container-2',
            Labels: {
                instance: '0987654321',
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            State: 'completed',
            Status: 'completed',
        }
        const jobs: DockerApiContainersResponse[] = [completed, running]

        const enclave = new DockerEnclave()
        const filterContainers = vi.mocked(docker.filterContainers).mockResolvedValue([running])
        const getAllStudiesInEnclave = vi.spyOn(enclave, 'getAllStudiesInEnclave').mockResolvedValue(jobs)
        const containers = await enclave.getDeployedStudies()

        expect(containers).toEqual([running])
        expect(getAllStudiesInEnclave).toHaveBeenCalledOnce()
        expect(filterContainers).toHaveBeenCalledWith(
            jobs,
            {
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            ['running', 'created', 'restarting', 'removing', 'paused', 'exited', 'dead'],
        )
    })

    it('launchStudy: should call docker.pullContainer with the correct image', async () => {
        const enclave = new DockerEnclave()
        vi.mocked(api.dockerApiCall).mockResolvedValue([])
        const job = {
            containerLocation: 'my-image:latest',
            jobId: '123',
            title: 'My Study',
            researcherId: 'testresearcherid',
            toaEndpointWithJobId: 'http://example.com/job/123',
        }
        await enclave.launchStudy(job, job.toaEndpointWithJobId)
        expect(docker.createContainerObject).toHaveBeenCalledWith(
            'my-image:latest',
            '123',
            'My Study',
            'http://example.com/job/123',
            undefined,
        )
        expect(docker.pullContainer).toHaveBeenCalledWith('my-image:latest')
    })

    it('launchStudy: should call api.dockerApiCall with the correct path and data', async () => {
        const enclave = new DockerEnclave()

        const container = {
            Image: 'my-image:latest',
            Labels: {
                app: 'rc-123',
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'part-of': 'My Study',
                instance: '123',
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            Env: [`TRUSTED_OUTPUT_ENDPOINT=http://example.com/job/123`],
        }
        vi.mocked(api.dockerApiCall).mockResolvedValue({ Id: '123' })
        vi.mocked(docker.createContainerObject).mockReturnValue(container)

        const job = {
            containerLocation: 'my-image:latest',
            jobId: '123',
            title: 'My Study',
            researcherId: 'testresearcherid',
            toaEndpointWithJobId: 'http://example.com/job/123',
        }
        await enclave.launchStudy(job, job.toaEndpointWithJobId)
        expect(docker.createContainerObject).toHaveBeenCalledWith(
            'my-image:latest',
            '123',
            'My Study',
            'http://example.com/job/123',
            undefined,
        )
        expect(docker.pullContainer).toHaveBeenCalledWith('my-image:latest')
        expect(api.dockerApiCall).nthCalledWith(1, 'POST', `containers/create?name=rc-123`, container)
    })

    it('launcStudy: should call api.dockerApiCall with the correct path and data when starting the container', async () => {
        const enclave = new DockerEnclave()
        const job = {
            containerLocation: 'my-image:latest',
            jobId: '123',
            title: 'My Study',
            researcherId: 'testresearcherid',
            toaEndpointWithJobId: 'http://example.com/job/123',
        }
        const response = {
            Id: 'abc123',
        }
        vi.mocked(api.dockerApiCall).mockResolvedValueOnce(response)
        await enclave.launchStudy(job, job.toaEndpointWithJobId)
        expect(api.dockerApiCall).toHaveBeenCalledWith('POST', `containers/${response.Id}/start`, undefined, true)
    })

    it('should throw an error if the docker API call fails', async () => {
        const enclave = new DockerEnclave()
        const job = {
            containerLocation: 'my-image:latest',
            jobId: '123',
            title: 'My Study',
            researcherId: 'testresearcherid',
            toaEndpointWithJobId: 'http://example.com/job/123',
        }
        vi.mocked(api.dockerApiCall).mockRejectedValueOnce(
            new DockerApiError(409, 'Conflict. The container name is in use'),
        )
        await expect(enclave.launchStudy(job, job.toaEndpointWithJobId)).rejects.toThrow(
            'Docker API Call Error: Failed to deploy My Study with run id 123. Cause: Conflict. The container name is in use',
        )
    })

    describe('checkForErroredJobs', () => {
        const failedContainer = {
            Id: '1234567890',
            Image: 'test/container-1',
            Names: ['research-container-1234567890'],
            ImageID: 'sha256:1234567890',
            Command: 'test/container-1',
            Labels: {
                instance: '1234567890',
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            State: 'exited',
            Status: 'exited',
        }
        const detailedContainerStatus = {
            Id: '1234567890',
            Image: 'test',
            State: {
                Status: 'exited',
                Running: false,
                Paused: false,
                Restarting: false,
                OOMKilled: false,
                Dead: true,
                StartedAt: '',
                FinishedAt: '',
                ExitCode: 1,
                Error: '',
            },
        }
        const testLogs = [{ timestamp: 42, message: 'boom' }]

        beforeEach(() => {
            vi.mocked(api.dockerApiCall)
                .mockResolvedValueOnce([failedContainer])
                .mockResolvedValueOnce(detailedContainerStatus)
            vi.mocked(docker.filterContainers).mockReturnValue([failedContainer])
            vi.mocked(api.dockerGetContainerLogs).mockResolvedValue(testLogs)
        })

        it('reports the failure once, forwards the logs, then removes the container', async () => {
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })

            await new DockerEnclave().checkForErroredJobs()

            expect(api.toaUpdateJobStatus).toHaveBeenCalledWith('1234567890', {
                status: 'JOB-ERRORED',
                message: 'Container 1234567890 exited with code 1',
            })
            expect(api.toaSendLogs).toHaveBeenCalledWith('1234567890', testLogs)
            expect(api.dockerApiCall).toHaveBeenCalledWith('DELETE', 'containers/1234567890')
        })

        it('removes the container without re-reporting when the BMA already has the failure', async () => {
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-ERRORED' })

            await new DockerEnclave().checkForErroredJobs()

            expect(api.toaUpdateJobStatus).not.toHaveBeenCalled()
            expect(api.toaSendLogs).not.toHaveBeenCalled()
            expect(api.dockerApiCall).toHaveBeenCalledWith('DELETE', 'containers/1234567890')
        })

        it('keeps going when one container cannot be processed', async () => {
            vi.mocked(api.managementAppGetJobStatus).mockRejectedValue(new Error('BMA unavailable'))

            await expect(new DockerEnclave().checkForErroredJobs()).resolves.toBeUndefined()

            expect(api.toaUpdateJobStatus).not.toHaveBeenCalled()
            expect(api.dockerApiCall).not.toHaveBeenCalledWith('DELETE', 'containers/1234567890')
        })

        it('still reports and removes when log retrieval fails', async () => {
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })
            vi.mocked(api.dockerGetContainerLogs).mockRejectedValue(new Error('no such container'))

            await new DockerEnclave().checkForErroredJobs()

            expect(api.toaUpdateJobStatus).toHaveBeenCalledWith('1234567890', {
                status: 'JOB-ERRORED',
                message: 'Container 1234567890 exited with code 1',
            })
            expect(api.toaSendLogs).not.toHaveBeenCalled()
            expect(api.dockerApiCall).toHaveBeenCalledWith('DELETE', 'containers/1234567890')
        })

        it('appends the Docker error when one is set', async () => {
            vi.mocked(api.dockerApiCall)
                .mockReset()
                .mockResolvedValueOnce([failedContainer])
                .mockResolvedValueOnce({
                    ...detailedContainerStatus,
                    State: {
                        ...detailedContainerStatus.State,
                        ExitCode: 127,
                        Error: 'exec: "python": executable file not found in $PATH',
                    },
                })
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })

            await new DockerEnclave().checkForErroredJobs()

            expect(api.toaUpdateJobStatus).toHaveBeenCalledWith('1234567890', {
                status: 'JOB-ERRORED',
                message:
                    'Container 1234567890 exited with code 127: exec: "python": executable file not found in $PATH',
            })
        })

        it('notes when the container was OOM killed', async () => {
            vi.mocked(api.dockerApiCall)
                .mockReset()
                .mockResolvedValueOnce([failedContainer])
                .mockResolvedValueOnce({
                    ...detailedContainerStatus,
                    State: { ...detailedContainerStatus.State, ExitCode: 137, OOMKilled: true, Error: '' },
                })
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })

            await new DockerEnclave().checkForErroredJobs()

            expect(api.toaUpdateJobStatus).toHaveBeenCalledWith('1234567890', {
                status: 'JOB-ERRORED',
                message: 'Container 1234567890 exited with code 137 (OOM killed)',
            })
        })

        it('puts the OOM-killed note before the Docker error', async () => {
            vi.mocked(api.dockerApiCall)
                .mockReset()
                .mockResolvedValueOnce([failedContainer])
                .mockResolvedValueOnce({
                    ...detailedContainerStatus,
                    State: {
                        ...detailedContainerStatus.State,
                        ExitCode: 137,
                        OOMKilled: true,
                        Error: 'some docker error',
                    },
                })
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })

            await new DockerEnclave().checkForErroredJobs()

            expect(api.toaUpdateJobStatus).toHaveBeenCalledWith('1234567890', {
                status: 'JOB-ERRORED',
                message: 'Container 1234567890 exited with code 137 (OOM killed): some docker error',
            })
        })

        it('reports an unknown exit code when Docker does not give one', async () => {
            const { ExitCode, ...stateWithoutExitCode } = detailedContainerStatus.State
            vi.mocked(api.dockerApiCall)
                .mockReset()
                .mockResolvedValueOnce([failedContainer])
                .mockResolvedValueOnce({ ...detailedContainerStatus, State: stateWithoutExitCode })
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })

            await new DockerEnclave().checkForErroredJobs()

            expect(api.toaUpdateJobStatus).toHaveBeenCalledWith('1234567890', {
                status: 'JOB-ERRORED',
                message: 'Container 1234567890 exited with code unknown',
            })
        })

        it('skips quietly a container that cleanup removed after it was listed', async () => {
            const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
            vi.mocked(api.dockerApiCall)
                .mockReset()
                .mockResolvedValueOnce([failedContainer])
                .mockRejectedValueOnce(new DockerApiError(404, 'No such container: 1234567890'))

            await new DockerEnclave().checkForErroredJobs()

            expect(errorLog).not.toHaveBeenCalled()
            expect(api.managementAppGetJobStatus).not.toHaveBeenCalled()
            expect(api.toaUpdateJobStatus).not.toHaveBeenCalled()
            expect(api.dockerApiCall).not.toHaveBeenCalledWith('DELETE', 'containers/1234567890')
            errorLog.mockRestore()
        })

        it("logs Docker's message when inspecting a container fails otherwise", async () => {
            const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
            vi.mocked(api.dockerApiCall)
                .mockReset()
                .mockResolvedValueOnce([failedContainer])
                .mockRejectedValueOnce(new DockerApiError(500, 'server error'))

            await new DockerEnclave().checkForErroredJobs()

            expect(errorLog).toHaveBeenCalledWith('Failed to process container 1234567890. Cause: server error')
            errorLog.mockRestore()
        })

        it("logs the error's message when sending the logs fails", async () => {
            const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
            vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })
            vi.mocked(api.dockerGetContainerLogs).mockRejectedValue(new Error('Log request failed with 404'))

            await new DockerEnclave().checkForErroredJobs()

            expect(errorLog).toHaveBeenCalledWith(
                'Failed to send logs for job 1234567890. Cause: Log request failed with 404',
            )
            errorLog.mockRestore()
        })

        describe('containers Docker refused to start', () => {
            const createdContainer = { ...failedContainer, State: 'created', Status: 'Created' }
            const refusedStart = {
                ...detailedContainerStatus,
                State: {
                    ...detailedContainerStatus.State,
                    Status: 'created',
                    Dead: false,
                    ExitCode: 127,
                    Error: 'exec: /does-not-exist: stat /does-not-exist: no such file or directory',
                },
            }

            it('also looks at created containers', async () => {
                await new DockerEnclave().checkForErroredJobs()

                expect(docker.filterContainers).toHaveBeenCalledWith(expect.anything(), expect.anything(), [
                    'exited',
                    'created',
                ])
            })

            it('reports and removes a created container that holds a start failure', async () => {
                vi.mocked(docker.filterContainers).mockReturnValue([createdContainer])
                vi.mocked(api.dockerApiCall)
                    .mockReset()
                    .mockResolvedValueOnce([createdContainer])
                    .mockResolvedValueOnce(refusedStart)
                vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-PROVISIONING' })

                await new DockerEnclave().checkForErroredJobs()

                expect(api.toaUpdateJobStatus).toHaveBeenCalledWith('1234567890', {
                    status: 'JOB-ERRORED',
                    message:
                        'Container 1234567890 exited with code 127: exec: /does-not-exist: stat /does-not-exist: no such file or directory',
                })
                expect(api.dockerApiCall).toHaveBeenCalledWith('DELETE', 'containers/1234567890')
            })

            it('leaves a freshly created container that has not failed alone', async () => {
                vi.mocked(docker.filterContainers).mockReturnValue([createdContainer])
                vi.mocked(api.dockerApiCall)
                    .mockReset()
                    .mockResolvedValueOnce([createdContainer])
                    .mockResolvedValueOnce({
                        ...refusedStart,
                        State: { ...refusedStart.State, ExitCode: 0, Error: '' },
                    })

                await new DockerEnclave().checkForErroredJobs()

                expect(api.toaUpdateJobStatus).not.toHaveBeenCalled()
                expect(api.dockerApiCall).not.toHaveBeenCalledWith('DELETE', 'containers/1234567890')
            })
        })
    })
})
