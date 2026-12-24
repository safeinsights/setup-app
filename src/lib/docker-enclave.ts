import {
    dockerApiCall,
    dockerGetContainerLogs,
    managementAppGetJobStatus,
    toaSendLogs,
    toaUpdateJobStatus,
} from './api'
import { createContainerObject, filterContainers, pullContainer } from './docker'
import { Enclave, IEnclave } from './enclave'
import {
    cleanupFusionJobs,
    isForeignFusionContainer,
    isFusionContainer,
    launchFusionStudy,
    locateDockerTunnel,
} from './fusion-docker'
import { isFusionJob, type FusionJobRef, type TunnelPlan } from './fusion-plan'
import type { TunnelLocation } from './fusion-supervisor'
import {
    CONTAINER_TYPES,
    DockerApiContainerResponse,
    DockerApiError,
    DockerApiContainersResponse,
    DockerApiResponse,
    ManagementAppGetReadyStudiesResponse,
    ManagementAppJob,
} from './types'
import { errorMessage } from './utils'

class DockerEnclave extends Enclave<DockerApiContainersResponse> implements IEnclave<DockerApiContainersResponse> {
    filterJobsInEnclave(
        bmaReadysResults: ManagementAppGetReadyStudiesResponse,
        runningJobsInEnclave: DockerApiContainersResponse[],
    ): ManagementAppGetReadyStudiesResponse {
        console.log('Filtering Docker jobs')
        if (!runningJobsInEnclave?.length) return { jobs: bmaReadysResults.jobs }
        const jobs: ManagementAppJob[] = bmaReadysResults.jobs.filter(
            (job) => !runningJobsInEnclave.some((r) => r.Labels?.instance === job.jobId),
        )
        console.log(`Found ${jobs.length} jobs that could be deployed!`)
        return {
            jobs: jobs,
        }
    }

    async cleanup(): Promise<void> {
        console.log('Cleaning up the enclave. Removing successfully ran studies.')
        const allContainers = await this.getAllStudiesInEnclave()
        // A fusion job's containers are taken down together, by its own rules
        await cleanupFusionJobs(allContainers)
        const successfulContainers = filterContainers(
            allContainers,
            {
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            ['exited'],
        ).filter((container) => !isFusionContainer(container))
        for (const container of successfulContainers) {
            const containerExitResult = await this.inspectContainer(container.Id)
            if (!containerExitResult) continue
            /* v8 ignore start */
            if (containerExitResult?.State?.ExitCode === 0) {
                /* v8 ignore stop */
                await this.removeContainer(container.Id)
            } /* v8 ignore start */ else {
                console.log(
                    `Container ${container.Id} did not exit successfully. It will be reported and removed during the errored jobs check.`,
                )
            } /* v8 ignore stop */
        }
    }

    // The studies poll's cleanup and the errored-job poll run on their own timers and each removes
    // containers (successful ones and failed ones), so a container either of them listed can be gone by now.
    private async inspectContainer(id: string): Promise<DockerApiContainerResponse | undefined> {
        try {
            return (await dockerApiCall('GET', `containers/${id}/json`)) as DockerApiContainerResponse
        } catch (error: unknown) {
            if (error instanceof DockerApiError && error.statusCode === 404) {
                console.log(`Container ${id} was already removed, skipping it`)
                return undefined
            }
            throw error
        }
    }

    async removeContainer(id: string): Promise<void> {
        console.log(`Removing Container ${id}`)
        try {
            await dockerApiCall('DELETE', `containers/${id}`)
        } /* v8 ignore start */ catch (error: unknown) {
            console.error(
                `Error deleting container: [${id}]. Please check the logs for more details. Cause: ${errorMessage(error)}`,
            )
        } /* v8 ignore stop */
    }

    async getAllStudiesInEnclave(): Promise<DockerApiContainersResponse[]> {
        try {
            const containers: DockerApiResponse = await dockerApiCall('GET', 'containers/json?all=true')
            return containers as DockerApiContainersResponse[]
        } catch (error: unknown) {
            console.error(
                `Error getting containers. Please check the logs for more details. Cause: ${errorMessage(error)}`,
            )
        }
        return []
    }
    async getDeployedStudies(): Promise<DockerApiContainersResponse[]> {
        console.log('Docker => Retrieving running research containers')
        const containers = filterContainers(
            await this.getAllStudiesInEnclave(),
            {
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            ['running', 'created', 'restarting', 'removing', 'paused', 'exited', 'dead'],
        )
        console.log(`Found ${containers.length} containers deployed!`)
        return containers
    }
    async locateTunnel(job: FusionJobRef, tunnel: TunnelPlan): Promise<TunnelLocation> {
        return locateDockerTunnel(job, tunnel)
    }

    async launchStudy(job: ManagementAppJob, toaEndpointWithJobId: string): Promise<void> {
        if (isFusionJob(job)) return launchFusionStudy(job, toaEndpointWithJobId)
        const researchContainerNetwork = process.env.RESEARCH_CONTAINER_NETWORK
        const container = createContainerObject(
            job.containerLocation,
            job.jobId,
            job.title,
            toaEndpointWithJobId,
            researchContainerNetwork,
        )
        console.log(`Deploying Container ==> ${JSON.stringify(container)}`)
        try {
            const result = await pullContainer(job.containerLocation)
            console.log(`Pull result ${JSON.stringify(result)}`)
            const path = `containers/create?name=rc-${job.jobId}`
            const response: DockerApiResponse = await dockerApiCall('POST', path, container)
            if ('Id' in response) {
                await dockerApiCall('POST', `containers/${response.Id}/start`, undefined, true)
            }
            console.log(`Successfully deployed ${job.title} with run id ${job.jobId}`)
        } catch (error: unknown) {
            const errMsg = `Docker API Call Error: Failed to deploy ${job.title} with run id ${job.jobId}. Cause: ${errorMessage(error)}`
            console.error(errMsg)
            throw new Error(errMsg, { cause: error })
        }
    }

    async checkForErroredJobs(): Promise<void> {
        console.log('Polling for jobs that errored!')

        const exitedContainers = filterContainers(
            await this.getAllStudiesInEnclave(),
            {
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            // Docker leaves a container it refused to start (bad entrypoint, unknown user...) as 'created'
            ['exited', 'created'],
        ).filter((container) => !isForeignFusionContainer(container))
        for (const container of exitedContainers) {
            try {
                const containerExitResult = await this.inspectContainer(container.Id)
                if (!containerExitResult) continue
                const state = containerExitResult.State
                const failed =
                    container.State === 'created' ? !!state.Error || state.ExitCode !== 0 : state.ExitCode !== 0
                if (failed) {
                    const jobId = container.Labels?.instance.toString()

                    // Report once. Without this the same failure is re-sent every cycle, and the logs
                    // below are re-uploaded with it.
                    const bmaStatus = await managementAppGetJobStatus(jobId)
                    if (bmaStatus.status === 'JOB-ERRORED') {
                        console.log(`Job ${jobId} is already ${bmaStatus.status} in the BMA, removing the container`)
                        await this.removeContainer(container.Id)
                        continue
                    }

                    const { ExitCode, OOMKilled, Error: stateError } = containerExitResult.State
                    const errorMsg =
                        `Container ${container.Id} exited with code ${ExitCode ?? 'unknown'}` +
                        (OOMKilled ? ' (OOM killed)' : '') +
                        (stateError ? `: ${stateError}` : '')
                    console.log(errorMsg)
                    await toaUpdateJobStatus(jobId, { status: 'JOB-ERRORED', message: errorMsg })

                    // Must happen before the container is removed, and must not prevent removal
                    try {
                        await toaSendLogs(jobId, await dockerGetContainerLogs(container.Id))
                    } catch (error: unknown) {
                        console.error(`Failed to send logs for job ${jobId}. Cause: ${errorMessage(error)}`)
                    }

                    await this.removeContainer(container.Id)
                }
            } catch (error: unknown) {
                console.error(`Failed to process container ${container.Id}. Cause: ${errorMessage(error)}`)
            }
        }
    }
}

export { DockerEnclave }
