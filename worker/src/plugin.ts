/**
 * The image's worker: one plugin, three routes, tried in order.
 *
 *   0. sync-action: every `service:action:execute` delivery, the execution of a queue console action
 *      (syncAction.ts). Answered on stdout in the same call; never bash, whatever its slug.
 *   1. console-action: any other delivery of a link action with one of the console's six slugs. They run
 *      only through their execute call, so there is nothing to do, and bash must not get them either.
 *   2. execute: everything else (the aws-sqs service's own service and link actions, and any command
 *      this worker does not know) runs the bash entrypoint, as worker-bridge does.
 *
 * Adapted from nullplatform/services-s-3 worker/src/plugin.ts (a4106b3).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { definePlugin, execute, type Plugin, type Route } from "@nullplatform/plugin";
import { type BridgeConfig, type Mirror, type Spawn, runEntrypoint } from "./bridge";
import { isConsoleAction } from "./protocol";
import { type SyncActionHandler, isSyncPayload } from "./syncAction";

export interface WorkerOptions {
  /** NP_PACKAGE_NAME (default `worker`) and NP_PACKAGE_VERSION (default `0.0.0`), as the bridge names itself. */
  package: { name: string; version: string };
  /** NP_AGENT_SOURCES: the notification sources the bridge's manifest declares for the package's channel. */
  sources: string[];
  /** NP_COMMAND_TYPES: the command types the bridge's manifest and Capabilities declare. */
  commandTypes: string[];
  /** The queue console's executions (syncAction.ts). */
  sync: SyncActionHandler;
  bridge: BridgeConfig & { spawn?: Spawn; mirror?: Mirror };
}

/** The document a transport delivered, for the bash route: the SDK hands routes only the payload it unwraps from it. */
const delivered = new AsyncLocalStorage<Record<string, unknown>>();

export function syncActionRoute(handler: SyncActionHandler): Route {
  return {
    name: "sync-action",
    match: (payload) => isSyncPayload(payload),
    // The answer itself, as JSON on stdout: the agent hands it to service-api as the result. A failure is
    // an answer too (`{ error }`), so the handler returns it: throwing would fail the delivery and lose the code.
    handler: async (payload) => ({ stdout: JSON.stringify(await handler(payload)) }),
  };
}

/** Whether a delivery is of a link's custom action with one of the console's slugs. */
export function isConsolePayload(payload: Record<string, unknown>): boolean {
  const { action, link, specification } = payload as { action?: unknown; link?: unknown; specification?: { slug?: unknown } | null };
  return typeof action === "string" && action.startsWith("service:action:") && Boolean(link) && isConsoleAction(specification?.slug);
}

export function consoleActionRoute(): Route {
  return {
    name: "console-action",
    match: (payload) => isConsolePayload(payload),
    handler: async (payload) => ({ stdout: JSON.stringify({ action_id: typeof payload.id === "string" ? payload.id : "", status: "ignored", code: "ACTION_IS_SYNC" }) }),
  };
}

export function bridgeRoute(bridge: WorkerOptions["bridge"]): Route {
  return execute(async (_payload, context) => {
    // NP_ACTION_CONTEXT is the whole document the agent delivered, `{ notification }` wrapper
    // and all, as the bridge passes it, not the payload the SDK unwrapped from it.
    const document = delivered.getStore();
    if (!document) throw new Error("the bash route runs only inside createWorker's plugin");
    return runEntrypoint(JSON.stringify(document), context, bridge, bridge.spawn, bridge.mirror);
  });
}

export function createWorker(options: WorkerOptions): Plugin {
  const agent = { selector: { package: options.package.name }, sources: options.sources };
  const plugin = definePlugin({
    package: options.package,
    agent,
    routes: [syncActionRoute(options.sync), consoleActionRoute(), bridgeRoute(options.bridge)],
    // The bridge's manifest fields, which the SDK's describe has no place for: printed beside it, as the bridge does.
    tooling: { command_types: options.commandTypes, agent },
  });
  // Every transport answers through `answer` with the parsed document: keep it for the bash route.
  return { ...plugin, answer: (document, ports) => delivered.run(document, () => plugin.answer(document, ports)) };
}
