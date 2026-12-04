import { describe, expect, it, vi } from 'vitest'
import * as api from './api'
import { createContainerObject, filterContainers, pullContainer } from './docker'
import { CONTAINER_TYPES, DockerApiContainersResponse } from './types'
vi.mock('./api')

describe('docker', () => {
    it('pullContainer: should call dockerApiCall with the correct arguments', async () => {
        const imageLocation = 'my-image'
        const mockApiCall = vi.fn().mockResolvedValue([])
        vi.spyOn(api, 'dockerApiCall').mockImplementation(mockApiCall)
        await pullContainer(imageLocation)
        expect(mockApiCall).toHaveBeenCalledWith('POST', `images/create?fromImage=${imageLocation}`, undefined, true)
    })

    it('pullContainer: should return the response from dockerApiCall', async () => {
        vi.spyOn(api, 'dockerApiCall').mockResolvedValue([])

        const actualResponse = await pullContainer('my-image')

        expect(actualResponse).toEqual([])
    })

    it('pullContainer: should throw an error if dockerApiCall throws', async () => {
        vi.spyOn(api, 'dockerApiCall').mockRejectedValueOnce(new Error('connect ECONNREFUSED /var/run/docker.sock'))

        await expect(pullContainer('my-image')).rejects.toThrow(
            'Docker API Call Error: Failed to pull container my-image. Cause: connect ECONNREFUSED /var/run/docker.sock',
        )
    })

    it('createContainerObject: should return a container object with the correct properties', () => {
        const imageLocation = 'my-image'
        const jobId = '1234567890'
        const studyTitle = 'My Study Title'
        const toaEndpointWithJobId = 'https://example.com/toa?job_id=1234567890'

        const container = createContainerObject(imageLocation, jobId, studyTitle, toaEndpointWithJobId)

        expect(container).toEqual({
            Image: imageLocation,
            Labels: {
                app: `research-container-${jobId}`,
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'part-of': 'my_study_title',
                instance: jobId,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            Env: [`TRUSTED_OUTPUT_ENDPOINT=${toaEndpointWithJobId}`],
        })
    })

    it('createContainerObject: should include HostConfig with NetworkMode when network is provided', () => {
        const imageLocation = 'my-image'
        const jobId = '1234567890'
        const studyTitle = 'My Study Title'
        const toaEndpointWithJobId = 'https://example.com/toa?job_id=1234567890'
        const network = 'my-custom-network'

        const container = createContainerObject(imageLocation, jobId, studyTitle, toaEndpointWithJobId, network)

        expect(container).toEqual({
            Image: imageLocation,
            Labels: {
                app: `research-container-${jobId}`,
                component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                'part-of': 'my_study_title',
                instance: jobId,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
            Env: [`TRUSTED_OUTPUT_ENDPOINT=${toaEndpointWithJobId}`],
            HostConfig: {
                NetworkMode: network,
            },
        })
    })
    it('createContainerObject: forwards env vars named in RESEARCH_CONTAINER_ENV, skipping unset and blank names', () => {
        process.env.RESEARCH_CONTAINER_ENV = ' AWS_ACCESS_KEY_ID,, NOT_SET_ANYWHERE , HIGHLIGHTS_S3_BUCKET_PREFIX'
        process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLE'
        process.env.HIGHLIGHTS_S3_BUCKET_PREFIX = '/tutor/v2/'
        delete process.env.NOT_SET_ANYWHERE

        const container = createContainerObject('my-image', '1234567890', 'My Study Title', 'https://toa/api/job/1')

        expect(container.Env).toEqual([
            'TRUSTED_OUTPUT_ENDPOINT=https://toa/api/job/1',
            'AWS_ACCESS_KEY_ID=AKIAEXAMPLE',
            'HIGHLIGHTS_S3_BUCKET_PREFIX=/tutor/v2/',
        ])
    })
    it('filterContainers: filters containers by state and labels', () => {
        const containers: DockerApiContainersResponse[] = [
            {
                Id: '1234567890',
                Image: 'test',
                ImageID: 'test',
                Names: ['test1'],
                Command: '',
                State: 'running',
                Status: 'running',
                Labels: {
                    studyId: 'ABC123',
                    jobId: 'XYZ789',
                },
            },
            {
                Id: '0987654321',
                Image: 'test',
                ImageID: 'test',
                Names: ['test2'],
                Command: '',
                State: 'exited',
                Status: 'errored',
                Labels: {
                    studyId: 'DEF456',
                    jobId: 'IJK123',
                },
            },
        ]
        const filteredContainers = filterContainers(containers, { studyId: 'ABC123', jobId: 'XYZ789' }, ['running'])

        expect(filteredContainers).toHaveLength(1)
        expect(filteredContainers[0].Id).toBe('1234567890')
    })
    it('filterContainers: return empty if containers is empty', () => {
        const containers: DockerApiContainersResponse[] = []
        const filteredContainers = filterContainers(containers, { studyId: 'ABC123', jobId: 'XYZ789' }, ['running'])
        expect(filteredContainers).toHaveLength(0)
    })
})
