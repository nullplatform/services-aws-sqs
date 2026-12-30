# syntax=docker/dockerfile:1
# Worker image: the aws-sqs service and the queue console in one worker. The console's six link
# actions are run by the worker itself (worker/README.md); every other command runs the service's
# bash entrypoint, exactly as worker-bridge does.

# Stage 1: compile the worker to one static binary.
# The bun the worker is tested with (.github/workflows/worker.yml bun-version): move both together.
FROM oven/bun:1.4.2-alpine AS build
WORKDIR /w
COPY worker/package.json worker/bun.lock worker/.npmrc ./
RUN bun install --frozen-lockfile --production
COPY worker/src ./src
ARG TARGETARCH
RUN if [ "$TARGETARCH" = "arm64" ]; then t=bun-linux-arm64-musl; else t=bun-linux-x64-musl; fi; \
    bun build --compile --target="$t" ./src/index.ts --outfile /w/worker

# Stage 2: worker-bridge's runtime, with this worker in the bridge's place. Add the tools your steps need.
FROM public.ecr.aws/nullplatform/scopes/worker-bridge:2.0.10

# The steps call the AWS CLI (state bucket checks, state cleanup) and OpenTofu; jq and the np CLI ship with the bridge.
RUN apk add --no-cache aws-cli

ARG TOFU_VERSION=1.13.11
ARG TARGETARCH
RUN curl -fsSL "https://github.com/opentofu/opentofu/releases/download/v${TOFU_VERSION}/tofu_${TOFU_VERSION}_linux_${TARGETARCH}.tar.gz" \
      | tar -xz -C /usr/local/bin tofu \
    && tofu version

# In the bridge's place: the base's ENTRYPOINT ["worker"] starts it.
COPY --from=build /w/worker /usr/local/bin/worker

# --chown: np chmods the action script in place, so the tree must belong to the runtime uid.
COPY --chown=10001:10001 . /app/pkg
ENV NP_PACKAGE_NAME=sqs \
    NP_SERVICE_PATH=/app/pkg/sqs \
    NP_SCOPE_ENTRYPOINT=/app/pkg/sqs/entrypoint/entrypoint

# Numeric so runAsNonRoot admission can verify it; worker-bridge 2.0.0+ ships this user and a writable HOME.
USER 10001:10001
