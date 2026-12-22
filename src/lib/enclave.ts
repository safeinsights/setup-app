import { managementAppGetReadyStudiesRequest, toaUpdateJobStatus } from './api'
import { fusionEnabled, isFusionJob, type FusionJobRef, type TunnelPlan } from './fusion-plan'
import { fusionSupervisor, type TunnelLocation } from './fusion-supervisor'
import { ManagementAppGetReadyStudiesResponse, ManagementAppJob } from './types'

export interface IEnclave<T> {
    runStudies(): Promise<void>

    getAllStudiesInEnclave(): Promise<Array<T>>

    getDeployedStudies(): Promise<Array<T>>

    cleanup(): Promise<void>

    filterJobsInEnclave(
        bmaReadysResults: ManagementAppGetReadyStudiesResponse,
        runningJobsInEnclave: Array<T>,
    ): ManagementAppGetReadyStudiesResponse

    launchStudy(job: ManagementAppJob, toaEndpointWithJobId: string): Promise<void>

    checkForErroredJobs(): Promise<void>

    locateTunnel(job: FusionJobRef, tunnel: TunnelPlan): Promise<TunnelLocation>
}

export class Enclave<T> implements IEnclave<T> {
    async runStudies(): Promise<void> {
        const bmaReadysResults = await managementAppGetReadyStudiesRequest()
        console.log(
            `Found ${bmaReadysResults.jobs.length} jobs in management app. Job ids: ${bmaReadysResults.jobs.map((job) => job.jobId)}`,
        )
        bmaReadysResults.jobs.forEach((job) => {
            console.log(job)
        })

        const jobsInEnclave: Array<T> = await this.getDeployedStudies()
        const filteredResult: ManagementAppGetReadyStudiesResponse = this.filterJobsInEnclave(
            bmaReadysResults,
            jobsInEnclave,
        )

        console.log(
            `Found ${filteredResult.jobs.length} studies that can be job. Job ids: ${filteredResult.jobs.map((job) => job.jobId)}`,
        )

        const failedLaunches = new Set<string>()
        for (const job of filteredResult.jobs) {
            console.log(`Launching study for job ID ${job.jobId}`)

            const toaEndpointWithJobId = `${process.env.TOA_BASE_URL}/api/job/${job.jobId}`
            try {
                await this.launchStudy(job, toaEndpointWithJobId)
                await toaUpdateJobStatus(job.jobId, { status: 'JOB-PROVISIONING' })
                /* v8 ignore start */
            } catch (error: unknown) {
                console.log(`ERROR :::: Error launching study. Cause: ${error}`)
                failedLaunches.add(job.jobId)
                await toaUpdateJobStatus(job.jobId, { status: 'JOB-ERRORED', message: `${error}` })
            }

            /* v8 ignore end */
        }

        // Every poll, for every fusion job listed and not only the ones just launched: this is also
        // how a restarted Setup App picks the legs it was brokering back up.
        if (fusionEnabled()) {
            const fusionJobs = bmaReadysResults.jobs.filter(isFusionJob)
            fusionSupervisor.reconcile(fusionJobs)
            for (const job of fusionJobs) {
                if (failedLaunches.has(job.jobId)) continue
                fusionSupervisor.ensure(job, (fusionJob, tunnel) => this.locateTunnel(fusionJob, tunnel))
            }
        }

        try {
            await this.cleanup()
        } catch (error: unknown) {
            console.error(`ERROR :::: Error cleaning up the enclave. Cause: ${error}`)
        }
    }
    // The following methods are individually tested in the derived classes
    /* v8 ignore start */
    filterJobsInEnclave(
        _bmaReadysResults: ManagementAppGetReadyStudiesResponse,
        _runningJobsInEnclave: T[],
    ): ManagementAppGetReadyStudiesResponse {
        throw new Error('Method not implemented.')
    }
    getAllStudiesInEnclave(): Promise<T[]> {
        throw new Error('Method not implemented.')
    }
    getDeployedStudies(): Promise<T[]> {
        throw new Error('Method not implemented.')
    }
    async launchStudy(_job: ManagementAppJob, _toaEndpointWithJobId: string): Promise<void> {
        throw new Error('Method not implemented.')
    }

    async cleanup(): Promise<void> {
        throw new Error('Method not implemented.')
    }
    async checkForErroredJobs(): Promise<void> {
        throw new Error('Method not implemented.')
    }
    async locateTunnel(_job: FusionJobRef, _tunnel: TunnelPlan): Promise<TunnelLocation> {
        throw new Error('Method not implemented.')
    }
    /* v8 ignore end */
}
