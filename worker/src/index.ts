/**
 * The services/sqs image's worker. The controlplane agent spawns the image and hands it every
 * command over gRPC; the queue console's six link actions are run here (syncAction.ts) and everything
 * else runs the aws-sqs bash entrypoint as worker-bridge does (plugin.ts). Nothing is exposed inbound.
 */
import { main } from "@nullplatform/plugin";
import { type Mirror, bridgeConfigOf } from "./bridge";
import { createPlatform } from "./platform";
import { createWorker } from "./plugin";
import { createAssumeRole } from "./role";
import { type ConsoleSettings, consoleSettingsOf } from "./settings";
import { createOpenSqs } from "./sqs";
import { createSyncActionHandler } from "./syncAction";

// bash runs with the environment the worker started with, as worker-bridge's does: taken before the setting below.
const startEnv = { ...process.env };
const env = process.env;
// STS's source credentials come from IRSA, container credentials or the environment. The instance
// metadata leg of the default chain is disabled unless asked for: in a container without a route
// to 169.254.169.254 the connect attempt hangs long past the caller's timeout.
if (env.SQS_CONSOLE_ALLOW_IMDS !== "1" && !env.AWS_EC2_METADATA_DISABLED) env.AWS_EC2_METADATA_DISABLED = "true";

const list = (value: string | undefined, fallback: string) =>
  (value ?? fallback)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

// Serving the agent's gRPC protocol, the bash streams are mirrored as the bridge does; answering an
// exec'd document (a local run), stdout is the answer, so both go to stderr.
const serving = env.NP_AGENT_PLUGIN?.trim() === "np-agent-v1" || Boolean(env.NP_GRPC_LISTEN?.trim());
const stderrOnly: Mirror = { stdout: (text) => void process.stderr.write(text), stderr: (text) => void process.stderr.write(text) };

// A setting that is not valid stops the worker here, before it takes a command.
let settings: ConsoleSettings;
try {
  settings = consoleSettingsOf(env);
} catch (error) {
  console.error(`[queue-console] not starting: ${(error as Error).message}`);
  process.exit(1);
}

const worker = createWorker({
  package: { name: env.NP_PACKAGE_NAME ?? "worker", version: env.NP_PACKAGE_VERSION ?? "0.0.0" },
  sources: list(env.NP_AGENT_SOURCES, "service,telemetry"),
  commandTypes: list(env.NP_COMMAND_TYPES, "scope,service,action"),
  sync: createSyncActionHandler({
    platform: createPlatform({ apiUrl: env.NP_API_URL, apiKey: env.NP_API_KEY }),
    settings,
    assumeRole: createAssumeRole({ endpoint: settings.testEndpoints.sts }),
    openSqs: createOpenSqs({ endpoint: settings.testEndpoints.sqs }),
  }),
  bridge: { ...bridgeConfigOf(startEnv), ...(serving ? {} : { mirror: stderrOnly }) },
});

await main(worker);
