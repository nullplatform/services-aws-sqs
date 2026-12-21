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
│   └── requirements/aws/          # IAM role the agent assumes
├── publish/                       # publishes the service as a package (release workflow only)
├── deployment/                    # the queue, its policy and redrive policies
├── permissions/                   # link: IAM user, policy and access key
├── scripts/aws/                   # sqs_lib, context building, tofu execution, outputs
│   └── tests/aws/                 # BATS unit tests
├── utils/                         # assume role helpers
├── entrypoint/                    # action routing
├── workflows/aws/                 # one file per action
└── values.yaml                    # static config, not exposed in the UI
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
  # kms_key_arns: the keys your teams use; the default lets the role use any key.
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

### Links through the role of each scope

By default a link creates an IAM user and delivers its access key to the application. A link can instead grant access to the queue through the IAM role each scope runs with, so no key is created or delivered. The roles are the ones the k8s scope creates with `IAM.STACK` (see [nullplatform/scopes](https://github.com/nullplatform/scopes/tree/main/k8s)).

```hcl
module "sqs_requirements" {
  # ...
  scope_links_enabled         = true
  scope_links_template_bucket = "<existing private S3 bucket>"

  # Only when the scope roles module does not use its defaults. They must be
  # the values of its scope_roles_path and scope_roles_name_prefix.
  # scope_roles_path        = "/nullplatform/custom-scopes/"
  # scope_roles_name_prefix = "nullplatform-scopes"
}
```

The agent turns it on with two environment variables, both outputs of the module:

| Variable | Module output |
| :---- | :---- |
| `SQS_SCOPE_LINK_TEMPLATE_URL` | `scope_links_template_url` |
| `SQS_SCOPE_LINK_STACK_ROLE_ARN` | `scope_links_stack_role_arn` |

When the scope roles do not use the prefix `nullplatform-scopes`, set `SQS_SCOPE_ROLE_PREFIX` in the agent too, to the same value as `scope_roles_name_prefix`. With a different value the roles are not found and every scope is skipped.

The permissions boundary of the scope roles must allow what a link grants, or the application is denied although the link succeeded: `sqs:SendMessage`, `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility`, `sqs:GetQueueAttributes` and `sqs:GetQueueUrl` on the queues, plus `kms:GenerateDataKey` and `kms:Decrypt` on the keys of SSE-KMS queues.

- Creating or updating a link asks CloudFormation for the stack `np-scope-link-<link id>`, which creates the link's policy from a fixed template: the six queue actions of a link, on the link's queue only, plus the use of the queue's key when it has one. The template accepts one queue of the account under the managed prefix, and no wildcards. The stack is created in the region of the template, whatever the region of the queue.
- The policy is attached to the role of every scope of the application that has not been deleted and whose dimensions include the link's. A role is used only when it carries the `scope_id` and `managed-by` tags the scope role template sets. A scope with no such role is skipped with a message and the link still succeeds: scopes of other types, scopes with IAM off and scopes created before `IAM.STACK` have none.
- A scope created after the link gets access when the link is updated.
- A stack is never updated. When the queue's key changed, updating the link detaches the policy, deletes the stack and makes both again, so the application is without access to the queue for a few seconds.
- Deleting a link detaches the policy from every role that has it and deletes the stack. A link that was made with an IAM user has that user removed too.
- A role takes 10 managed policies by default (an AWS quota), so a scope can be reached by 10 links.
- The permissions role can create and delete those stacks only, from that template, and attach or detach policies under `scope_links_policies_path` on the scope roles only. It cannot create or change roles or write policies. Set `link_users_enabled = false` once no link uses an IAM user, so the role can no longer manage users.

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

With [links through the role of each scope](#links-through-the-role-of-each-scope) there is no access key: the link delivers only `ORDERS_QUEUE_AWS_REGION`, and the SDK takes its credentials from the service account of the scope. Do not map `AWS_ACCESS_KEY_ID` or `AWS_SECRET_ACCESS_KEY` in that case.

An SSE-KMS queue also needs the key policy of your key to allow the link user, or the role of the scope (`kms:GenerateDataKey`, `kms:Decrypt`).

A link's KMS permissions are computed when the link is created or updated, not when the queue is. After you switch a queue to SSE-KMS or change its `kms_key_arn`, run a link update on each link of that queue (or recreate it), otherwise its application gets `AccessDenied` from KMS until you do.

## Local testing

Set `aws_profile` in `values.yaml`, run `aws sso login --profile <name>`, and start the agent with `np package run` (below). With no IAM provider configured, the service runs on that profile's credentials.

Unit tests run with [bats-core](https://github.com/bats-core/bats-core):

```bash
bats sqs/scripts/tests/aws/ sqs/utils/tests/
```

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
| tests | PR | BATS unit tests, `do_tofu` version pin, and `tofu validate` of the four stacks (deployment, permissions, requirements, publish) |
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
