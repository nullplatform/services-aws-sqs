# services-aws-sqs

Nullplatform service that provisions **AWS SQS queues** (Standard or FIFO) and connects them to applications.

## What it does

Creates one queue per service instance, always encrypted, and hands each linked application its own IAM user and access key.

| Capability | Notes |
| :---- | :---- |
| Queue type | Standard or FIFO, chosen at creation and fixed afterwards |
| Settings | Visibility timeout, message retention, delivery delay, maximum message size, receive wait time, each editable after creation |
| Encryption | Always on: SSE-SQS by default, or SSE-KMS with the ARN of your key or alias and a data key reuse period |
| Access policy | Only the queue owner, or the accounts, users and roles you list, separately for sending and receiving |
| Dead letters | Optional dead-letter queue with a maximum receives, and an optional redrive allow policy (all / by queue / deny all) |
| Tags | Your tags plus the platform's; the agent role can only touch resources it created |
| Queue console | Optional: look at a queue and work its dead letters from nullplatform, see [The queue console](#the-queue-console) |

## Links

| Link | What it does |
| :---- | :---- |
| `create-aws-sqs-link` | Creates an IAM user with send, receive, delete, change-visibility and attribute access to this queue (plus `kms:GenerateDataKey` and `kms:Decrypt` on the key of an SSE-KMS queue), and exports its access key. |

## Layout

```
sqs/
├── specs/
│   ├── service-spec.json.tpl      # the form the developer sees
│   ├── links/connect.json.tpl
│   ├── links/connect/actions/     # the queue console's six link actions
│   ├── checklist/                 # suggested checklist items for approving its changes
│   └── requirements/aws/          # IAM role the agent assumes, and the queue console's
├── publish/                       # publishes the service as a package (release workflow only)
├── deployment/                    # the queue, its policy and redrive policies
├── permissions/                   # link: IAM user, policy and access key
├── scripts/aws/                   # sqs_lib, context building, tofu execution, outputs
│   └── tests/aws/                 # BATS unit tests
├── utils/                         # assume role helpers
├── entrypoint/                    # action routing
├── workflows/aws/                 # one file per action
└── values.yaml                    # static config, not exposed in the UI
worker/                            # the image's process: runs entrypoint/, and the queue console
```

## Install in your organization

The service is published once as the package `np-aws-sqs` (specification "AWS SQS"), visible to every organization. You do not copy its specs: you install the package and use it read-only.

How installing a package works, how it coexists with a copy you registered, how to upgrade, and when to fork instead are in the [package installation guide](https://docs.nullplatform.com/docs/packages/install); this section has what is specific to this service.

Already registered a copy from the former `sqs/specs/install`? It keeps working: it called tofu-modules' `service_definition` on specs that stay in every release, and the package installs next to it, as the guide explains. If you sourced that directory as a module, pin its `?ref` to a release that still has it.

Installing it touches the same three layers as registering a service yourself, and only the nullplatform layer changes:

| Layer | What | Module |
|---|---|---|
| infrastructure (AWS credentials) | The IAM role the service assumes, and the state bucket every SQS service shares | [`sqs/specs/requirements/aws`](./sqs/specs/requirements/aws) |
| nullplatform (nullplatform API key) | The installation of the package and the agent channel | tofu-modules' `service_package_installation` |
| bindings | The role under selector `sqs` in your IAM provider | your `aws-iam-configuration` provider |

Pick ONE release of this repository (the latest is on its [releases page](https://github.com/nullplatform/services-aws-sqs/releases)) and use its version in both places below: the IAM role is the one the worker of that same release expects.

```hcl
# ── infrastructure layer ─────────────────────────────────────────────
module "sqs_requirements" {
  source            = "git::https://github.com/nullplatform/services-aws-sqs.git//sqs/specs/requirements/aws?ref=vX.Y.Z"
  cluster_name      = "<nullplatform agent cluster>"
  state_bucket_name = "<existing S3 bucket for the tofu state>"
  # kms_key_arns: the keys of your SSE-KMS queues. Without it the service's role may use any key.
}

# The agent role must be allowed to assume it: add it to the assume_role_arns
# of tofu-modules' infrastructure/aws/iam/agent.
#   assume_role_arns = [..., module.sqs_requirements.permissions_role_arn]

# ── nullplatform layer ───────────────────────────────────────────────
# For a service the installation is the whole nullplatform side, channel included.
module "sqs" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/service_package_installation?ref=v9.16.0"

  nrn                  = var.nrn
  package_slug         = "np-aws-sqs"
  package_version      = "X.Y.Z" # the same release, without the v
  agent_tags_selectors = { cluster = "runtime" } # must match the agent's TAGS
}
# Keeping channels in a separate bindings layer instead? Use
# nullplatform/package_installation here and service_definition_agent_association
# there, with package_slug = "np-aws-sqs".

# ── bindings layer ───────────────────────────────────────────────────
# One aws-iam-configuration per NRN and dimensions: add the entry to the list
# your IAM provider already has.
#   { selector = "sqs", arn = module.sqs_requirements.permissions_role_arn }
```

**The state bucket.** Create one S3 bucket that every SQS service shares for its tofu state, enable versioning, and pass its name to the requirements module as `state_bucket_name`. The agent must receive the same name in the environment variable `SQS_S3_STATE_BUCKET`. The service never creates or deletes this bucket: if it is missing, every action fails with a clear error. Each service keeps its state under `services/sqs/<service id>/terraform.tfstate`, and each link under `services/sqs/<service id>/links/<link id>.tfstate`. Deleting a service removes that prefix and nothing else.

**Region.** The region comes from the account configuration (`aws.region`) or the account provider.

The service assumes the role it finds under selector `sqs` in the IAM provider closest to its NRN. To upgrade, move the release in both layers: `ref` of the requirements module and `package_version` of the installation. See tofu-modules' [`service_package_installation`](https://github.com/nullplatform/tofu-modules/tree/main/nullplatform/service_package_installation) for its inputs and outputs.

Prerequisites: an agent whose `TAGS` match the channel's `tags_selectors`, with `public.ecr.aws/nullplatform/*` in `worker.allowedRegistries` and `np-aws-sqs` in its `worker_orchestrated_packages` (the worker then runs with the agent's identity, the one the role trusts), and an AWS cloud provider exposing `account.region` at the NRN or above it.

## How the package is published

Every release publishes a new revision of the package from this repository, in the same run that pushes the worker image ([`.github/workflows/release.yml`](./.github/workflows/release.yml)): the `publish-package` job applies [`sqs/publish`](./sqs/publish), a stack on tofu-modules' `service_package_publish`, which pins this tag's specs and the image by digest. The package version is the release tag, as for the image.

## How it works

Before any AWS call, each workflow assumes the permissions role published in the IAM provider under the selector `sqs`, and every later step runs on the temporary credentials it returns. When the provider publishes no role for that selector, the agent keeps its own credentials, which is what makes local testing work.

`build_context` turns the form into a `terraform.tfvars.json`. Every "value + unit" pair is converted to seconds, and every range is checked there with a message that names the field, because the form schema cannot validate a value against a unit.

The queue is named `np-<name>`, or `np-<name>.fifo` for FIFO, and the name is saved in the service attributes (`queue_name`) the first time. Renaming the service or editing the form never renames or recreates the queue. The `np-` prefix is what scopes the permissions role to queues created by nullplatform. SQS names are unique per account and region, so a second queue with the same name fails with `QueueAlreadyExists`.

Each link user is named `np-<link slug>-<first 5 characters of the link id>-user`. Its access key is generated by Terraform, stored only in the link's state and attributes, and delivered to the application as a secret environment variable.

## Connecting

nullplatform creates these variables as parameters of the linked application when the link is created, and removes them when it is deleted. Each name is the service name in upper case, with hyphens turned into underscores, followed by the attribute. For a service named `orders-queue`:

| Variable | From | |
| :---- | :---- | :---- |
| `ORDERS_QUEUE_QUEUE_URL` | service | Queue URL |
| `ORDERS_QUEUE_QUEUE_ARN` | service | Queue ARN |
| `ORDERS_QUEUE_AWS_REGION` | link | Region of the queue |
| `ORDERS_QUEUE_ACCESS_KEY_ID` | link | Access key of the link's IAM user |
| `ORDERS_QUEUE_SECRET_ACCESS_KEY` | link | secret |

Map them to the standard names your SDK reads (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`) and send to the queue URL.

An SSE-KMS queue also needs the key policy of your key to allow the link user (`kms:GenerateDataKey`, `kms:Decrypt`).

A link's KMS permissions are computed when the link is created or updated, not when the queue is. After you switch a queue to SSE-KMS or change its `kms_key_arn`, run a link update on each link of that queue (or recreate it), otherwise its application gets `AccessDenied` from KMS until you do.

## The queue console

The console shows how a queue is doing and helps with what failed: its counters and settings, a sample of its dead-letter queue, and sending messages back. It is off until you turn it on. Its page is a UI plugin; this repository has what runs behind it.

Each operation is a custom action of the link, declared in [`sqs/specs/links/connect/actions/`](./sqs/specs/links/connect/actions), and answers in the same call that executes it:

| Action | What it does | Parameters | Needs on the link | Result kept on the action |
|---|---|---|---|---|
| `queue-overview` | Counters, settings and the last redrive. Receives no message | none | `service:link:read` | No |
| `read-dead-letters` | A sample of the dead-letter queue, masked | `limit`: 10, 25 or 50 | `service:link:read` | No |
| `redrive-message` | Sends one message back to the queue | `message_id` | `service:link:write` | Yes |
| `delete-message` | Deletes one message | `message_id` | `service:link:write` | Yes |
| `start-redrive` | Sends every message back, at a rate | `max_per_second`: 1 to 50, 10 by default | `service:link:write` | Yes |
| `cancel-redrive` | Stops it. What already moved stays moved | none | `service:link:write` | Yes |

A read's answer is encrypted to the browser tab that asked, and stored nowhere. A write keeps message IDs and counts, never a body. How each one runs, every setting, limit and error code are in [`worker/README.md`](./worker/README.md).

### Turn it on

**1. The role.** The console has an IAM role of its own, one per AWS account. The application gains nothing: the link's user stays as it is, and existing links work without an update. For each action the worker assumes the role with a session policy that names one queue and its dead-letter queue.

```hcl
module "sqs_requirements" {
  # ... as in the installation above
  console_enabled           = true
  console_trusted_role_arns = ["arn:aws:iam::<account id>:role/<the console worker's role>"]
}
```

The role can read, receive, send and delete messages of queues named `np-*`. It cannot create, change, purge or delete a queue. For a dead-letter queue created outside nullplatform, add its ARN to `console_extra_queue_arns`: the console never sends to it.

**2. The worker.** Run a second worker of this same image with an AWS identity of its own, the one in `console_trusted_role_arns`, and these variables:

| Variable | Value |
|---|---|
| `SQS_CONSOLE_ROLE_ARN` | The module's output `console_role_arn`. Without it the worker answers the console's actions with `CONSOLE_NOT_CONFIGURED` |
| `SQS_CONSOLE_SHOW_BODIES` | `1` to show message bodies and attribute values, masked. Off by default |
| `SQS_CONSOLE_ALLOW_WRITES` | `1` to allow the four changes. Off by default |

A worker opens queues of one AWS account, its role's. With several accounts, run one worker for each and route by NRN or dimensions.

**3. The channel.** Add an agent channel of source `service` to that worker, and leave the six actions out of the service's own channel:

| Channel | `service.specification.slug` | `specification.slug` |
|---|---|---|
| The console's | `np-aws-sqs` (`aws-sqs` for a copy you registered) | `$in` the six slugs |
| The service's | the same | `$nin` the six slugs |

**4. The action specifications.** The published package does not include the link actions, so the console needs a copy of the service registered in your organization. Create the six on that copy's link specification, from the files in `sqs/specs/links/connect/actions/`.

The order, now and when you update: the worker first, or together with the specifications, and the page last. An older worker refuses a parameter it does not know, and the page may ask for what an older worker does not have.

### Open a dead-letter queue

The console opens a dead-letter queue only when that queue names this one, because `dlq_arn` is a text anyone who edits the service can write. In the dead-letter queue's service, set **Redrive allow policy** to **By queue** and add this queue's ARN. Until then the console shows the counters of the main queue and says what is missing.

Where several queues share a dead-letter queue, the console shows only the messages that failed in this one, and does not offer to send all of them back.

### SSE-KMS queues

For queues with their own key, the key's policy must also let the console's role use it: `kms:Decrypt` to read, and `kms:GenerateDataKey` to send back. The role gets both on the keys of `kms_key_arns`, through SQS only. Without `kms_key_arns` it has no KMS permission, and the console cannot read or send back messages of those queues: it answers `KMS_ACCESS_DENIED`, as it does when the key's policy is the one that does not allow it. When you set it, name every key: the service's own role is limited to the same list.

### Approvals

The package configures no approval. To have a person confirm a change, create an approval action for `service:action:create` with a checklist. [`sqs/specs/checklist`](./sqs/specs/checklist) suggests one item for `redrive-message`, `delete-message` and `start-redrive`, and [`examples/org-stack`](./sqs/specs/checklist/examples/org-stack) puts them together. Create it **without dimensions**: two links with different dimensions can reach the same queue, and a rule for one would not cover the other.

An approved action does not run by itself. Whoever asked for it runs it from the console, and the worker looks for the message again then. It can run until 7 days after it was asked for; after that it has to be asked for again. An approval of `start-redrive` is for everything the dead-letter queue holds when it runs, at the speed of the request. The request has no count: look at the queue in the console before you approve.

### What it costs

SQS bills by request, and the worker asks for nothing by itself: every request comes from an action someone executed. The limits are in the worker, and a setting can only lower them:

- `start-redrive` does not start when what the dead-letter queue holds, plus what may have been sent back in the last 24 hours, is over 10,000 messages. It always has a rate, 50 messages a second at the most. Your consumers process every message again, and that is what costs.
- That limit is checked at the start. Messages that fail again while a redrive runs return to the dead-letter queue and are moved again, round and round, so a redrive can go over it. It goes on until someone stops it, or for the 36 hours SQS lets one run. Fix the cause before you start one, and cancel it if its count keeps growing.
- Each queue gets at most 20,000 SQS requests a day from a worker. Part of them is kept for changes and for stopping a redrive.

## Local testing

Set `aws_profile` in `values.yaml`, run `aws sso login --profile <name>`, and start the agent with `np package run` (below). With no IAM provider configured, the service runs on that profile's credentials.

Unit tests run with [bats-core](https://github.com/bats-core/bats-core):

```bash
bats sqs/scripts/tests/aws/ sqs/utils/tests/
```

The modules with tests of their own run with `tofu test`, without an AWS account:

```bash
for dir in sqs/specs/requirements/aws sqs/specs/checklist; do
  tofu -chdir="$dir" init -backend=false && tofu -chdir="$dir" test
done
```

The worker's tests, and how to run the console on your machine, are in [`worker/README.md`](./worker/README.md).

## Run locally as a package

`np package run` runs this service on your machine the way production does: a
local controlplane-agent that registers with the platform, spawns the worker
image built from this repo, and hands it every action routed to it. No cluster,
no publish. The two tasks in `mise.toml` are the whole contract with the CLI:

| Command | Runs | Does |
|---|---|---|
| `np package build --image` | `mise run build:image` | Builds `sqs-worker:dev` |
| `np package run` | `mise run run` | Builds the image, then starts the local agent |

Prerequisites: **Docker** with host networking (Linux as is; on Docker Desktop
enable *host networking*), **[mise](https://mise.jdx.dev)** (`mise trust` once
here), an **`NP_API_KEY`** for the agent to register with, and `np` from the
**alpha** channel, which carries `np package run`:

```bash
curl -fsSL https://cli.nullplatform.com/install.sh | VERSION=alpha sh   # ~/.local/bin/np
np package run --help                                                   # must list --no-forward-env
```

```bash
export NP_API_KEY=...
eval "$(aws configure export-credentials --format env)"   # cloud credentials as variables
np package run --log-level DEBUG                          # Ctrl+C to stop
```

The agent is tagged `package:sqs` and `local:<your user>`. It receives an
action only when the service's notification channel selects those tags, so
point a channel at `local:<your user>` to route work to your machine.

> **Tags decide who gets the work.** Never start a local agent with tags a
> production channel selects: it would receive production actions.

`np package run` forwards your shell's environment to the agent container,
minus what describes your machine (`PATH`, `HOME`, `DOCKER_*`, `KUBECONFIG`,
`AWS_PROFILE` and the other file-pointing AWS variables), and the `run` task
passes the same variables to the worker through an `NP_WORKER_RULES` entry.
Every secret in your shell crosses too, and is readable with `docker inspect`;
pass `--no-forward-env` to forward nothing.

| Variable | Default | Purpose |
|---|---|---|
| `NP_API_KEY` | required | The key the agent registers with (`--api-key` also sets it) |
| `NP_LOG_LEVEL` | `INFO` | Agent log level (`--log-level` also sets it) |
| `NP_PACKAGE_SLUG` | `sqs` | The slug in the `package:<slug>` tag, when published under another slug |
| `NP_LOCAL_USER` | `$USER` | The value of the `local:<user>` tag |
| `NP_AGENT_IMAGE` | `controlplane-agent:latest` | The agent image; needs worker rules (0.11.1+) |

The local run never changes what the platform runs. To ship the change, merge
it: the release publishes the image and registers the artifact.

## CI

| Workflow | When | What |
|---|---|---|
| branch-validation | PR | branch named `feat/…`, `fix/…`, `chore/…` |
| conventional-commit | PR | commit messages (release-please reads them) |
| shellcheck | PR | every bash script |
| tests | PR | BATS unit tests, `do_tofu` version pin, `tofu validate` of the five stacks (deployment, permissions, requirements, checklist, publish), and `tofu test` of requirements and checklist |
| worker | PR, and before each release | the worker's typecheck, lint and tests, and the compiled worker against ElasticMQ |
| trivy | PR | IaC misconfiguration and image scan, to the Security tab |
| beta | PR (opened, push, reopened) | publish-test-image-oci: pushes `beta/<image>:test-<branch>-<short sha>` and registers it as a nullplatform artifact |
| release | push to `main` | release-please → build and push `vX.Y.Z` and `latest` to ECR Public → nullplatform artifact → GitHub release |
| auto-merge-release | after release | merges the release PR |
| dependabot | daily / weekly | base image and shared workflow bumps |

## Image tags

| Image | Moved by | Use it to |
|---|---|---|
| `agent-plugins/services/<name>:vX.Y.Z` | its release, once | pin an exact version |
| `agent-plugins/services/<name>:latest` | each release | follow the last released version |
| `beta/agent-plugins/services/<name>:test-<branch>-<short sha>` | each push to a pull request of this repository | deploy a change to a test scope before merging it |

Beta images live in a separate repository that the beta role can write and the production role cannot, so a beta can never overwrite a released image. Pull requests from this repository can assume the beta role (fork and bot pull requests are skipped), and the tag carries the commit SHA, so two pull requests never overwrite each other by accident. Nothing deletes beta tags: they are ephemeral by convention. Each beta is also registered as its own nullplatform oci_image artifact (the `beta/` repository, under `NP_ARTIFACT_NRN`), separate from the release artifact, so it can be deployed to a test scope from the platform.

## Publishing

After adding the **Public ECR** service to the application, set in this repository:

| Name | Kind | Value |
|---|---|---|
| `AWS_ROLE_ARN_ECR_PUSH` | secret | the publisher role ARN the Public ECR service returns |
| `NP_ARTIFACT_NRN` | variable | the NRN of the organization that owns the artifacts |
| `PACKAGE_STATE_AWS_ACCOUNT_ID`, `PACKAGE_TFSTATE_BUCKET`, `PACKAGE_TFSTATE_REGION` | organization secrets | where the publish stack keeps its state; the state role is `github-actions-<repository>-package-state` in that account, by convention |

`ARTIFACT_NP_API_KEY` comes from the organization. The release checks all three before building and fails with a clear error if one is missing. Beta images assume the role in the organization secret `AWS_BETA_ROLE_ARN` (no role is written in the workflow) and push to the image's `beta/` repository in ECR Public, which the dispatcher creates together with the production one. In this template repository neither workflow runs.
