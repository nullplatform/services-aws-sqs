import { describe, expect, test } from "bun:test";
import Ajv from "ajv";
import { TURN_MS } from "../src/actions";
import { PlatformError } from "../src/platform";
import { CONSOLE_ACTIONS, READ_ACTIONS } from "../src/protocol";
import { SEALED_MAX_BYTES } from "../src/seal";
import { createOpenSqs } from "../src/sqs";
import { BODY, DLQ, MAIN, OTHER, PARAMETERS, SERVICE_ID, SESSION, type SetupOptions, allowPolicy, refusal, setup, silence, specOf, task } from "./support";

const WRITES = CONSOLE_ACTIONS.filter((slug) => !READ_ACTIONS.has(slug));
const RECEIVE = ["read-dead-letters", "redrive-message", "delete-message"];
const DLQ_ACTIONS = [...RECEIVE, "start-redrive", "cancel-redrive"];
type Env = ReturnType<typeof setup>;

/** Runs an action expected to be refused with `code`, and checks where it leaves the action. */
async function refused(slug: string, code: string, status: "pending" | "failed", options: SetupOptions = {}, prepare: (env: Env) => void = () => {}, parameters?: Record<string, unknown>) {
  const env = setup(options);
  env.add();
  prepare(env);
  const ran = await env.run(slug, parameters);
  expect([slug, ran.answer.error?.code, ran.action.status]).toEqual([slug, code, status]);
  // Nothing happened to a message, but that it was hidden for a moment.
  expect([slug, env.ops("send").length, env.ops("remove").length, env.ops("startMove").length, env.ops("cancelMove").length]).toEqual([slug, 0, 0, 0, 0]);
  expect([slug, env.hidden()]).toEqual([slug, []]);
  return { env, ran };
}

describe("queue-overview", () => {
  test("the queue, its dead-letter queue and its last redrive, without receiving", async () => {
    const env = setup();
    env.add();
    env.add({ until: Infinity });
    env.state.tasks = [task({ status: "COMPLETED", moved: 7 }), task({ status: "COMPLETED", moved: 3, startedAt: env.now() - 23 * 3_600_000 }), task({ status: "COMPLETED", moved: 1_000, startedAt: env.now() - 25 * 3_600_000 })];
    const { data, action, answer } = await env.run("queue-overview");
    expect(data).toMatchObject({
      queue: { name: "np-orders", arn: MAIN.arn, region: "us-east-1", fifo: false, visibility_timeout_seconds: 30, retention_seconds: 345600, max_message_bytes: 1048576, encryption: "sse-sqs" },
      dlq: { name: "np-orders-dlq", arn: DLQ.arn, max_receives: 5, unavailable: null, visible: 1, in_flight: 1, delayed: 0, retention_seconds: 1209600, sources: ["np-orders"], shared: false },
      move_task: { status: "COMPLETED", moved: 7, to_move: 100, max_per_second: 10, failure_reason: null },
      refusals: {},
      shows_bodies: true,
      redrive: { max_messages: 10_000, moved_last_24h: 1_010, default_per_second: 10, max_per_second: 50 },
    });
    expect(env.ops("receive")).toEqual([]);
    // A read stores nothing, and its answer is sealed alone.
    expect([action.status, action.results, Object.keys(answer)]).toEqual(["success", {}, ["sealed"]]);
    expect(JSON.stringify(data)).not.toContain("task-handle");
  });

  test("the session reaches the queue and its dead-letter queue with reads alone", async () => {
    const env = setup();
    await env.run("queue-overview");
    expect(JSON.parse(env.assumed[0]!.policy).Statement).toEqual([{ Effect: "Allow", Action: ["sqs:GetQueueAttributes", "sqs:ListQueueTags", "sqs:ListDeadLetterSourceQueues", "sqs:ListMessageMoveTasks"], Resource: [MAIN.arn, DLQ.arn] }]);
    expect(env.assumed[0]).toMatchObject({ sessionName: "queue-console-act-1", durationSeconds: 900, region: "us-east-1" });
  });

  test("what the person cannot do, and why", async () => {
    const all = (slugs: readonly string[], code: string) => Object.fromEntries(slugs.map((slug) => [slug, code]));
    const cases: Array<[string, SetupOptions, (env: Env) => void, Record<string, string>, Record<string, unknown> | null]> = [
      ["no permission to write", { grants: (_u, action) => action === "service:link:read" }, () => {}, all(WRITES, "LINK_ACCESS_DENIED"), { unavailable: null }],
      ["writes off", { env: { SQS_CONSOLE_ALLOW_WRITES: "0" } }, () => {}, all(WRITES, "WRITES_DISABLED"), {}],
      ["no dead-letter queue", {}, (env) => delete env.state.main.RedrivePolicy, all(DLQ_ACTIONS, "NO_DLQ"), null],
      ["one that does not name the queue", {}, (env) => delete env.state.dlq.RedriveAllowPolicy, all(DLQ_ACTIONS, "DLQ_NOT_SHARED_WITH_QUEUE"), { unavailable: "DLQ_NOT_SHARED_WITH_QUEUE", visible: null, retention_seconds: null, sources: [], shared: null }],
      ["one that is another than declared", { serviceAttributes: { dlq_arn: OTHER.arn } }, () => {}, all(DLQ_ACTIONS.filter((slug) => slug !== "cancel-redrive"), "DLQ_CHANGED"), { arn: DLQ.arn, unavailable: "DLQ_CHANGED" }],
      ["one AWS does not open", {}, (env) => (env.state.fail.sources = () => ({ error: refusal() })), all(DLQ_ACTIONS, "ACCESS_DENIED"), { unavailable: "ACCESS_DENIED" }],
      ["a shared one", {}, (env) => (env.state.sources.names = ["np-orders", "np-billing"]), all(["start-redrive", "cancel-redrive"], "DLQ_SHARED"), { shared: true, sources: ["np-orders", "np-billing"] }],
      ["one with more sources than listed", {}, (env) => (env.state.sources.more = true), all(["start-redrive", "cancel-redrive"], "DLQ_SHARED"), { shared: true }],
      ["FIFO", { serviceAttributes: { queue_arn: `${MAIN.arn}.fifo`, dlq_arn: DLQ.arn } }, (env) => ((env.state.dlq.RedriveAllowPolicy = allowPolicy(`${MAIN.arn}.fifo`)), (env.state.sources.names = ["np-orders.fifo"])), all(["redrive-message", "delete-message"], "FIFO_NOT_SUPPORTED"), {}],
    ];
    for (const [name, options, prepare, refusals, dlq] of cases) {
      const env = setup(options);
      prepare(env);
      const { data } = await env.run("queue-overview");
      expect([name, data?.refusals]).toEqual([name, refusals]);
      if (dlq === null) expect([name, data?.dlq]).toEqual([name, null]);
      else expect(data?.dlq).toMatchObject(dlq);
    }
  });
});

describe("which queue is opened", () => {
  test("the address is built from the ARN: queue_url is never used", async () => {
    let used: unknown;
    const env = setup({ handler: { openSqs: (place) => { used = place; throw refusal(); } } });
    await env.run("queue-overview");
    expect(used).toMatchObject({ url: "https://sqs.us-east-1.amazonaws.com/123456789012/np-orders" });
    expect(JSON.stringify(used)).not.toContain("elsewhere");
  });

  test("refused before AWS is asked anything", async () => {
    const cases: Array<[string, SetupOptions]> = [
      ["NOT_A_QUEUE", { serviceSpecification: "aws-s3-bucket" }],
      ["NOT_A_QUEUE", { serviceSpecification: "aws-sqs-fork" }],
      ["NO_QUEUE", { serviceAttributes: { queue_arn: undefined } }],
      ["NOT_A_QUEUE", { serviceAttributes: { queue_arn: "arn:aws:sqs:us-east-1:123456789012:np-orders/../x" } }],
      ["NOT_A_QUEUE", { serviceAttributes: { queue_arn: "arn:aws:s3:::np-orders" } }],
      ["QUEUE_IN_OTHER_ACCOUNT", { serviceAttributes: { queue_arn: "arn:aws:sqs:us-east-1:210987654321:np-orders" } }],
      ["QUEUE_IN_OTHER_ACCOUNT", { serviceAttributes: { queue_arn: "arn:aws-cn:sqs:cn-north-1:123456789012:np-orders" } }],
      ["LINK_NOT_READY", { link: { service_id: undefined } }],
      ["LINK_NOT_READY", { link: { status: "deleting" } }],
    ];
    for (const [code, options] of cases)
      for (const slug of CONSOLE_ACTIONS) {
        const { env } = await refused(slug, code, "pending", options);
        expect([code, env.assumed, env.calls]).toEqual([code, [], []]);
      }
  });

  test("the published specification's slug is accepted too", async () => {
    for (const serviceSpecification of ["aws-sqs", "np-aws-sqs"]) expect((await setup({ serviceSpecification }).run("queue-overview")).answer.error).toBeUndefined();
  });

  test("a queue without this service's tag is not opened", async () => {
    for (const tags of [{}, { "service-id": "svc-2" }]) for (const slug of CONSOLE_ACTIONS) await refused(slug, "QUEUE_NOT_OF_SERVICE", "pending", {}, (env) => (env.state.tags = tags as never));
  });

  test("the dead-letter queue opens only when it and the queue name each other", async () => {
    const cases: Array<[string, SetupOptions, (env: Env) => void]> = [
      ["NO_DLQ", {}, (env) => delete env.state.main.RedrivePolicy],
      ["DLQ_CHANGED", { serviceAttributes: { dlq_arn: OTHER.arn } }, () => {}],
      ["DLQ_CHANGED", { serviceAttributes: { dlq_arn: undefined } }, () => {}],
      ["DLQ_CHANGED", { serviceAttributes: { dlq_arn: "arn:aws:sqs:us-east-1:210987654321:np-orders-dlq" } }, () => {}],
      ["DLQ_NOT_SHARED_WITH_QUEUE", {}, (env) => delete env.state.dlq.RedriveAllowPolicy],
      ["DLQ_NOT_SHARED_WITH_QUEUE", {}, (env) => (env.state.dlq.RedriveAllowPolicy = '{"redrivePermission":"allowAll"}')],
      ["DLQ_NOT_SHARED_WITH_QUEUE", {}, (env) => (env.state.dlq.RedriveAllowPolicy = '{"redrivePermission":"denyAll"}')],
      ["DLQ_NOT_SHARED_WITH_QUEUE", {}, (env) => (env.state.dlq.RedriveAllowPolicy = allowPolicy(OTHER.arn))],
      ["DLQ_NOT_SHARED_WITH_QUEUE", {}, (env) => (env.state.dlq.RedriveAllowPolicy = "not json")],
      ["DLQ_HAS_REDRIVE", {}, (env) => (env.state.dlq.RedrivePolicy = JSON.stringify({ deadLetterTargetArn: OTHER.arn, maxReceiveCount: 3 }))],
    ];
    for (const [code, options, prepare] of cases)
      // A redrive is stopped on the queue it runs on, whatever the service says.
      for (const slug of DLQ_ACTIONS.filter((item) => code !== "DLQ_CHANGED" || item !== "cancel-redrive")) {
        const { env } = await refused(slug, code, "pending", options, prepare);
        expect([code, env.ops("receive")]).toEqual([code, []]);
      }
  });

  test("a declared dead-letter queue of another account or region is not in the session's policy", async () => {
    for (const dlq_arn of ["arn:aws:sqs:us-east-1:210987654321:np-orders-dlq", "arn:aws:sqs:eu-west-1:123456789012:np-orders-dlq", "nonsense", MAIN.arn]) {
      const env = setup({ serviceAttributes: { dlq_arn } });
      await env.run("read-dead-letters");
      expect(JSON.parse(env.assumed[0]!.policy).Statement).toEqual([{ Effect: "Allow", Action: expect.any(Array), Resource: MAIN.arn }]);
    }
  });

  test("a role that cannot be assumed, and AWS refusing, leave the action to be executed again", async () => {
    for (const slug of CONSOLE_ACTIONS) {
      const denied = await refused(slug, "CONSOLE_ROLE_DENIED", "pending", { assumeRole: async () => Promise.reject(Object.assign(new Error("User: arn:aws:sts::123456789012:assumed-role/agent is not authorized"), { name: "AccessDenied" })) });
      expect(JSON.stringify([denied.ran, denied.env.logs])).not.toContain("assumed-role/agent");
      await refused(slug, "KMS_ACCESS_DENIED", "pending", {}, (env) => (env.state.fail.attributes = () => ({ error: refusal("KMS_ACCESS_DENIED") })));
    }
  });
});

describe("read-dead-letters", () => {
  test("a masked sample; every message is visible again before the answer", async () => {
    const env = setup();
    for (let index = 0; index < 12; index += 1) env.add();
    const { data, action, id } = await env.run("read-dead-letters", { limit: 10 });
    expect(data).toMatchObject({ requested: 10, received: 10, other_sources: 0, released: true, hidden_seconds: 30, shows_bodies: true });
    const messages = data!.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(10);
    expect(messages[0]).toMatchObject({ id: "m-1", body: '{"orderId":"A-1","password":"[masked]","note":"distinctive-body-text"}', body_omitted: null, masked: 1, bytes: BODY.length, receive_count: 6, source: "np-orders", sent_at: new Date(1766900000000).toISOString() });
    expect(env.hidden()).toEqual([]);
    expect(env.ops("receive").map(({ arg }) => arg)).toEqual([{ max: 10, hiddenSeconds: 30 }]);
    expect(action.results).toEqual({});
    // Neither a handle, nor who sent it.
    expect(JSON.stringify(data)).not.toMatch(/handle-|AIDASENDERIDENTITY01|SenderId/);
    expect(id).toBe("act-1");
  });

  test("it stops at the limit, at an empty answer, at its time and at its size", async () => {
    const full = setup();
    for (let index = 0; index < 60; index += 1) full.add();
    expect((await full.run("read-dead-letters", { limit: 25 })).data).toMatchObject({ received: 25 });
    expect(full.ops("receive").map(({ arg }) => (arg as { max: number }).max)).toEqual([10, 10, 5]);

    const few = setup();
    few.add();
    expect((await few.run("read-dead-letters", { limit: 50 })).data).toMatchObject({ received: 1 });
    expect(few.ops("receive")).toHaveLength(2);

    const slow = setup();
    for (let index = 0; index < 60; index += 1) slow.add();
    slow.state.fail.receive = () => ((slow.clock.now += 3_100), undefined);
    expect((await slow.run("read-dead-letters", { limit: 50 })).data).toMatchObject({ received: 20 });

    const large = setup();
    for (let index = 0; index < 60; index += 1) large.add({ body: "word ".repeat(200_000) });
    const { data } = await large.run("read-dead-letters", { limit: 50 });
    expect(data).toMatchObject({ received: 20 });
    expect(large.hidden()).toEqual([]);
  });

  test("messages of other queues are counted, never shown; one without a source only when nobody else sends there", async () => {
    for (const shared of [false, true]) {
      const env = setup();
      if (shared) env.state.sources.names = ["np-orders", "np-billing"];
      env.add();
      env.add({ body: "billing-only-text", system: { DeadLetterQueueSourceArn: OTHER.arn } });
      env.add({ body: "sent by hand", system: { DeadLetterQueueSourceArn: "" } });
      const { data } = await env.run("read-dead-letters", { limit: 10 });
      expect(data).toMatchObject({ received: 3, other_sources: shared ? 2 : 1, released: true });
      expect((data!.messages as unknown[]).length).toBe(shared ? 1 : 2);
      expect(JSON.stringify(data)).not.toContain("billing-only-text");
      expect(env.hidden()).toEqual([]);
    }
  });

  test("bodies and values off: names, types and sizes only", async () => {
    const env = setup({ env: { SQS_CONSOLE_SHOW_BODIES: "" } });
    env.add({ attributes: { tenant: { DataType: "String", StringValue: "attribute-value-text" } } });
    const { data } = await env.run("read-dead-letters");
    expect(data).toMatchObject({ shows_bodies: false });
    expect((data!.messages as unknown[])[0]).toMatchObject({ body: null, body_omitted: "bodies_disabled", bytes: BODY.length, attributes: [{ name: "tenant", type: "String", value: null, bytes: 20 }] });
    expect(JSON.stringify(data)).not.toMatch(/distinctive-body-text|attribute-value-text/);
  });

  test("attributes: masked by name and by form, binary never shown; group and trace by form", async () => {
    const env = setup();
    env.add({
      attributes: { apiKey: { DataType: "String", StringValue: "hunter2" }, contact: { DataType: "String", StringValue: "ana@example.com" }, count: { DataType: "Number", StringValue: "5" }, raw: { DataType: "Binary", BinaryValue: new Uint8Array([1, 2, 3]) } },
      system: { MessageGroupId: "ana@example.com", AWSTraceHeader: "Root=1-5759e988-bd862e3fe1be46a994272793", MessageDeduplicationId: "d-1", SequenceNumber: "18849496460467696128" },
    });
    const { data } = await env.run("read-dead-letters");
    expect((data!.messages as unknown[])[0]).toMatchObject({
      attributes: [
        { name: "apiKey", value: "[masked]", bytes: 7 },
        { name: "contact", value: "[masked email]" },
        { name: "count", value: "5" },
        { name: "raw", type: "Binary", value: null, bytes: 3 },
      ],
      group_id: "[masked email]",
      trace_header: "Root=1-5759e988-bd862e3fe1be46a994272793",
      deduplication_id: "d-1",
      sequence_number: "18849496460467696128",
    });
  });

  test("an answer always fits its seal, whatever the bodies hold", async () => {
    for (const unit of ['"', "ñ", "😀", "\u0001", "word \n"]) {
      const env = setup();
      for (let index = 0; index < 50; index += 1) env.add({ body: unit.repeat(Math.ceil(100_000 / unit.length)), attributes: Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`a${n}`, { DataType: "String", StringValue: unit.repeat(2_000) }])) });
      const { data, answer } = await env.run("read-dead-letters", { limit: 50 });
      expect([unit, answer.error, (data!.messages as unknown[]).length]).toEqual([unit, undefined, 50]);
      expect(Buffer.byteLength(JSON.stringify({ ok: true, data }))).toBeLessThanOrEqual(SEALED_MAX_BYTES);
      // Cut, or left out: each one says which.
      expect([unit, (data!.messages as Array<{ truncated: boolean; body_omitted: string | null }>).filter(({ truncated, body_omitted }) => !truncated && !body_omitted)]).toEqual([unit, []]);
      expect(JSON.stringify(data)).not.toContain("\\ud83d\"");
    }
  });

  test("messages that could not be shown again are said to be hidden still", async () => {
    const env = setup({ handler: {} });
    env.add();
    env.state.fail.receive = (call) => (call === 2 ? { error: silence() } : undefined);
    expect((await env.run("read-dead-letters", { limit: 25 })).data).toMatchObject({ received: 1, released: false });
    const none = setup();
    none.state.fail.receive = () => ({ error: refusal() });
    const { answer, action } = await none.run("read-dead-letters");
    expect([answer.error, action.status]).toEqual([{ code: "ACCESS_DENIED" }, "failed"]);
  });

  test("two samples of one queue take turns: neither hides the other's messages", async () => {
    const env = setup();
    for (let index = 0; index < 8; index += 1) env.add();
    const [first, second] = [env.start("read-dead-letters"), env.start("read-dead-letters")];
    const answers = await Promise.all([env.sync(first.payload), env.sync(second.payload)]);
    expect(answers.map(({ error }) => error)).toEqual([undefined, undefined]);
    expect(env.ops("release")).toHaveLength(2);
  });

  test("a turn that does not come in time is WORKER_BUSY, and the action can be executed again", async () => {
    let free = () => {};
    const env = setup();
    env.add();
    const open = env.queues.openSqs;
    const held = new Promise<void>((resolve) => (free = resolve));
    let first = true;
    env.state.fail.receive = () => undefined;
    const blocked = setup({
      handler: {
        openSqs: (...args) => {
          const sqs = open(...args);
          const isFirst = first;
          first = false;
          return isFirst ? { ...sqs, receive: async (...input) => (await held, sqs.receive(...input)) } : sqs;
        },
      },
    });
    const slow = blocked.sync(blocked.start("read-dead-letters").payload);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = blocked.now();
    const { answer, action } = await blocked.run("read-dead-letters");
    expect([answer.error, action.status, blocked.now() - started >= TURN_MS]).toEqual([{ code: "WORKER_BUSY" }, "pending", true]);
    free();
    expect((await slow).error).toBeUndefined();
  });
});

describe("redrive-message and delete-message", () => {
  test("sent as it came, then deleted; the ids are the stored result", async () => {
    const env = setup();
    env.add();
    env.add({ attributes: { tenant: { DataType: "String", StringValue: "t-1" } }, system: { MessageGroupId: "g-1", AWSTraceHeader: "Root=1-a" } });
    const { data, action } = await env.run("redrive-message", { message_id: "m-2" });
    expect(env.ops("send")[0]!.arg).toMatchObject({ id: "m-2", body: BODY, attributes: { tenant: { StringValue: "t-1" } }, system: { MessageGroupId: "g-1" } });
    expect(data).toEqual({ message_id: "m-2", new_message_id: env.main[0]!.id, deleted: true });
    expect([action.status, action.results]).toEqual(["success", data]);
    expect([env.dead.map(({ id }) => id), env.hidden()]).toEqual([["m-1"], []]);
    expect(env.ops("receive")[0]!.arg).toEqual({ max: 10, hiddenSeconds: 60 });
  });

  test("one message is deleted, and no other", async () => {
    const env = setup();
    for (let index = 0; index < 15; index += 1) env.add();
    const { data, action } = await env.run("delete-message", { message_id: "m-13" });
    expect([data, action.results, action.status]).toEqual([{ message_id: "m-13", deleted: true }, { message_id: "m-13", deleted: true }, "success"]);
    expect([env.dead.length, env.hidden(), env.ops("send")]).toEqual([14, [], []]);
  });

  test("an uncertain send is neither sent again nor deleted", async () => {
    for (const after of [false, true]) {
      const env = setup();
      env.add();
      env.state.fail.send = () => ({ error: silence(), after });
      const { answer, action } = await env.run("redrive-message");
      expect([answer.error?.code, action.status, action.results]).toEqual(["SEND_UNKNOWN", "failed", { error: answer.error }]);
      expect([env.ops("send").length, env.ops("remove").length, env.dead.length]).toEqual([1, 0, 1]);
      // Not shown again either: a second request now would not find it, and could not send it twice.
      expect(env.hidden()).toEqual(["m-1"]);
    }
  });

  test("a send SQS refuses did not happen: the message is visible again", async () => {
    const env = setup();
    env.add();
    env.state.fail.send = () => ({ error: refusal() });
    const { answer, action } = await env.run("redrive-message");
    expect([answer.error?.code, action.status, env.hidden(), env.dead.length]).toEqual(["ACCESS_DENIED", "failed", [], 1]);
  });

  test("a delete that fails is tried while there is time; then the send stands and says so", async () => {
    const env = setup();
    env.add();
    env.state.fail.remove = (call) => (call < 3 ? { error: silence() } : undefined);
    expect((await env.run("redrive-message")).data).toMatchObject({ deleted: true });
    expect([env.ops("send").length, env.ops("remove").length]).toEqual([1, 3]);

    const never = setup();
    never.add();
    never.state.fail.remove = () => ({ error: silence() });
    const started = never.now();
    const { data, action } = await never.run("redrive-message");
    expect([data?.deleted, action.status, never.ops("send").length]).toEqual([false, "success", 1]);
    expect(never.now() - started).toBeLessThanOrEqual(18_000);

    const remove = setup();
    remove.add();
    remove.state.fail.remove = () => ({ error: silence() });
    const deletion = await remove.run("delete-message");
    expect([deletion.answer.error?.code, deletion.action.status]).toEqual(["DELETE_UNKNOWN", "failed"]);
    // It is hidden still: a sample read at once would not bring it, deleted or not.
    expect((await remove.run("read-dead-letters")).data).toMatchObject({ received: 0 });
    expect(deletion.error?.message).toContain("in a minute");
  });

  test("a message that does not show up, or is held by another run", async () => {
    for (const slug of ["redrive-message", "delete-message"]) {
      const { ran } = await refused(slug, "MESSAGE_NOT_FOUND", "pending", {}, () => {}, { message_id: "m-99" });
      expect(ran.error?.message).toContain("1 messages were looked at");
    }
    const env = setup();
    env.add();
    const both = await Promise.all([env.sync(env.start("redrive-message").payload), env.sync(env.start("redrive-message").payload)]);
    expect(both.map(({ error }) => error?.code).sort()).toEqual(["MESSAGE_NOT_FOUND", undefined]);
    expect([env.ops("send").length, env.main.length, env.dead.length]).toEqual([1, 1, 0]);
  });

  test("a search ends at 1,000 messages, 8 seconds or 64 MiB, and shows them all again", async () => {
    const many = setup();
    for (let index = 0; index < 1_200; index += 1) many.add();
    const ran = await many.run("delete-message", { message_id: "m-1100" });
    expect([ran.answer.error?.code, ran.error?.message?.includes("1000 messages were looked at"), many.hidden()]).toEqual(["MESSAGE_NOT_FOUND", true, []]);
    expect(many.ops("receive")).toHaveLength(100);

    const slow = setup();
    for (let index = 0; index < 1_200; index += 1) slow.add();
    slow.state.fail.receive = () => ((slow.clock.now += 1_000), undefined);
    await slow.run("delete-message", { message_id: "m-1100" });
    expect([slow.ops("receive").length, slow.hidden()]).toEqual([8, []]);

    const large = setup();
    const body = "x".repeat(1024 * 1024);
    for (let index = 0; index < 100; index += 1) large.add({ body });
    await large.run("delete-message", { message_id: "m-99" });
    expect([large.ops("receive").length, large.hidden()]).toEqual([7, []]);
  });

  test("a message of another queue, one too large, and FIFO are final refusals", async () => {
    await refused("redrive-message", "MESSAGE_OF_OTHER_QUEUE", "failed", {}, (env) => (env.dead[0]!.system.DeadLetterQueueSourceArn = OTHER.arn));
    await refused("delete-message", "MESSAGE_OF_OTHER_QUEUE", "failed", {}, (env) => ((env.dead[0]!.system.DeadLetterQueueSourceArn = ""), (env.state.sources.names = ["np-orders", "np-billing"])));
    await refused("redrive-message", "MESSAGE_TOO_LARGE", "failed", {}, (env) => (env.state.main.MaximumMessageSize = "20"));
    for (const slug of ["redrive-message", "delete-message"]) {
      const { env } = await refused(slug, "FIFO_NOT_SUPPORTED", "failed", { serviceAttributes: { queue_arn: `${MAIN.arn}.fifo` } });
      expect(env.assumed).toEqual([]);
    }
  });

  test("a claim lost after the search shows the message again", async () => {
    const env = setup({ platform: () => ({ claimSyncAction: async () => Promise.reject(new PlatformError("HTTP 409", 409)) }) });
    env.add();
    const { answer } = await env.run("redrive-message");
    expect([answer.error?.code, env.ops("send"), env.hidden()]).toEqual(["CLAIM_LOST", [], []]);
  });

  test("parameters that changed between the search and the claim are not run", async () => {
    const env = setup({ platform: (fake) => ({ claimSyncAction: async (link, id) => ({ ...(await fake.claimSyncAction(link, id)), parameters: { message_id: "m-2" } }) }) });
    env.add();
    env.add();
    const { answer, action } = await env.run("redrive-message");
    expect([answer.error?.code, action.status, env.ops("send"), env.hidden()]).toEqual(["BAD_REQUEST", "failed", [], []]);
  });
});

describe("a message an earlier redrive sent, or may have sent", () => {
  /** The same message, after what hid it is over, asked for by somebody else. */
  const again = async (env: Env) => {
    env.clock.now += 61_000;
    env.state.fail = {};
    return env.run("redrive-message", undefined, { action: { created_by: "u-2" }, delivery: { created_by: "u-2", requested_by: "u-2" } });
  };

  test("is not sent again, whoever asks and whenever", async () => {
    const cases: Array<[string, (env: Env) => void, string]> = [
      ["sent, and not deleted", (env) => (env.state.fail.remove = () => ({ error: silence() })), "sent"],
      ["nobody knows whether it was sent", (env) => (env.state.fail.send = () => ({ error: silence(), after: true })), "unknown"],
    ];
    for (const [name, prepare, before] of cases) {
      const env = setup();
      env.add();
      prepare(env);
      await env.run("redrive-message");
      const { answer, action } = await again(env);
      expect([name, answer.error?.code, action.status, env.main.length, env.ops("send").length, env.hidden()]).toEqual([name, "ALREADY_SENT", "failed", 1, 1, []]);
      // Refused is not sent: the refusal itself is not taken for a send. A sample says it to everybody.
      expect((await env.run("read-dead-letters")).data).toMatchObject({ history_checked: true, messages: [{ id: "m-1", sent_before: before }] });
      // Deleting it is what is left to do.
      expect((await env.run("delete-message")).data).toMatchObject({ deleted: true });
    }
  });

  test("a run that stopped before it said how it ended may have sent it", async () => {
    const env = setup();
    env.add();
    env.start("redrive-message", undefined, { action: { status: "in_progress" } });
    expect([(await again(env)).answer.error?.code, env.ops("send")]).toEqual(["ALREADY_SENT", []]);
  });

  test("what sent nothing does not count: not run, refused, of another message, another action", async () => {
    const env = setup();
    env.add();
    const other = (slug: string, parameters: Record<string, unknown> | undefined, action: Record<string, unknown>) => env.start(slug, parameters, { action });
    other("redrive-message", undefined, { status: "pending_create" });
    other("redrive-message", undefined, { status: "failed", results: { error: { code: "ACCESS_DENIED" } } });
    other("redrive-message", undefined, { status: "cancelled" });
    other("redrive-message", { message_id: "m-9" }, { status: "success", results: { deleted: false } });
    other("delete-message", undefined, { status: "failed", results: { error: { code: "DELETE_UNKNOWN" } } });
    expect((await env.run("read-dead-letters")).data).toMatchObject({ messages: [{ sent_before: null }] });
    expect((await again(env)).data).toMatchObject({ deleted: true });
  });

  test("nothing is sent when it cannot be known; a sample still shows, and says that it does not know", async () => {
    const env = setup({ platform: () => ({ listLinkActions: async () => Promise.reject(new PlatformError("HTTP 500")) }) });
    env.add();
    const { answer, action } = await env.run("redrive-message");
    expect([answer.error?.code, action.status, env.ops("send"), env.hidden()]).toEqual(["PLATFORM", "pending", [], []]);
    expect((await env.run("read-dead-letters")).data).toMatchObject({ received: 1, released: true, history_checked: false, messages: [{ id: "m-1", sent_before: null }] });
  });

  test("earlier redrives are read back to when the message was sent, and no further than 1,000", async () => {
    const listed = async (ageOf: (index: number) => number) => {
      const env = setup();
      env.add({ system: { SentTimestamp: String(env.now() - 3_600_000) } });
      for (let index = 0; index < 1_200; index += 1) env.start("redrive-message", { message_id: `x-${index}` }, { action: { status: "success", results: { deleted: true }, created_at: new Date(env.now() - ageOf(1_200 - index)).toISOString() } });
      const { answer, action } = await env.run("redrive-message");
      return [answer.error?.code, action.status, env.ops("send").length, env.seen.filter((call) => call.startsWith("actions ")).length];
    };
    expect(await listed((index) => index * 30_000)).toEqual([undefined, "success", 1, 2]);
    expect(await listed((index) => index)).toEqual(["HISTORY_TOO_LONG", "pending", 0, 10]);
  });
});

describe("start-redrive and cancel-redrive", () => {
  test("starts one with a rate, always", async () => {
    for (const [parameters, rate] of [[{}, 10], [{ max_per_second: 50 }, 50]] as const) {
      const env = setup();
      for (let index = 0; index < 3; index += 1) env.add();
      const { data, action } = await env.run("start-redrive", parameters);
      expect(env.ops("startMove").map(({ queue, arg }) => [queue, arg])).toEqual([["np-orders-dlq", rate]]);
      expect(data).toEqual({ approximate_to_move: 3, started_at: new Date(env.now()).toISOString() });
      expect(action.results).toEqual(data);
      expect(env.ops("receive")).toEqual([]);
    }
  });

  test("at most 10,000 messages in any 24 hours, hidden and delayed ones counted", async () => {
    const hour = 3_600_000;
    const day = 24 * hour;
    const cases: Array<[string, { visible?: number; inFlight?: number; delayed?: number }, Array<[number, number]>, boolean]> = [
      ["10,000", { visible: 10_000 }, [], true],
      ["10,001", { visible: 10_001 }, [], false],
      ["hidden by a read", { visible: 9_990, inFlight: 11 }, [], false],
      ["delayed", { visible: 9_990, delayed: 11 }, [], false],
      ["6,000 and then 5,000", { visible: 5_000 }, [[6_000, 3_600_000]], false],
      ["6,000 in a task that started 24 hours ago, and may have ended since", { visible: 5_000 }, [[6_000, day + 1]], false],
      ["the same, of a task that lasted all it can", { visible: 5_000 }, [[6_000, day + 36 * hour - 1]], false],
      ["6,000 in a task that ended before, at the latest", { visible: 5_000 }, [[6_000, day + 36 * hour]], true],
      ["6,000 in a task that ended before the next one started", { visible: 5_000 }, [[1, day + 1], [6_000, day + hour]], true],
      ["in small parts", { visible: 1_000 }, [[4_000, 1_000], [3_000, 2_000], [2_001, 3_000]], false],
      ["ten tasks, the first of them before the day", { visible: 1 }, Array.from({ length: 10 }, (_, index) => [1, index * 3 * hour] as [number, number]), true],
      ["ten tasks in the day, whatever they moved", { visible: 1 }, Array.from({ length: 10 }, (_, index) => [1, index * 1_000] as [number, number]), false],
    ];
    for (const [name, depth, tasks, runs] of cases) {
      const env = setup();
      env.state.depth = { inFlight: 0, ...depth };
      env.state.tasks = tasks.map(([moved, ago]) => task({ status: "COMPLETED", moved, startedAt: env.now() - ago }));
      const { answer, action, error } = await env.run("start-redrive");
      expect([name, answer.error?.code, action.status, env.ops("startMove").length]).toEqual([name, runs ? undefined : "REDRIVE_TOO_LARGE", runs ? "success" : "pending", runs ? 1 : 0]);
      if (!runs) expect(error?.message).toContain("at most 10000 in 24 hours");
    }
  });

  test("an installation can lower the cap", async () => {
    await refused("start-redrive", "REDRIVE_TOO_LARGE", "pending", { env: { SQS_CONSOLE_REDRIVE_MAX_MESSAGES: "2" } }, (env) => (env.add(), env.add()));
  });

  test("one at a time, and never of a shared queue", async () => {
    for (const status of ["RUNNING", "CANCELLING"]) await refused("start-redrive", "MOVE_TASK_RUNNING", "pending", {}, (env) => (env.state.tasks = [task({ status })]));
    for (const slug of ["start-redrive", "cancel-redrive"]) await refused(slug, "DLQ_SHARED", "failed", {}, (env) => ((env.state.sources.names = ["np-orders", "np-billing"]), (env.state.tasks = slug === "cancel-redrive" ? [task()] : [])));
  });

  test("a start without an answer is asked of SQS, never started again", async () => {
    const started = setup();
    started.add();
    started.state.tasks = [task({ status: "COMPLETED", moved: 0 })];
    started.state.fail.startMove = () => ({ error: silence(), after: true });
    expect((await started.run("start-redrive")).data).toMatchObject({ approximate_to_move: 1 });
    expect(started.ops("startMove")).toHaveLength(1);

    const unknown = setup();
    unknown.add();
    unknown.state.fail.startMove = () => ({ error: silence() });
    const { answer, action } = await unknown.run("start-redrive");
    expect([answer.error?.code, action.status, unknown.ops("startMove").length]).toEqual(["START_UNKNOWN", "failed", 1]);

    const denied = setup();
    denied.state.fail.startMove = () => ({ error: refusal() });
    expect((await denied.run("start-redrive")).answer.error?.code).toBe("ACCESS_DENIED");
  });

  test("stops one that runs on the queue's dead-letter queue when the service already names another", async () => {
    const env = setup({ serviceAttributes: { dlq_arn: OTHER.arn } });
    env.state.tasks = [task({ moved: 42 })];
    const overview = await env.run("queue-overview");
    expect(overview.data).toMatchObject({ dlq: { unavailable: "DLQ_CHANGED", visible: null }, move_task: { status: "RUNNING", moved: 42 }, redrive: { moved_last_24h: null } });
    expect((overview.data!.refusals as Record<string, string>)["cancel-redrive"]).toBeUndefined();
    env.assumed.length = 0;
    expect((await env.run("cancel-redrive")).data).toEqual({ approximate_moved: 42 });
    // A session of its own for that queue, still for this action alone.
    expect(env.assumed.map(({ policy }) => JSON.parse(policy).Statement[1])).toEqual([OTHER.arn, DLQ.arn].map((arn) => ({ Effect: "Allow", Action: ["sqs:CancelMessageMoveTask", "sqs:ReceiveMessage", "sqs:DeleteMessage"], Resource: arn })));
    // It still has to name the queue, and be nobody else's.
    await refused("cancel-redrive", "DLQ_NOT_SHARED_WITH_QUEUE", "pending", { serviceAttributes: { dlq_arn: OTHER.arn } }, (other) => ((other.state.tasks = [task()]), delete other.state.dlq.RedriveAllowPolicy));
    await refused("cancel-redrive", "DLQ_SHARED", "failed", { serviceAttributes: { dlq_arn: OTHER.arn } }, (other) => ((other.state.tasks = [task()]), (other.state.sources.names = ["np-orders", "np-billing"])));
  });

  test("stops the running one; its handle never leaves the worker", async () => {
    const env = setup();
    env.state.tasks = [task({ moved: 42 }), task({ status: "COMPLETED", handle: undefined, startedAt: 1 })];
    const { data, action } = await env.run("cancel-redrive");
    expect([data, action.results, env.ops("cancelMove")[0]!.arg]).toEqual([{ approximate_moved: 42 }, { approximate_moved: 42 }, "task-handle"]);
    await refused("cancel-redrive", "NO_MOVE_TASK", "failed", {}, (none) => (none.state.tasks = [task({ status: "COMPLETED" })]));
    const late = setup();
    late.state.tasks = [task({ moved: 9 })];
    late.state.fail.cancelMove = () => ({ error: silence(), after: true });
    expect((await late.run("cancel-redrive")).data).toEqual({ approximate_moved: 9 });
  });
});

describe("what the console costs", () => {
  test("a queue's day is spent: nothing else is asked of SQS, but to stop a redrive", async () => {
    const env = setup({ env: { SQS_CONSOLE_DAILY_REQUESTS: "3" } });
    env.add();
    expect((await env.run("queue-overview")).answer.error).toBeUndefined();
    const spent = env.calls.length;
    env.state.tasks = [task()];
    for (const slug of CONSOLE_ACTIONS.filter((item) => item !== "cancel-redrive")) {
      const { answer, action } = await env.run(slug);
      expect([slug, answer.error?.code, action.status]).toEqual([slug, "DAILY_LIMIT_REACHED", "pending"]);
    }
    expect([env.calls.length, env.assumed.length]).toEqual([spent, 1]);
    expect((await env.run("cancel-redrive")).answer.error).toBeUndefined();
    // Tomorrow, in UTC, it answers again.
    env.clock.now += 86_400_000;
    env.state.tasks = [];
    expect((await env.run("queue-overview")).answer.error).toBeUndefined();
  });

  test("a sample stops receiving when the day runs out, and still shows its messages again", async () => {
    const env = setup({ env: { SQS_CONSOLE_DAILY_REQUESTS: "8" } });
    for (let index = 0; index < 60; index += 1) env.add();
    const { data } = await env.run("read-dead-letters", { limit: 50 });
    expect([data?.received, data?.released, env.hidden()]).toEqual([20, true, []]);
  });

  test("a search that runs out of day says so", async () => {
    const env = setup({ env: { SQS_CONSOLE_DAILY_REQUESTS: "6" } });
    for (let index = 0; index < 60; index += 1) env.add();
    const { answer, action } = await env.run("delete-message", { message_id: "m-55" });
    expect([answer.error?.code, action.status, env.hidden()]).toEqual(["DAILY_LIMIT_REACHED", "pending", []]);
  });
});

describe("what is kept for changes and for stopping", () => {
  /** Runs `slug` until it is refused, and says with what and after how many requests. */
  async function until(env: ReturnType<typeof setup>, slug: string) {
    for (let runs = 0; runs < 1_000; runs += 1) {
      const { answer } = await env.run(slug);
      if (answer.error) return [answer.error.code, env.calls.length] as const;
    }
    throw new Error("never refused");
  }

  test("samples leave room for the counts, and the counts for the changes; the day's total is the same", async () => {
    const env = setup({ env: { SQS_CONSOLE_DAILY_REQUESTS: "1000" } });
    for (let index = 0; index < 60; index += 1) env.add();
    const [sampled, samples] = await until(env, "read-dead-letters");
    expect(sampled).toBe("DAILY_LIMIT_REACHED");
    expect(samples).toBeGreaterThanOrEqual(750);
    expect(samples).toBeLessThan(770);
    const [counted, counts] = await until(env, "queue-overview");
    expect(counted).toBe("DAILY_LIMIT_REACHED");
    expect(counts).toBeGreaterThanOrEqual(850);
    expect(counts).toBeLessThan(870);
    expect((await env.run("redrive-message", { message_id: "m-1" })).answer).toMatchObject({ message_id: "m-1", deleted: true });
    expect((await until(env, "delete-message"))[0]).toBe("MESSAGE_NOT_FOUND");
    for (let index = 2; index < 60 && (await env.run("delete-message", { message_id: `m-${index}` })).answer.error?.code !== "DAILY_LIMIT_REACHED"; ) index += 1;
    const last = env.calls.length;
    expect(last).toBeGreaterThanOrEqual(950);
    expect(last).toBeLessThanOrEqual(1_000);
  });

  test("stopping does not spend the day, and is not refused for it", async () => {
    const env = setup({ env: { SQS_CONSOLE_DAILY_REQUESTS: "20" } });
    env.add();
    for (let tries = 0; tries < 5; tries += 1) {
      env.state.tasks = [task()];
      expect((await env.run("cancel-redrive")).answer.error).toBeUndefined();
    }
    env.state.tasks = [];
    expect((await env.run("queue-overview")).answer.error).toBeUndefined();
  });

  const LIMIT = { code: "STOP_LIMIT_REACHED", message: "too many tries to stop a redrive of this queue; try again in a minute" };
  const SECOND = 1_000;
  const throttled = () => ({ error: refusal("REQUEST_THROTTLED", 429) });
  const stop = async (env: Env) => (await env.run("cancel-redrive")).answer.error?.code ?? "stopped";
  /** How many seconds somebody who asks for a stop every second waits for one. */
  async function waited(env: Env): Promise<number> {
    for (let seconds = 0; seconds <= 7_200; seconds += 1, env.clock.now += SECOND) if ((await stop(env)) === "stopped") return seconds;
    throw new Error("never stopped");
  }

  test("tries that find nothing to stop: ten at once, then one every minute, before AWS is asked anything", async () => {
    const env = setup();
    for (let tries = 0; tries < 10; tries += 1) expect(await stop(env)).toBe("NO_MOVE_TASK");
    for (let minute = 0; minute < 3; minute += 1) {
      const spent = [env.calls.length, env.assumed.length];
      for (let tries = 0; tries < 20; tries += 1) {
        const { answer, action } = await env.run("cancel-redrive");
        expect([answer.error, action.status]).toEqual([LIMIT, "pending"]);
      }
      env.clock.now += 59 * SECOND;
      expect(await stop(env)).toBe("STOP_LIMIT_REACHED");
      expect([env.calls.length, env.assumed.length]).toEqual(spent);
      env.clock.now += SECOND;
      expect(await stop(env)).toBe("NO_MOVE_TASK");
    }
  });

  test("a queue left alone has its ten tries again, and no more", async () => {
    const env = setup();
    for (let tries = 0; tries < 12; tries += 1) await stop(env);
    env.clock.now += 86_400 * SECOND;
    const codes: string[] = [];
    for (let tries = 0; tries < 12; tries += 1) codes.push(await stop(env));
    expect(codes).toEqual([...Array<string>(10).fill("NO_MOVE_TASK"), "STOP_LIMIT_REACHED", "STOP_LIMIT_REACHED"]);
  });

  test("whatever AWS refused before, and however many times, a stop waits a minute at the most", async () => {
    for (const error of [refusal("REQUEST_THROTTLED", 429), refusal(), silence()])
      for (const op of ["tags", "attributes", "sources", "moveTasks", "cancelMove"] as const) {
        const env = setup();
        env.state.tasks = [task()];
        env.state.fail[op] = () => ({ error });
        for (let tries = 0; tries < 200; tries += 1) await stop(env);
        env.state.fail[op] = undefined;
        const seconds = await waited(env);
        // A try whose cancel failed had seen the redrive: it was not counted.
        expect([op, error.code, op === "cancelMove" ? seconds === 0 : seconds <= 60]).toEqual([op, error.code, true]);
      }
  });

  test("the same without the console's role", async () => {
    let denied = true;
    const env = setup({ assumeRole: () => (denied ? Promise.reject(Object.assign(new Error("no"), { name: "AccessDenied" })) : Promise.resolve(SESSION)) });
    env.state.tasks = [task()];
    for (let tries = 0; tries < 200; tries += 1) await stop(env);
    denied = false;
    expect(await waited(env)).toBeLessThanOrEqual(60);
  });

  test("a try that sees the redrive is not counted, whatever happens to its cancel: refused, or its action cancelled meanwhile", async () => {
    let pending: string | undefined;
    const env = setup({
      platform: (fake) => ({
        // The action is cancelled on the platform while its stop looks for the redrive.
        async claimSyncAction(linkId, id) {
          if (id === pending) env.actions.set(id, { ...env.actions.get(id)!, status: "cancelled" });
          return fake.claimSyncAction(linkId, id);
        },
      }),
    });
    env.state.tasks = [task()];
    for (let tries = 0; tries < 38; tries += 1) {
      const { id, payload } = env.start("cancel-redrive");
      pending = id;
      expect((await env.sync(payload)).error?.code).toBe("CLAIM_LOST");
    }
    env.state.fail.cancelMove = throttled;
    for (let tries = 0; tries < 38; tries += 1) expect(await stop(env)).toBe("REQUEST_THROTTLED");
    env.state.fail.cancelMove = undefined;
    expect(await waited(env)).toBe(0);
  });

  test("somebody who tries every minute does not keep a stop from another person waiting", async () => {
    for (const lost of [false, true]) {
      let script: string | undefined;
      const env = setup({
        platform: (fake) => ({
          async claimSyncAction(linkId, id) {
            if (id === script) env.actions.set(id, { ...env.actions.get(id)!, status: "cancelled" });
            return fake.claimSyncAction(linkId, id);
          },
        }),
      });
      /** The script's try: it takes each turn as soon as there is one. */
      const tried = async () => {
        const { id, payload } = env.start("cancel-redrive");
        script = lost ? id : undefined;
        return (await env.sync(payload)).error?.code;
      };
      for (let tries = 0; tries < 30; tries += 1, env.clock.now += 60 * SECOND) for (let again = 0; again < 12; again += 1) await tried();
      await tried();
      const running = task();
      env.state.tasks = [running];
      let seconds = 0;
      for (; running.status === "RUNNING" && seconds < 7_200; seconds += 1, env.clock.now += SECOND) {
        await tried();
        if (running.status === "RUNNING") await stop(env);
      }
      expect([lost, running.status, seconds <= 61]).toEqual([lost, "CANCELLING", true]);
    }
  });

  test("a redrive that starts after many tries that found none is stopped within a minute, by the console or from elsewhere", async () => {
    for (const from of ["console", "elsewhere"]) {
      const env = setup();
      env.add();
      for (let tries = 0; tries < 50; tries += 1) await stop(env);
      if (from === "console") expect((await env.run("start-redrive")).answer.error).toBeUndefined();
      else env.state.tasks = [task()];
      expect(await waited(env)).toBeLessThanOrEqual(60);
    }
  });

  test("neither the counts nor a start give tries back", async () => {
    const env = setup();
    env.add();
    for (let tries = 0; tries < 10; tries += 1) await stop(env);
    env.state.tasks = [task()];
    expect((await env.run("queue-overview")).data).toBeDefined();
    env.state.tasks = [];
    env.state.fail.startMove = () => ({ error: silence() });
    expect((await env.run("start-redrive")).answer.error?.code).toBe("START_UNKNOWN");
    expect(await stop(env)).toBe("STOP_LIMIT_REACHED");
  });

  test("stops at the same time do not get past the limit", async () => {
    const env = setup();
    for (let tries = 0; tries < 8; tries += 1) await stop(env);
    const codes = await Promise.all(Array.from({ length: 8 }, () => stop(env)));
    expect(codes.filter((code) => code === "NO_MOVE_TASK").length).toBe(2);
  });

  test("a whole day of tries that see no redrive: 1,450 of them at the most, five calls each", async () => {
    const day = async (prepare: (env: Env) => void, each: (env: Env, minute: number) => void = () => {}) => {
      const env = setup();
      const start = env.now();
      prepare(env);
      for (let minute = 0; minute <= 1_440; minute += 1) {
        // The last tries are those of the day's last second.
        env.clock.now = Math.max(env.now(), start + minute * 60 * SECOND - (minute === 1_440 ? SECOND : 0));
        each(env, minute);
        for (let tries = 0; tries < (minute ? 3 : 12); tries += 1) await stop(env);
      }
      return { tries: env.assumed.length, calls: env.calls.length };
    };
    const nothing = await day(() => {});
    expect(nothing).toEqual({ tries: 1_449, calls: 1_449 * 5 });
    for (const op of ["attributes", "sources", "moveTasks"] as const) {
      const failing = await day((env) => void (env.state.fail[op] = throttled));
      expect([op, failing.tries, failing.calls <= nothing.calls]).toEqual([op, 1_449, true]);
    }
    const now = await day(() => {}, (env, minute) => void (env.state.fail.moveTasks = minute % 2 ? throttled : undefined));
    expect(now.calls).toBeLessThanOrEqual(nothing.calls);
  });

  test("SQS's client makes each of the five calls twice at the most: ten requests", async () => {
    const answers: Record<string, unknown> = {
      ListQueueTags: { Tags: { "service-id": SERVICE_ID } },
      ListDeadLetterSourceQueues: { queueUrls: [MAIN.url] },
      ListMessageMoveTasks: { Results: [] },
    };
    const asked = new Map<string, number>();
    const env = setup();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const op = (request.headers.get("x-amz-target") ?? "").replace("AmazonSQS.", "");
        const { QueueUrl = "" } = (await request.json()) as { QueueUrl?: string };
        const call = `${op} ${QueueUrl}`;
        asked.set(call, (asked.get(call) ?? 0) + 1);
        // Each one is throttled once.
        if (asked.get(call)! % 2) return Response.json({ __type: "com.amazonaws.sqs#RequestThrottled", message: "slow down" }, { status: 400, headers: { "x-amzn-requestid": "r" } });
        return Response.json(answers[op] ?? { Attributes: QueueUrl === DLQ.url ? env.state.dlq : env.state.main }, { headers: { "x-amzn-requestid": "r" } });
      },
    });
    try {
      const real = setup({ handler: { openSqs: createOpenSqs({ endpoint: server.url.origin }) } });
      expect(await stop(real)).toBe("NO_MOVE_TASK");
      expect([asked.size, [...asked.values()].reduce((sum, one) => sum + one, 0)]).toEqual([5, 10]);
    } finally {
      server.stop(true);
    }
  });
});

describe("writes", () => {
  const DAY = 86_400_000;

  test("a change created more than 7 days ago ends failed, whatever its approval took, and nothing is asked of AWS", async () => {
    for (const slug of WRITES)
      for (const created_at of [-7 * DAY - 1, undefined, "", "yesterday"]) {
        const env = setup();
        env.add();
        env.state.tasks = slug === "cancel-redrive" ? [task()] : [];
        const { answer, action } = await env.run(slug, PARAMETERS[slug], { action: { created_at: typeof created_at === "number" ? new Date(env.now() + created_at).toISOString() : created_at } });
        expect([slug, created_at, answer.error?.code, action.status, env.calls.length, env.assumed.length]).toEqual([slug, created_at, "ACTION_TOO_OLD", "failed", 0, 0]);
        expect(answer.error?.message).toContain("ask for it again");
      }
  });

  test("one of 7 days runs, and a read of any age does", async () => {
    for (const [slug, age] of [["start-redrive", 7], ["queue-overview", 90]] as const) {
      const env = setup();
      env.add();
      expect((await env.run(slug, PARAMETERS[slug], { action: { created_at: new Date(env.now() - age * DAY).toISOString() } })).answer.error).toBeUndefined();
    }
  });

  test("the date is the platform's: one in the delivery changes nothing", async () => {
    const env = setup();
    env.add();
    const { answer } = await env.run("start-redrive", {}, { action: { created_at: new Date(env.now() - 8 * DAY).toISOString() }, delivery: { created_at: new Date(env.now()).toISOString() } });
    expect(answer.error?.code).toBe("ACTION_TOO_OLD");
  });

  test("a redrive stored with a faster rate than today's ends failed, and says how fast it may be", async () => {
    for (const max_per_second of [51, 500]) {
      const env = setup();
      env.add();
      const { answer, action } = await env.run("start-redrive", { max_per_second });
      expect([answer.error, action.status, env.calls.length]).toEqual([{ code: "RATE_TOO_HIGH", message: "a redrive sends back at most 50 messages a second; ask for it again with a lower rate" }, "failed", 0]);
    }
  });

  test("a redrive takes its rate and nothing else: no count that somebody wrote", async () => {
    for (const extra of [{ messages: 3 }, { note: "about 3 messages" }]) {
      const { env } = await refused("start-redrive", "BAD_REQUEST", "failed", { }, undefined, { max_per_second: 10, ...extra });
      expect(env.calls).toEqual([]);
    }
  });

  test("off unless the installation turns them on, before AWS is asked anything", async () => {
    for (const slug of WRITES) {
      const { env, ran } = await refused(slug, "WRITES_DISABLED", "failed", { env: { SQS_CONSOLE_ALLOW_WRITES: "" } });
      expect(env.assumed).toEqual([]);
      expect(ran.action.results).toEqual({ error: ran.answer.error });
    }
  });

  test("every answer of a write, and every stored failure, is what its specification says", async () => {
    const ajv = new Ajv({ strict: false });
    for (const slug of WRITES) {
      const env = setup();
      env.add();
      if (slug === "cancel-redrive") env.state.tasks = [task()];
      const { answer, action } = await env.run(slug);
      const validate = ajv.compile(specOf(slug).results.schema);
      expect([slug, validate(answer), validate(action.results)]).toEqual([slug, true, true]);
      expect(validate({ ...answer, more: 1 })).toBe(false);
      const denied = await setup({ grants: () => false }).run(slug, PARAMETERS[slug]);
      expect([slug, Object.keys(denied.answer), Object.keys(denied.answer.error!)]).toEqual([slug, ["error"], ["code", "message"]]);
      expect(denied.action.results).toEqual(denied.answer);
    }
  });
});
