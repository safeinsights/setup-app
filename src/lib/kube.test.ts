import { getServiceAccountDir } from '@/tests/unit.helpers'
import * as fs from 'fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    createKubernetesJob,
    DEFAULT_SERVICE_ACCOUNT_PATH,
    filterDeployments,
    getKubeAPIServiceAccountToken,
    getNamespace,
    getResearchJobConfig,
    initHTTPSTrustStore,
} from './kube'
import { CONTAINER_TYPES, KubernetesJob } from './types'

vi.mock('https', () => ({
    request: vi.fn(),
}))

describe('Get Service Account items', () => {
    beforeEach(async () => {
        process.env.K8S_SERVICEACCOUNT_PATH = getServiceAccountDir()
    })
    it('should read namespace from file and return trimmed value', () => {
        const filePath = `${process.env.K8S_SERVICEACCOUNT_PATH}/namespace`
        expect(fs.existsSync(filePath)).toBe(true)
        const result = getNamespace()
        expect(result).toBe('mock-namespace')
    })

    it('should throw an error if the namespace file does not exist', () => {
        const filePath = `${DEFAULT_SERVICE_ACCOUNT_PATH}/namespace`
        delete process.env.K8S_SERVICEACCOUNT_PATH
        expect(fs.existsSync(filePath)).toBe(false)
        expect(() => getNamespace()).toThrow(`Namespace file not found!`)
    })

    it('should read token from file and return trimmed value', () => {
        const filePath = `${process.env.K8S_SERVICEACCOUNT_PATH}/token`
        expect(fs.existsSync(filePath)).toBe(true)
        const result = getKubeAPIServiceAccountToken()
        expect(result).toBe('mock-token')
    })

    it('should throw an error if the token file does not exist', () => {
        const filePath = `${DEFAULT_SERVICE_ACCOUNT_PATH}/token`
        delete process.env.K8S_SERVICEACCOUNT_PATH
        expect(fs.existsSync(filePath)).toBe(false)
        expect(() => getKubeAPIServiceAccountToken()).toThrow(`Token file not found!`)
    })

    it('should initialize the https trust store', () => {
        const filePath = `${process.env.K8S_SERVICEACCOUNT_PATH}/ca.crt`
        expect(fs.existsSync(filePath)).toBe(true)
        expect(() => initHTTPSTrustStore).not.toThrow()
    })

    it('should throw an error if the certificate file does not exist', () => {
        const filePath = `${DEFAULT_SERVICE_ACCOUNT_PATH}/ca.crt`
        delete process.env.K8S_SERVICEACCOUNT_PATH
        expect(fs.existsSync(filePath)).toBe(false)
        expect(() => initHTTPSTrustStore()).toThrow(`Certificate file not found!`)
    })

    it('createKubernetesJob: should return a Kubernetes job object with the correct properties', () => {
        const imageLocation = 'my-image'
        const jobId = '1234567890'
        const studyTitle = 'My Study Title'
        const toaEndpointWithJobId = 'https://example.com/toa?job_id=1234567890'

        const job = createKubernetesJob(imageLocation, jobId, studyTitle, toaEndpointWithJobId)

        expect(job).toEqual({
            apiVersion: 'batch/v1',
            kind: 'Job',
            metadata: {
                name: `research-container-${jobId}`,
                namespace: getNamespace(),
                labels: {
                    app: `research-container-${jobId}`,
                    component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                    'part-of': 'my_study_title',
                    instance: jobId,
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
                            app: `research-container-${jobId}`,
                            component: CONTAINER_TYPES.RESEARCH_CONTAINER,
                            'part-of': 'my_study_title',
                            instance: jobId,
                            'managed-by': CONTAINER_TYPES.SETUP_APP,
                            role: 'toa-access',
                        },
                    },
                    spec: {
                        containers: [
                            {
                                name: `research-container-${jobId}`,
                                image: imageLocation,
                                ports: [],
                                env: [
                                    {
                                        name: 'TRUSTED_OUTPUT_ENDPOINT',
                                        value: toaEndpointWithJobId,
                                    },
                                ],
                            },
                        ],
                        restartPolicy: 'Never',
                        imagePullSecrets: [{ name: 'si-docker-config' }],
                    },
                },
            },
        })
    })

    it('createKubernetesJob: GCP path stamps serviceAccountName and injects BigQuery env', () => {
        process.env.RESEARCH_SERVICE_ACCOUNT = 'research-sa'
        process.env.BQ_PROJECT = 'my-project'
        process.env.BQ_DATASET = 'enclave_data_dev'
        process.env.BQ_TABLE = 'events'
        process.env.BQ_BILLING_PROJECT = 'billing-project'

        const job = createKubernetesJob('my-image', '42', 'Study', 'https://toa/42')
        const podSpec = job.spec.template.spec as {
            serviceAccountName?: string
            containers: Array<{ env: Array<{ name: string; value: string }> }>
        }

        expect(podSpec.serviceAccountName).toBe('research-sa')
        const env = podSpec.containers[0].env
        expect(env).toContainEqual({ name: 'TRUSTED_OUTPUT_ENDPOINT', value: 'https://toa/42' })
        expect(env).toContainEqual({ name: 'BQ_PROJECT', value: 'my-project' })
        expect(env).toContainEqual({ name: 'BQ_DATASET', value: 'enclave_data_dev' })
        expect(env).toContainEqual({ name: 'BQ_TABLE', value: 'events' })
        expect(env).toContainEqual({ name: 'BQ_BILLING_PROJECT', value: 'billing-project' })
    })

    it('createKubernetesJob: omits serviceAccountName and BigQuery env on the non-GCP path', () => {
        const job = createKubernetesJob('my-image', '42', 'Study', 'https://toa/42')
        const podSpec = job.spec.template.spec as {
            serviceAccountName?: string
            containers: Array<{ env: Array<{ name: string; value: string }> }>
        }

        expect(podSpec.serviceAccountName).toBeUndefined()
        expect(podSpec.containers[0].env).toEqual([{ name: 'TRUSTED_OUTPUT_ENDPOINT', value: 'https://toa/42' }])
    })

    it('createKubernetesJob: applies configured resources and pod-level timeout', () => {
        process.env.RESEARCH_CONTAINER_RESOURCES = JSON.stringify({
            requests: { cpu: '10', memory: '64Gi' },
            limits: { memory: '64Gi' },
        })
        process.env.RESEARCH_CONTAINER_TIMEOUT_SECONDS = '86400'

        const job = createKubernetesJob('my-image', '42', 'Study', 'https://toa/42')
        const podSpec = job.spec.template.spec as {
            activeDeadlineSeconds?: number
            containers: Array<{ resources?: unknown }>
        }

        expect(podSpec.activeDeadlineSeconds).toBe(86400)
        expect(podSpec.containers[0].resources).toEqual({
            requests: { cpu: '10', memory: '64Gi' },
            limits: { memory: '64Gi' },
        })
        expect(job.spec).not.toHaveProperty('activeDeadlineSeconds')
    })

    it('createKubernetesJob: forwards RESEARCH_CONTAINER_ENV after the built-in env, never overriding it', () => {
        process.env.BQ_PROJECT = 'my-project'
        process.env.RESEARCH_CONTAINER_ENV = 'MSSQL_HOST,BQ_PROJECT,TRUSTED_OUTPUT_ENDPOINT'
        process.env.MSSQL_HOST = 'sql.privatelink.example'
        process.env.TRUSTED_OUTPUT_ENDPOINT = 'https://stale-toa'

        const job = createKubernetesJob('my-image', '42', 'Study', 'https://toa/42')
        const podSpec = job.spec.template.spec as { containers: Array<{ env: Array<{ name: string; value: string }> }> }

        expect(podSpec.containers[0].env).toEqual([
            { name: 'TRUSTED_OUTPUT_ENDPOINT', value: 'https://toa/42' },
            { name: 'BQ_PROJECT', value: 'my-project' },
            { name: 'MSSQL_HOST', value: 'sql.privatelink.example' },
        ])
    })

    it('createKubernetesJob: loads env from RESEARCH_CONTAINER_SECRET through envFrom', () => {
        process.env.RESEARCH_CONTAINER_SECRET = 'research-db'

        const job = createKubernetesJob('my-image', '42', 'Study', 'https://toa/42')
        const container = (job.spec.template.spec as { containers: Array<Record<string, unknown>> }).containers[0]

        expect(container.envFrom).toEqual([{ secretRef: { name: 'research-db' } }])
        expect(container.env).toEqual([{ name: 'TRUSTED_OUTPUT_ENDPOINT', value: 'https://toa/42' }])
    })

    it('createKubernetesJob: has no envFrom without RESEARCH_CONTAINER_SECRET', () => {
        const job = createKubernetesJob('my-image', '42', 'Study', 'https://toa/42')
        const container = (job.spec.template.spec as { containers: Array<Record<string, unknown>> }).containers[0]

        expect(container).not.toHaveProperty('envFrom')
    })

    it.each(['research-db', 'enclave.research-db', 'a'])('getResearchJobConfig: accepts secret name %s', (value) => {
        process.env.RESEARCH_CONTAINER_SECRET = value
        expect(getResearchJobConfig()).toEqual({ envSecret: value })
    })

    it.each(['Research-DB', 'research_db', '-research', 'research-', 'a..b', 'x'.repeat(254)])(
        'getResearchJobConfig: rejects secret name %s',
        (value) => {
            process.env.RESEARCH_CONTAINER_SECRET = value
            expect(() => getResearchJobConfig()).toThrow('RESEARCH_CONTAINER_SECRET must be a Kubernetes object name')
        },
    )

    it('getResearchJobConfig: returns nothing when unset', () => {
        expect(getResearchJobConfig()).toEqual({})
    })

    it('getResearchJobConfig: rejects invalid JSON', () => {
        process.env.RESEARCH_CONTAINER_RESOURCES = '{requests:'
        expect(() => getResearchJobConfig()).toThrow('RESEARCH_CONTAINER_RESOURCES is not valid JSON')
    })

    it.each(['[]', 'null', '"64Gi"'])('getResearchJobConfig: rejects non-object resources %s', (value) => {
        process.env.RESEARCH_CONTAINER_RESOURCES = value
        expect(() => getResearchJobConfig()).toThrow('RESEARCH_CONTAINER_RESOURCES must be a JSON object')
    })

    it.each(['0', '-5', '1.5', '1h', '01'])('getResearchJobConfig: rejects timeout %s', (value) => {
        process.env.RESEARCH_CONTAINER_TIMEOUT_SECONDS = value
        expect(() => getResearchJobConfig()).toThrow('RESEARCH_CONTAINER_TIMEOUT_SECONDS must be a positive integer')
    })

    it('filterDeployments: filters deployments by labels', () => {
        const deployments: KubernetesJob[] = [
            {
                metadata: {
                    name: 'test',
                    namespace: 'test',
                    labels: {
                        studyId: 'ABC123',
                        jobId: 'XYZ789',
                    },
                },
                spec: {
                    selector: {
                        matchLabels: {
                            studyId: 'ABC123',
                            jobId: 'XYZ789',
                        },
                    },
                    template: {
                        spec: {
                            containers: [
                                {
                                    name: 'ABC123',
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
            {
                metadata: {
                    name: 'test',
                    namespace: 'test',
                    labels: {
                        studyId: 'DEF456',
                        jobId: 'IJK123',
                    },
                },
                spec: {
                    selector: {
                        matchLabels: {
                            studyId: 'DEF456',
                            jobId: 'IJK123',
                        },
                    },
                    template: {
                        spec: {
                            containers: [
                                {
                                    name: 'DEF456',
                                },
                            ],
                        },
                    },
                },
                status: {
                    conditions: [
                        {
                            type: 'Completed',
                            status: 'True',
                        },
                    ],
                },
            },
        ]

        const filteredDeployments = filterDeployments(deployments, { studyId: 'ABC123', jobId: 'XYZ789' })

        expect(filteredDeployments).toHaveLength(1)
        expect(filteredDeployments[0].metadata.labels.studyId).toBe('ABC123')
    })

    it('filterDeployments: return empty if deployments is empty', () => {
        const deployments: KubernetesJob[] = []
        const filteredDeployments = filterDeployments(deployments, { studyId: 'ABC123', jobId: 'XYZ789' })

        expect(filteredDeployments).toHaveLength(0)
    })
})
