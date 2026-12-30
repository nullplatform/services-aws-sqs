import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type PluginTestClient, startPluginProcess } from "@nullplatform/plugin/testing";

// The worker as the agent runs it: src/index.ts started with the agent's cookie, driven over its
// gRPC protocol, the bash entrypoint a fixture. The results are compared with what worker-bridge
// v2.0.10 answers for the same runs (its execute() result through @nullplatform/plugin 0.0.4's
// gRPC server): data `{ exitCode, stdout, stderr }`, error "", exit_code 0, error_code "", and
// nothing streamed.

const FIXTURE = resolve(import.meta.dir, "fixtures/entrypoint");
let plugin: PluginTestClient;
let dir: string;
let ranLog: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "sqs-worker-grpc-"));
  ranLog = join(dir, "ran");
  plugin = await startPluginProcess(resolve(import.meta.dir, "../src/index.ts"), {
    env: {
      NP_PACKAGE_NAME: "sqs",
      NP_SCOPE_ENTRYPOINT: FIXTURE,
      NP_SERVICE_PATH: "/app/pkg/sqs",
      NP_OVERRIDES_PATH: "/o/a,/o/b",
      FIXTURE_INHERITED: "from-the-worker",
      FIXTURE_LOG: ranLog,
      // No platform and no console role: the console's actions are answered without a request.
      NP_API_KEY: "",
      NP_API_URL: "http://127.0.0.1:9",
    },
  });
});

afterAll(() => {
  plugin?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const ran = () => (existsSync(ranLog) ? readFileSync(ranLog, "utf8").split("\n").filter(Boolean).length : 0);

describe("over the agent's gRPC protocol", () => {
  test("a service action runs bash; the result is worker-bridge's", async () => {
    const document = { notification: { action: "service:action:create", slug: "create-aws-sqs", service: { id: "svc-1", specification: { slug: "sqs" } } } };
    const before = ran();
    const response = await plugin.execute(document);
    expect(ran()).toBe(before + 1);
    expect(response.result).toEqual({
      success: true,
      data: {
        exitCode: 0,
        stdout: `args=--service-path=/app/pkg/sqs --overrides-path=/o/a --overrides-path=/o/b\ncontext=${JSON.stringify(document)}\ninherited=from-the-worker\nimds=unset\n`,
        stderr: "warning on stderr\n",
      },
      error: "",
      errorCode: "",
      exitCode: 0,
    });
    // Started, then the result: nothing streamed, as the bridge streams nothing.
    expect(response.events.map((event) => Object.keys(event).find((key) => event[key as keyof typeof event]))).toEqual(["started", "result"]);
  });

  test("a failing entrypoint: the bridge's error text; the streams reach the agent as output", async () => {
    const response = await plugin.execute({ notification: { action: "link:action:create", fixture: "fail" } });
    expect(response.result).toMatchObject({ success: false, error: "warning on stderr\ntofu apply failed\n", errorCode: "ENTRYPOINT_FAILED", exitCode: 1 });
    const streamed = response.events.flatMap((event) => (event.output ? [event.output] : []));
    expect(streamed.map((output) => output.stdout).join("")).toContain("args=--service-path=/app/pkg/sqs");
    expect(streamed.map((output) => output.stderr).join("")).toContain("tofu apply failed");
  });

  test("another delivery of a console action is left alone, and bash never runs", async () => {
    const before = ran();
    for (const slug of ["queue-overview", "delete-message"]) {
      const response = await plugin.execute({ notification: { id: "act-1", action: "service:action:create", specification: { id: "as-1", slug }, service: { id: "svc-1", specification: { slug: "aws-sqs" } }, link: { id: "lnk-1" }, parameters: {} } });
      expect(response.result).toMatchObject({ success: true, exitCode: 0 });
      expect(JSON.parse((response.result?.data as { stdout: string }).stdout)).toMatchObject({ action_id: "act-1", status: "ignored" });
    }
    expect(ran()).toBe(before);
  });

  test("a failed sync execution is a successful delivery: its error object is on stdout, never the plugin's own failure", async () => {
    const before = ran();
    const response = await plugin.execute({ notification: { id: "act-1", action: "service:action:execute", requested_by: "u-1", specification: { id: "as-1", slug: "queue-overview" }, link: { id: "lnk-1" } } });
    expect(response.result).toMatchObject({ success: true, exitCode: 0, error: "", errorCode: "" });
    expect(response.result?.data).toEqual({ stdout: JSON.stringify({ error: { code: "CONSOLE_NOT_CONFIGURED" } }) });
    // Nothing streamed: the agent takes the answer from `data.stdout` only then.
    expect(response.events.some((event) => event.output)).toBe(false);
    expect(ran()).toBe(before);
  });

  test("the console's own IMDS setting does not reach bash's environment", async () => {
    const response = await plugin.execute({ notification: { action: "service:action:create" } });
    expect((response.result?.data as { stdout: string }).stdout).toContain("imds=unset\n");
  });

  test("a setting that is not valid stops the worker before it takes a command", () => {
    const { exitCode, stderr } = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../src/index.ts"), "--describe"], { env: { PATH: process.env.PATH!, SQS_CONSOLE_DAILY_REQUESTS: "1000000" } });
    expect([exitCode, stderr.toString()]).toEqual([1, "[queue-console] not starting: SQS_CONSOLE_DAILY_REQUESTS must be at most 20000 requests, not 1000000\n"]);
  });
});
