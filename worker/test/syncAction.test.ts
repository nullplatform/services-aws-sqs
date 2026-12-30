import { describe, expect, test } from "bun:test";
import { PlatformError } from "../src/platform";
import { CONSOLE_ACTIONS, READ_ACTIONS } from "../src/protocol";
import { createReplyKey, openSealed } from "../src/seal";
import { ANSWER_MARGIN_MS, EXECUTE_ACTION, WORK_MS, executionTimeoutOf, isSyncPayload } from "../src/syncAction";
import { APP_NRN, BODY, CLIENT, LINK_SPEC, type SetupOptions, refusal, setup, specOf, specifications, task } from "./support";

const WRITES = CONSOLE_ACTIONS.filter((slug) => !READ_ACTIONS.has(slug));
type Start = Parameters<ReturnType<typeof setup>["run"]>[2];
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** An execution refused before AWS and before the claim: the action stays as it was. */
async function untouched(slug: string, code: string, options: SetupOptions = {}, start: Start = {}, parameters?: Record<string, unknown>) {
  const env = setup(options);
  const { id, payload } = env.start(slug, parameters, start);
  const stored = structuredClone(env.actions.get(id));
  const answer = await env.sync(payload);
  expect([slug, answer.error?.code]).toEqual([slug, code]);
  expect([slug, code, env.actions.get(id), env.updates, env.calls, env.assumed]).toEqual([slug, code, stored, [], [], []] as never);
  return { env, answer, id };
}

describe("a delivery is checked against service-api, never believed", () => {
  test("the action must be pending, of this link, and of who asks", async () => {
    for (const slug of CONSOLE_ACTIONS) {
      for (const status of ["in_progress", "pending_create", "success", "failed", "cancelled", undefined]) await untouched(slug, "ACTION_NOT_PENDING", {}, { action: { status } });
      await untouched(slug, "NOT_A_CONSOLE_ACTION", {}, { action: { link_id: "lnk-2" } });
      await untouched(slug, "NOT_ACTION_CREATOR", {}, { action: { created_by: "u-2" } });
      await untouched(slug, "NOT_ACTION_CREATOR", {}, { delivery: { requested_by: "u-2" } });
      await untouched(slug, "LINK_ACCESS_DENIED", {}, { action: { created_by: null } });
    }
  });

  test("it must be for the action's live reservation", async () => {
    for (const slug of ["read-dead-letters", "redrive-message"]) {
      await untouched(slug, "EXECUTION_EXPIRED", {}, { delivery: { execution_expires_at: "2020-01-01T00:00:00.000Z" } });
      await untouched(slug, "EXECUTION_EXPIRED", {}, { delivery: { execution_expires_at: undefined } });
      await untouched(slug, "EXECUTION_EXPIRED", {}, { action: { results: {} } });
    }
  });

  test("the specification is the link's own, sync, and stores what this worker expects", async () => {
    const annotated = (annotations: Record<string, unknown>) => ({ specifications: () => specifications().map((specification) => ({ ...specification, annotations: { ...specification.annotations, ...annotations } })) });
    for (const slug of CONSOLE_ACTIONS) {
      await untouched(slug, "ACTION_NOT_SYNC", annotated({ execution: "async" }));
      // A read whose answer would be stored, and a write whose answer would not.
      await untouched(slug, "ACTION_NOT_SYNC", annotated({ persist_result: READ_ACTIONS.has(slug) }));
      await untouched(slug, "ACTION_NOT_SYNC", annotated({ persist_result: undefined }));
      await untouched(slug, "NOT_A_CONSOLE_ACTION", {}, { action: { specification_id: "as-elsewhere" } });
    }
    // The stored specification decides, not the slug in the delivery.
    const env = setup();
    const { payload } = env.start("queue-overview");
    expect((await env.sync({ ...payload, specification: { id: "as-delete-message", slug: "delete-message" } })).error).toBeUndefined();
    expect(env.ops("remove")).toEqual([]);
  });

  test("one cached before it became sync is read again", async () => {
    const env = setup({ specifications: (fresh) => (fresh ? specifications() : specifications().map((specification) => ({ ...specification, annotations: {} }))) });
    expect((await env.run("queue-overview")).answer.error).toBeUndefined();
    expect(env.seen).toContain(`specifications ${LINK_SPEC} fresh`);
  });

  test("ids that are not ids are refused without a call", async () => {
    const env = setup();
    const { payload } = env.start("queue-overview");
    for (const broken of [{ id: "../x" }, { id: undefined }, { link: { id: 7 } }, { link: undefined }, { requested_by: "" }, { requested_by: 7 }]) expect(await env.sync({ ...payload, ...broken })).toEqual({ error: { code: "BAD_REQUEST" } });
    expect(env.seen).toEqual([]);
  });

  test("a worker without the console's role answers without a call", async () => {
    for (const slug of CONSOLE_ACTIONS) {
      const { env, answer } = await untouched(slug, "CONSOLE_NOT_CONFIGURED", { env: { SQS_CONSOLE_ROLE_ARN: "" } });
      expect([answer, env.seen]).toEqual([{ error: { code: "CONSOLE_NOT_CONFIGURED" } }, []]);
    }
  });
});

describe("who may", () => {
  test("a read needs service:link:read and a write service:link:write, on the link, of the action's creator", async () => {
    for (const slug of CONSOLE_ACTIONS) {
      const env = setup();
      env.add();
      if (slug === "cancel-redrive") env.state.tasks = [task()];
      expect([slug, (await env.run(slug)).answer.error]).toEqual([slug, undefined]);
      expect(env.asked[0]).toBe(`u-1 service:link:${READ_ACTIONS.has(slug) ? "read" : "write"} ${APP_NRN}`);
    }
  });

  test("without it the action ends, before AWS", async () => {
    for (const slug of CONSOLE_ACTIONS) {
      const env = setup({ grants: () => false });
      const { answer, action, error } = await env.run(slug);
      expect([slug, answer.error?.code, action.status, env.assumed]).toEqual([slug, "LINK_ACCESS_DENIED", "failed", []]);
      expect(error?.message).toContain("service:link:");
    }
    const env = setup({ link: { entity_nrn: undefined } });
    expect((await env.run("queue-overview")).answer.error?.code).toBe("LINK_ACCESS_DENIED");
  });

  test("a check that cannot be made refuses, and the action can be executed again", async () => {
    for (const slug of CONSOLE_ACTIONS) await untouched(slug, "PERMISSION_CHECK_FAILED", { grants: () => Promise.reject(new PlatformError("HTTP 503")) });
  });
});

describe("parameters", () => {
  test("anything but what the action takes ends it, before AWS", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["queue-overview", { queue: "x" }],
      ["read-dead-letters", {}],
      ["read-dead-letters", { limit: 51 }],
      ["read-dead-letters", { limit: "10" }],
      ["redrive-message", {}],
      ["redrive-message", { message_id: "a b" }],
      ["redrive-message", { message_id: "m-1", queue_url: "https://x" }],
      ["delete-message", { message_id: "x".repeat(101) }],
      ["start-redrive", { max_per_second: 0 }],
      ["start-redrive", { max_per_second: "10" }],
      ["start-redrive", { max_per_second: 1.5 }],
      ["start-redrive", { destination: "arn:aws:sqs:us-east-1:123456789012:other" }],
      ["cancel-redrive", { task: "x" }],
    ];
    for (const [slug, parameters] of cases) {
      const env = setup();
      const { answer, action } = await env.run(slug, parameters);
      expect([slug, parameters, answer.error?.code, action.status, env.assumed]).toEqual([slug, parameters, "BAD_REQUEST", "failed", []]);
    }
  });
});

describe("the reply key", () => {
  test("a read's answer, and its error's words, open only with the key of its execute call", async () => {
    for (const options of [{}, { grants: () => false }]) {
      const { answer, id } = await setup(options).run("queue-overview");
      expect(openSealed(answer.sealed!, CLIENT.privateKey, id)).toBeDefined();
      expect(() => openSealed(answer.sealed!, createReplyKey(Buffer.alloc(32, 0x22)).privateKey, id)).toThrow();
      expect(() => openSealed(answer.sealed!, CLIENT.privateKey, "act-other")).toThrow();
    }
  });

  test("none that can be used: refused, and the action is not spent", async () => {
    for (const reply_key of [undefined, "", "short", 7, "A".repeat(43)]) {
      const env = setup();
      const at = new Date(env.now() + 20_000).toISOString();
      const { answer, action } = await env.run("read-dead-letters", undefined, { action: { results: { execution_input: { reply_key }, execution_expires_at: at } }, delivery: { execution_expires_at: at, reply_key: CLIENT.replyKey } });
      expect([reply_key, answer, action.status, env.assumed]).toEqual([reply_key, { error: { code: "BAD_REQUEST" } }, "pending", []]);
    }
  });
});

describe("the claim and the close", () => {
  test("claimed after the checks and before the work; closed before the answer", async () => {
    const env = setup();
    env.add();
    const order: string[] = [];
    const noted = setup({
      platform: (fake) => ({ claimSyncAction: (...args) => (order.push("claim"), fake.claimSyncAction(...args)), updateLinkAction: (...args) => (order.push("close"), fake.updateLinkAction(...args)) }),
      handler: { openSqs: (...args) => new Proxy(env.queues.openSqs(...args), { get: (target, op: string) => op !== "then" && ((...input: never[]) => (order.push(op), (target as never as Record<string, (...a: never[]) => unknown>)[op]!(...input))) }) },
    });
    await noted.run("redrive-message");
    expect(order.filter((op) => ["receive", "claim", "send", "remove", "close"].includes(op))).toEqual(["receive", "claim", "send", "remove", "close"]);
    expect(noted.updates).toEqual([{ status: "in_progress" }, { status: "success", results: expect.any(Object) }]);
  });

  test("not claimed with less time left than the work needs", async () => {
    for (const slug of CONSOLE_ACTIONS) {
      const spare = (specOf(slug).annotations.timeout_ms as number) - ANSWER_MARGIN_MS - WORK_MS[slug];
      expect([slug, spare > 0]).toEqual([slug, true]);
      for (const [ms, runs] of [[spare - 1, true], [spare, false]] as const) {
        const env: ReturnType<typeof setup> = setup({ grants: () => ((env.clock.now += slug === "queue-overview" ? ms / 2 : ms), true) });
        env.add();
        if (slug === "cancel-redrive") env.state.tasks = [task()];
        const { answer, action } = await env.run(slug);
        expect([slug, ms, answer.error?.code, action.status]).toEqual([slug, ms, runs ? undefined : "EXECUTION_EXPIRED", runs ? "success" : "pending"]);
        expect(env.hidden()).toEqual([]);
      }
    }
  });

  test("a claim another run won runs nothing", async () => {
    for (const slug of WRITES) {
      const env = setup({ platform: () => ({ claimSyncAction: () => Promise.reject(new PlatformError("HTTP 409", 409)) }) });
      env.add();
      if (slug === "cancel-redrive") env.state.tasks = [task()];
      const { answer } = await env.run(slug);
      expect([slug, answer.error?.code, env.updates]).toEqual([slug, "CLAIM_LOST", []]);
      expect([env.ops("send"), env.ops("remove"), env.ops("startMove"), env.ops("cancelMove"), env.hidden()]).toEqual([[], [], [], [], []]);
    }
  });

  test("a claim without a clear answer: the action is read again to know whether it was taken", async () => {
    for (const stored of [true, false]) {
      let tries = 0;
      const env = setup({
        platform: (fake) => ({
          claimSyncAction: async (...args) => {
            tries += 1;
            if (tries > 1) return fake.claimSyncAction(...args);
            if (stored) await fake.claimSyncAction(...args);
            throw new PlatformError("HTTP 504", 504);
          },
        }),
      });
      env.add();
      const { answer, action } = await env.run("redrive-message");
      expect([stored, answer.error, action.status, tries, env.ops("send").length]).toEqual([stored, undefined, "success", stored ? 1 : 2, 1]);
    }
  });

  test("the close is tried again while there is time; the answer goes out either way", async () => {
    for (const [failures, status] of [[2, "success"], [Infinity, "in_progress"]] as const) {
      let calls = 0;
      const env = setup({ platform: (fake) => ({ updateLinkAction: async (...args) => ((calls += 1) <= failures ? Promise.reject(new PlatformError("HTTP 503")) : fake.updateLinkAction(...args)) }) });
      const { answer, action } = await env.run("queue-overview");
      expect([answer.error, action.status, calls >= Math.min(failures, 3)]).toEqual([undefined, status, true]);
      expect(env.logs.some((line) => line.includes("could not be closed"))).toBe(failures === Infinity);
    }
    let refusals = 0;
    await setup({ platform: () => ({ updateLinkAction: async () => ((refusals += 1), Promise.reject(new PlatformError("HTTP 400", 400))) }) }).run("queue-overview");
    expect(refusals).toBe(1);
  });

  test("a call to service-api that never answers does not hold the run", async () => {
    const env = setup({ platform: () => ({ getLink: () => new Promise(() => {}) }), handler: { callTimeoutMs: 30 } });
    expect((await env.run("queue-overview")).answer.error?.code).toBe("PLATFORM");
  });
});

describe("how many at once", () => {
  test("the same run delivered twice runs once", async () => {
    const env = setup();
    env.add();
    const { payload } = env.start("redrive-message");
    const answers = await Promise.all([env.sync(payload), env.sync(payload)]);
    expect(answers.map(({ error }) => error?.code)).toEqual([undefined, "CLAIM_LOST"]);
    expect(env.ops("send")).toHaveLength(1);
    expect((await env.sync(payload)).error?.code).toBe("ACTION_NOT_PENDING");
  });

  test("past the installation's limit: WORKER_BUSY, without a call", async () => {
    let free = () => {};
    const gate = new Promise<void>((resolve) => (free = resolve));
    const env = setup({ env: { SQS_CONSOLE_MAX_CONCURRENT_REQUESTS: "4" }, platform: (fake) => ({ getLink: async (id) => (await gate, fake.getLink(id)) }) });
    const running = [env.sync(env.start("queue-overview").payload), env.sync(env.start("queue-overview").payload)];
    await later(5);
    const seen = env.seen.length;
    expect((await env.run("queue-overview")).answer).toEqual({ error: { code: "WORKER_BUSY" } });
    expect(env.seen).toHaveLength(seen);
    free();
    expect((await Promise.all(running)).map(({ error }) => error)).toEqual([undefined, undefined]);
    expect((await env.run("queue-overview")).answer.error).toBeUndefined();
  });

  /** `count` executions of `slug` that wait for the link until `free` is called. */
  function held(env: ReturnType<typeof setup>, slug: string, count: number, delivery: Record<string, unknown> = {}) {
    return Array.from({ length: count }, () => env.sync(env.start(slug, undefined, { delivery }).payload));
  }
  function gated(options: Parameters<typeof setup>[0] = {}) {
    let free = () => {};
    const gate = new Promise<void>((resolve) => (free = resolve));
    /** How many of the first calls wait. */
    const waits = { left: 0 };
    const env = setup({ ...options, platform: (fake) => ({ getLink: async (id) => ((waits.left -= 1) >= 0 && (await gate), fake.getLink(id)) }) });
    return { env, waits, free: () => free() };
  }

  test("reads leave one place for a change and one for stopping", async () => {
    const { env, waits, free } = gated();
    env.add();
    waits.left = 6;
    const reads = held(env, "queue-overview", 6);
    await later(5);
    expect((await env.run("queue-overview")).answer.error?.code).toBe("WORKER_BUSY");
    waits.left = 1;
    const change = held(env, "delete-message", 1);
    await later(5);
    for (const slug of ["delete-message", "start-redrive", "queue-overview"]) expect([slug, (await env.run(slug)).answer.error?.code]).toEqual([slug, "WORKER_BUSY"]);
    env.state.tasks = [task()];
    expect((await env.run("cancel-redrive")).answer).toEqual({ approximate_moved: 5 });
    free();
    expect((await Promise.all([...reads, ...change])).map(({ error }) => error)).toEqual(Array(7).fill(undefined));
  });

  test("a delivery that calls a read a stop gets no more room for it", async () => {
    const { env, waits, free } = gated();
    waits.left = 6;
    const reads = held(env, "queue-overview", 6);
    await later(5);
    const named = { specification: { id: "as-queue-overview", slug: "cancel-redrive" } };
    expect((await env.run("queue-overview", {}, { delivery: named })).answer.error?.code).toBe("WORKER_BUSY");
    free();
    await Promise.all(reads);
  });

  test("a change that waits for its turn on the dead-letter queue goes before a new sample", async () => {
    // The clock stands still: what is looked at is the order.
    const env = setup({ handler: { sleep: async () => void (await later(1)) } });
    for (let index = 0; index < 30; index += 1) env.add();
    const order: string[] = [];
    // A sample as soon as the one before it ends, again and again: there is always one that wants the queue.
    const samples = (async () => {
      for (let index = 0; index < 5; index += 1) {
        const { answer } = await env.run("read-dead-letters", { limit: 50 });
        order.push(answer.error?.code ?? "sample");
      }
    })();
    const change = env.run("delete-message", { message_id: "m-1" }).then(({ answer }) => order.push(answer.error?.code ?? "change"));
    await Promise.all([samples, change]);
    expect(order.indexOf("change")).toBe(1);
  });
});

describe("the log", () => {
  test("ids, slugs, codes and counts: nothing of a message, a parameter, a key or an answer", async () => {
    const lines: string[] = [];
    for (const slug of CONSOLE_ACTIONS)
      for (const [options, fail] of [[{}, undefined], [{}, "attributes"], [{ grants: () => false }, undefined], [{ assumeRole: () => Promise.reject(Object.assign(new Error("denied for arn:aws:sts::123456789012:assumed-role/x"), { name: "AccessDenied" })) }, undefined]] as Array<[SetupOptions, "attributes" | undefined]>) {
        const env = setup(options);
        env.add({ attributes: { tenant: { DataType: "String", StringValue: "attribute-value-text" } } });
        if (slug === "cancel-redrive") env.state.tasks = [task()];
        if (fail) env.state.fail[fail] = () => ({ error: refusal() });
        await env.run(slug);
        // A write needs its message's id; it is a parameter, and is not logged.
        await env.run(slug, { message_id: "m-parameter-1", max_per_second: 37, limit: 25 });
        lines.push(...env.logs);
      }
    // An unexpected error can quote anything.
    const broken = setup({ handler: { openSqs: () => { throw new TypeError(`cannot read ${BODY}`); } } });
    const { answer } = await broken.run("queue-overview");
    expect(answer.error?.code).toBe("WORKER");
    lines.push(...broken.logs);
    const text = lines.join("\n");
    expect(lines.length).toBeGreaterThan(40);
    expect(text).not.toMatch(/distinctive-body-text|hunter2|attribute-value-text|m-parameter-1|\bm-1\b|handle|77|np-orders|123456789012|session|assumed-role|reply|sealed/i);
    for (const line of lines) expect(line).toMatch(/^\[queue-console\] [\w .,()=:-]+$/);
  });
});

describe("the wire", () => {
  test("a sync payload is known by its action alone", () => {
    expect(isSyncPayload({ action: EXECUTE_ACTION })).toBe(true);
    expect(isSyncPayload({ action: "service:action:create", specification: { slug: "queue-overview" } })).toBe(false);
  });

  test("the time to answer is the specification's, within service-api's own limit", () => {
    const of = (timeout_ms: unknown) => executionTimeoutOf({ id: "x", annotations: { timeout_ms } });
    expect([of(10_000), of(22_000), of(22_001), of(0), of("5"), of(undefined)]).toEqual([10_000, 22_000, 15_000, 15_000, 15_000, 15_000]);
  });
});
