# SafeInsights Setup Application

## This application is responsible for:

- Polling the Management App for studies that are ready.
- Running the Research Container against Secure Enclave data sets.

## Development

Images are built and pushed by the CD pipeline.

### Developer testing

The `/scripts` dir contains two options for triggering the app to poll and run jobs. `poll` will run jobs at a set interval and is what runs on prod. To manually trigger a poll+run cycle, use `manual-run`.

#### Local testing steps

Create a `.env` file from the example and populate with valid values. Note that the AWS values can be easily referenced in a deployed stack per [these environment variables](https://github.com/safeinsights/iac/blob/601155a55785996f736b0ed207945a9535c19371/secure-enclave/stack.ts#L273-L276) in the active task / task definition:

```bash
$ cp .env.example .env
```

Run the script (make sure you have AWS credentials for your target region created):

```bash
$ pnpm install
$ pnpm exec tsx ./src/scripts/manual-run.ts
```

Options:

- `--ignore-aws`: provide if you do not want the setup app to filter out jobs that have previously been created in AWS, i.e. if you want to run the same job twice.

### Authentication with Management App

In `.env`, set the value of `MANAGEMENT_APP_PRIVATE_KEY` using key you set up to authenticate member routes on the [management app](https://github.com/safeinsights/management-app?tab=readme-ov-file#enclave-api-routes).

## Enclave Environments

### Architecture

The different enclave environments extend the generic `Enclave` class and implement the `IEnclave` interface. This design allows for flexibility and ease of extension when implementing new enclave environments.

Currently, the Docker and Kubernetes environments extend `Enclave` as `DockerEnclave` and `KubernetesEnclave`, respectively. Each environment has custom implementations for methods that deploy jobs, list, and filter containers. This approach enables a modular design where each environment can be maintained and updated independently without affecting other environments.

### Docker

The Setup App can be deployed in a Docker environment using the [docker-compose.yml](docker-compose.yml) file. The Docker engine API is used to perform various operations such as:

- Pulling images from private registries
- Listing and filtering containers
- Starting, stopping, and removing containers

#### Requirements

To start the Setup app using Docker, the following environment variables must be set:

- `DEPLOYMENT_ENVIRONMENT`: Set to `DOCKER` to indicate that the deployment is running in a Docker environment.
- `DOCKER_SOCKET`: Points to the path where the `docker.sock` file is mounted. This socket is used to build REST API requests to the Docker Engine. When the process can read and write it, it is used in preference to TCP, and the `DOCKER_API_*` settings below are ignored. Note that a mounted socket is not necessarily usable: the container runs as `node`, so the socket's ownership on the host has to permit that.
- `DOCKER_API_HOST`: Specifies the host where the Docker Engine API is available. Only used when the socket is unavailable.
- `DOCKER_API_PORT`: Indicates the port where the Docker Engine API is exposed. Only used when the socket is unavailable.
- `DOCKER_API_PROTOCOL`: `http` or `https`, defaulting to `https`. Only applies to TCP; socket connections are always plain HTTP, which is what the daemon speaks there.
- `DOCKER_API_ALLOW_INSECURE_HTTP`: Set to `true` to permit plaintext TCP. Without it, an `http` TCP connection is refused rather than sending traffic in the clear. Registry credentials are withheld on plaintext TCP either way.
- `DOCKER_API_VERSION`: Specifies the version of the Docker Engine API to use when building URLs for REST requests.
- `RESEARCH_CONTAINER_ENV`: Comma-separated names of setup-app environment variables to copy into each research container (for example AWS credentials and `HIGHLIGHTS_*` data locations), the Docker counterpart of the `BQ_*` forwarding in Kubernetes mode. Unset names are skipped.
- `DOCKER_REGISTRY_AUTH`: A base64-encoded value used to authenticate against private registries. More details could be found [here](https://docs.docker.com/reference/api/engine/version/v1.48/#section/Authentication). Sent only when pulling an image, since the daemon forwards it to whatever registry the image location resolves to.

#### Reaching the Docker Engine API over TCP (Development)

Mounting the socket at `DOCKER_SOCKET` is the preferred way to reach the daemon, and is what `docker-compose.yml` does. The following is only needed on hosts where the socket cannot be mounted or read.

Note that an unauthenticated Docker Engine API on a TCP port grants root-equivalent access to the host, so it should never be exposed beyond localhost.

**Mac OS:**

You can use `socat` to expose the Docker socket and create a listening port:

```bash
    socat TCP-LISTEN:2375,reuseaddr,fork UNIX-CONNECT:/var/run/docker.sock
```

This command listens for incoming connections on port 2375 and forwards them to the local Docker socket.

For more information, refer to the Stack Overflow question [here](https://stackoverflow.com/questions/39411126/access-docker-daemon-remote-api-on-docker-for-mac).

**Linux Environment:**

To start the Docker daemon with a specific host and port:

1. Find the current configuration file (usually `/etc/docker/daemon.json`).
2. Add or modify the `hosts` property to specify the listening host and port:

```json
{
    "hosts": ["tcp://localhost:2375"]
}
```

3. Restart the Docker daemon.

For more information, refer to the Docker documentation [here](https://docs.docker.com/engine/daemon/remote-access/).

**Important Note:**

When exposing the Docker Engine API on a remote port, only accept connections from localhost to prevent unauthorized access.

To obtain the Registry token for private registries:

```bash
TOKEN=$(aws ecr get-authorization-token --output text --query 'authorizationData[].authorizationToken')
```

This command retrieves an authorization token that can be used to authenticate with private Docker registries.

### Fusion studies

A fusion study runs one job at each organization, and the research containers of those jobs exchange
messages through encrypted tunnels. The Setup App starts one tunnel
([fusion-tunnel-app](https://github.com/safeinsights/fusion-tunnel-app)) per leg of a job, next to
the research container, and stays the tunnel's broker until the leg ends: it publishes the tunnel's
key signed with the organization key, fetches and renews the relay token, delivers the peer's key and
forwards the tunnel's status reports to the Management App.

Fusion is off until `FUSION_TUNNEL_IMAGE` is set. Without it the ready poll is the request it has
always been, and a fusion job the Management App hands out anyway is left out rather than run as an
ordinary job.

| Variable                                                                                           | Meaning                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FUSION_TUNNEL_IMAGE`                                                                              | Image of the tunnel. Setting it turns fusion on: the poll then asks with `?fusion=1`.                                                                                              |
| `FUSION_TUNNEL_START_TIMEOUT_SECONDS`                                                              | How long a tunnel may take to answer after launch before the job is reported as errored. Default 600.                                                                              |
| `FUSION_BROKER_POLL_MS`, `FUSION_BROKER_STATUS_INTERVAL_MS`, `FUSION_BROKER_TOKEN_REFRESH_LEAD_MS` | Broker timing: how often a tunnel is asked for its status (1000), how often an unchanged status is forwarded (60000), how long before expiry the relay token is replaced (120000). |
| `FUSION_TUNNEL_EGRESS_NETWORK`                                                                     | Docker only. Network through which tunnels reach the relay. Default `bridge`.                                                                                                      |
| `SETUP_APP_CONTAINER`                                                                              | Docker only. Name or id of the Setup App's own container, when it is not its hostname.                                                                                             |
| `FUSION_TUNNEL_PULL_SECRET`                                                                        | Kubernetes only. Image pull secret for the tunnel image, when `HARBOR_PULL_SECRET` does not cover it.                                                                              |
| `FUSION_SECRET_PREFIX`                                                                             | ECS only. Name prefix of the Secrets Manager secret of each job. Default `safeinsights/setup-app/fusion/`.                                                                         |

How the pieces are placed:

- **Docker**: each job gets an internal network `fusion-<jobId>` holding its research container
  (`rc-<jobId>`), its tunnels (`fusion-tunnel-<jobId>-<n>`) and the Setup App. Only the tunnels are
  also on the egress network. The Setup App must itself run in a container on the same daemon. Docker
  has no secret store, so the tokens are environment variables of the containers. The tunnel
  image is pulled only when it is in the same registry as the study image, because
  `DOCKER_REGISTRY_AUTH` is that registry's credential; kept anywhere else, it has to be on the
  daemon already.
- **Kubernetes**: the tunnels are sidecars of the job's pod, and the tokens are in a Secret
  `fusion-<jobId>` that the containers read through `secretKeyRef`. The Setup App's service account
  needs `create` and `delete` on Secrets in its namespace, and a network path to the pod on the
  tunnel ports (3003 and up).
- **ECS**: the tunnels are extra containers of the job's task (`FusionTunnel<n>`), and the tokens
  are in one Secrets Manager secret per job. The Setup App's role needs `secretsmanager:CreateSecret`,
  `PutSecretValue`, `TagResource` and `DeleteSecret` on the prefix, the task execution role needs
  `secretsmanager:GetSecretValue` on it, and the Setup App needs a network path to the task on the
  tunnel ports. The base task definition must name its research container `ResearchContainer` if it
  has more than one container: only that container is given the study image.

Each tunnel has a provisioning token of its own, and the research container has a different token
for the same tunnel. Both are derived from the organization key, the job and the leg, so nothing is
stored and a restarted Setup App resumes the legs it was brokering.

A source job has no outputs: the Setup App uploads the log of its research container when that
container ends cleanly. A destination job uploads its own results, as an ordinary job does, and the
Setup App then uploads its log too. It does so only once the Management App shows the results have
arrived, because a destination's log without results is recorded there as a failed run.

### Local enclave stack

The [experiments](https://github.com/safeinsights/experiments) repo's `local-enclave/` runs this app
in DOCKER mode together with the trusted-output-app and a stand-in for the management app, from
sibling checkouts; `RESEARCH_CONTAINER_ENV` is what lets it hand research containers the data
variables.

### Usage

To start the container using [docker-compose.yml](docker-compose.yml), run the following command

```bash
docker-compose -f docker-compose.yml up -d
```

This command starts the container in detached mode, which means it runs in the background.

In order to stop and remove the container, use:

```bash
docker-compose -f docker-compose.yml down
```

Please Remember to set the required environment variables (e.g., `DEPLOYMENT_ENVIRONMENT`, `DOCKER_SOCKET`, etc.) before starting the container.
