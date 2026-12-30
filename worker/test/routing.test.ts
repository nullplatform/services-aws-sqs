import { describe, expect, test } from "bun:test";
import { type Logger, handle, noopTracing, recordingPlatform } from "@nullplatform/plugin";
import { type EntrypointRun, bridgeConfigOf } from "../src/bridge";
import { createWorker } from "../src/plugin";
import { CONSOLE_ACTIONS } from "../src/protocol";
import type { SyncAnswer } from "../src/syncAction";

// Which route answers what, through the SDK's own transport (`handle`, what exec runs).
const ENV = { NP_SCOPE_ENTRYPOINT: "/app/pkg/sqs/entrypoint/entrypoint", NP_SERVICE_PATH: "/app/pkg/sqs", NP_API_KEY: "agent-key", HOME: "/home/app" };

function setup({ sync = async (): Promise<SyncAnswer> => ({ message_id: "m-1", deleted: true }), exitCode = 0 } = {}) {
  const spawned: Array<{ argv: string[]; env: Record<string, string | undefined> }> = [];
  const executed: Array<Record<string, unknown>> = [];
  const spawn = async (argv: string[], env: Record<string, string | undefined>): Promise<EntrypointRun> => {
    spawned.push({ argv, env });
    return { exitCode, stdout: "out\n", stderr: exitCode ? "boom\n" : "" };
  };
  const worker = createWorker({
    package: { name: "sqs", version: "1.2.3" },
    sources: ["service", "telemetry"],
    commandTypes: ["scope", "service", "action"],
    sync: async (payload) => (executed.push(payload), sync()),
    bridge: { ...bridgeConfigOf(ENV), spawn, mirror: { stdout: () => {}, stderr: () => {} } },
  });
  const log: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const answer = async (document: unknown) => {
    const { output, success } = await handle(worker, JSON.stringify(document), { log, fetch: recordingPlatform().fetch, tracing: noopTracing });
    return { success, output: JSON.parse(output) as { data?: { stdout?: string }; error?: string; errorCode?: string } };
  };
  return { worker, answer, spawned, executed };
}

const delivery = (action: string, slug: string, extra: Record<string, unknown> = {}) => ({ notification: { id: "act-1", action, specification: { id: "as-1", slug }, service: { id: "svc-1", specification: { slug: "aws-sqs" } }, link: { id: "lnk-1" }, requested_by: "u-1", ...extra } });

describe("routing", () => {
  test("every execution is the console's, whatever its slug; its answer is stdout, and a failure is an answer", async () => {
    for (const result of [{ message_id: "m-1", deleted: true }, { error: { code: "NO_DLQ" } }]) {
      const env = setup({ sync: async () => result });
      for (const slug of [...CONSOLE_ACTIONS, "create-aws-sqs", "other"]) expect(await env.answer(delivery("service:action:execute", slug))).toEqual({ success: true, output: { success: true, data: { stdout: JSON.stringify(result) } } } as never);
      expect(env.executed).toHaveLength(CONSOLE_ACTIONS.length + 2);
      expect(env.spawned).toEqual([]);
    }
  });

  test("another delivery of a console action is left alone, and never bash's", async () => {
    const env = setup();
    for (const slug of CONSOLE_ACTIONS)
      for (const action of ["service:action:create", "service:action:update"]) {
        const { success, output } = await env.answer(delivery(action, slug));
        expect([success, JSON.parse(output.data!.stdout!)]).toEqual([true, { action_id: "act-1", status: "ignored", code: "ACTION_IS_SYNC" }]);
      }
    expect([env.executed, env.spawned]).toEqual([[], []]);
  });

  test("everything else runs bash as the bridge does, with the document as delivered", async () => {
    for (const document of [
      { notification: { action: "service:action:create", slug: "create-aws-sqs", service: { id: "svc-1" }, specification: { slug: "create-aws-sqs" } } },
      { notification: { action: "link:action:create", link: { id: "lnk-1" }, specification: { slug: "create-aws-sqs-link" } } },
      delivery("service:action:create", "rotate-key"),
      // The console's are of a link: the same slug on a service is not one.
      delivery("service:action:create", "read-dead-letters", { link: undefined }),
      { notification: { action: "telemetry:metric:list", values: [1, null] }, sibling: true },
    ]) {
      const env = setup();
      expect((await env.answer(document)).success).toBe(true);
      expect(env.spawned).toEqual([{ argv: ["bash", ENV.NP_SCOPE_ENTRYPOINT, `--service-path=${ENV.NP_SERVICE_PATH}`], env: { ...ENV, NP_ACTION_CONTEXT: JSON.stringify(document) } }]);
      expect(env.executed).toEqual([]);
    }
    expect((await setup({ exitCode: 3 }).answer({ notification: { action: "service:action:create" } })).output).toEqual({ success: false, error: "boom\n", errorCode: "ENTRYPOINT_FAILED" } as never);
  });

  test("the manifest names the package's channel and the bridge's command types, and registers nothing", () => {
    const { worker } = setup();
    const manifest = worker.manifest();
    expect(manifest).toMatchObject({ name: "sqs", version: "1.2.3", command_types: ["scope", "service", "action"], agent: { selector: { package: "sqs" }, sources: ["service", "telemetry"] } });
    expect(manifest.components).toEqual([]);
    expect(worker.routes.map(({ name }) => name)).toEqual(["sync-action", "console-action", "execute"]);
  });
});
