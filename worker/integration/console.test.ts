import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type Sealed, createReplyKey, openSealed } from "../src/seal";
import { type Stack, arnOf, startStack } from "./stack";

// The console's worker as a process, against ElasticMQ: what the unit tests say of a queue in
// memory is checked here against one that hides, counts and moves messages by itself. With
// WORKER_BINARY it is the compiled worker, as the image runs it.
const command = process.env.WORKER_BINARY ? resolve(process.env.WORKER_BINARY) : undefined;
if (command && !existsSync(command)) throw new Error(`${command} does not exist: run bun run build`);

let stack: Stack;
let serial = 0;
beforeAll(async () => {
  stack = await startStack({ command });
});
afterAll(() => stack?.stop());
beforeEach(() => {
  stack.queues.calls.length = 0;
  stack.queues.tamper = undefined;
});

type Json = Record<string, unknown>;
interface Ran {
  id: string;
  status: string;
  /** The stored results. */
  results: Json;
  answer: Json & { error?: { code: string; message?: string }; sealed?: Sealed };
  /** The data, opened when it was sealed. */
  data: Json;
}

/** Creates an action and executes it, as the console does. */
async function run(linkId: string, slug: string, parameters: Json = {}): Promise<Ran> {
  const post = async (path: string, body: Json) => (await (await fetch(`${stack.api.url}${path}`, { method: "POST", body: JSON.stringify(body) })).json()) as Json;
  const created = await post(`/link/${linkId}/action`, { specification_id: `as-${slug}`, parameters });
  return execute(linkId, String(created.id), slug);
}
async function execute(linkId: string, id: string, slug: string): Promise<Ran> {
  const key = createReplyKey();
  const read = ["queue-overview", "read-dead-letters"].includes(slug);
  const response = (await (await fetch(`${stack.api.url}/link/${linkId}/action/${id}/execute`, { method: "POST", body: JSON.stringify(read ? { execution_input: { reply_key: key.replyKey } } : {}) })).json()) as Json;
  const answer = response.results as Ran["answer"];
  const stored = stack.api.actions.get(id)!;
  let data: Json = answer;
  if (answer.sealed) {
    const payload = openSealed(answer.sealed, key.privateKey, id) as { ok: boolean; data?: Json; error?: Json };
    data = payload.ok ? payload.data! : { error: payload.error };
  }
  return { id, status: stored.status, results: stored.results, answer, data };
}
const messagesOf = (ran: Ran) => ran.data.messages as Array<Json & { id: string; body: string }>;
/** A queue with `bodies` in its dead-letter queue. */
async function withDead(bodies: string[], options: Parameters<Stack["addQueue"]>[1] = {}) {
  const queue = await stack.addQueue(`np-q${(serial += 1)}`, options);
  for (const body of bodies) await stack.send(queue.main, body, options.fifo ? { MessageGroupId: "g-1" } : {});
  await stack.failAll(queue.main);
  return queue;
}

describe("reading", () => {
  test("an overview says what is there, and touches no message", async () => {
    const { linkId, main, dlq } = await withDead(["a", "b", "c"]);
    const ran = await run(linkId, "queue-overview");
    expect(ran.data).toMatchObject({ queue: { name: main, visible: 0 }, dlq: { name: dlq, visible: 3, in_flight: 0, unavailable: null, sources: [main], shared: false, max_receives: 1 }, move_task: null, refusals: {} });
    expect([ran.status, ran.results, Object.keys(ran.answer)]).toEqual(["success", {}, ["sealed"]]);
    expect(stack.queues.calls.filter((call) => call.startsWith("Receive"))).toEqual([]);
  });

  test("a sample is masked, and every message is visible again when it answers", async () => {
    const { linkId, dlq, main } = await withDead(Array.from({ length: 14 }, (_, index) => JSON.stringify({ order: index, password: "hunter2" })));
    const ran = await run(linkId, "read-dead-letters", { limit: 25 });
    expect(ran.data).toMatchObject({ requested: 25, received: 14, other_sources: 0, released: true });
    expect(messagesOf(ran)[0]).toMatchObject({ source: main, masked: 1 });
    expect(messagesOf(ran).every(({ body }) => body.includes('"password":"[masked]"'))).toBe(true);
    expect(await stack.hidden(dlq)).toBe(0);
    expect((await stack.peek(dlq)).length).toBe(10);
  });

  test("a sample answers in full with large messages, within what one answer holds", async () => {
    const { linkId, dlq } = await withDead(Array.from({ length: 10 }, () => 'ñ"'.repeat(80_000)));
    const ran = await run(linkId, "read-dead-letters", { limit: 10 });
    expect([ran.answer.error, messagesOf(ran).length, await stack.hidden(dlq)]).toEqual([undefined, 10, 0]);
  });
});

describe("one message", () => {
  test("goes back with its attributes, binary ones too, and leaves the dead-letter queue", async () => {
    const queue = await stack.addQueue(`np-q${(serial += 1)}`);
    await stack.send(queue.main, "first");
    await stack.send(queue.main, "ñandú 😀", { MessageAttributes: { raw: { DataType: "Binary", BinaryValue: new Uint8Array([0, 255, 7]) }, tenant: { DataType: "String", StringValue: "t-1" } } });
    await stack.failAll(queue.main);
    const id = messagesOf(await run(queue.linkId, "read-dead-letters", { limit: 10 })).find(({ body }) => body.startsWith("ñ"))!.id;
    const ran = await run(queue.linkId, "redrive-message", { message_id: id });
    expect(ran.answer).toEqual({ message_id: id, new_message_id: expect.any(String), deleted: true });
    expect([ran.status, ran.results]).toEqual(["success", ran.answer]);
    const [back] = await stack.peek(queue.main);
    expect(back).toMatchObject({ id: ran.answer.new_message_id as string, body: "ñandú 😀", attributes: { tenant: { StringValue: "t-1" } } });
    expect([...((back!.attributes.raw as { BinaryValue: Uint8Array }).BinaryValue)]).toEqual([0, 255, 7]);
    expect((await stack.peek(queue.dlq)).map(({ body }) => body)).toEqual(["first"]);
  });

  test("two runs over one message send it once", async () => {
    const { linkId, main, dlq } = await withDead(["only"]);
    const [message] = await stack.peek(dlq);
    const rans = await Promise.all([run(linkId, "redrive-message", { message_id: message!.id }), run(linkId, "redrive-message", { message_id: message!.id })]);
    expect(rans.map(({ answer }) => answer.error?.code).sort()).toEqual(["MESSAGE_NOT_FOUND", undefined]);
    expect(rans.map(({ status }) => status).sort()).toEqual(["pending", "success"]);
    expect(stack.queues.calls.filter((call) => call === `SendMessage ${main}`)).toHaveLength(1);
  });

  test("a delete that fails after the send says so, and never sends again", async () => {
    const { linkId, main, dlq } = await withDead(["twice"]);
    const [message] = await stack.peek(dlq);
    stack.queues.tamper = (op) => (op === "DeleteMessage" ? "refuse" : undefined);
    const ran = await run(linkId, "redrive-message", { message_id: message!.id });
    expect([ran.status, ran.answer.deleted]).toEqual(["success", false]);
    expect(stack.queues.calls.filter((call) => call === `SendMessage ${main}`)).toHaveLength(1);
    expect((await stack.peek(main)).length).toBe(1);
  });

  test("a send whose answer is lost is neither repeated nor deleted", async () => {
    const { linkId, main, dlq } = await withDead(["lost"]);
    const [message] = await stack.peek(dlq);
    stack.queues.tamper = (op) => (op === "SendMessage" ? "drop" : undefined);
    const ran = await run(linkId, "redrive-message", { message_id: message!.id });
    expect([ran.status, ran.answer.error?.code, ran.results]).toEqual(["failed", "SEND_UNKNOWN", { error: ran.answer.error }]);
    expect(stack.queues.calls.filter((call) => /^(Send|Delete)Message /.test(call))).toEqual([`SendMessage ${main}`]);
    // In both queues, as the code says: here, and hidden there until its time ends.
    expect([(await stack.peek(main)).length, await stack.hidden(dlq)]).toEqual([1, 1]);
  });

  test("one that an earlier redrive sent and could not delete is marked, and not sent again", async () => {
    const { linkId, main, dlq } = await withDead(["both"]);
    const [message] = await stack.peek(dlq);
    const earlier = await run(linkId, "redrive-message", { message_id: "00000000-0000-4000-8000-000000000000" });
    Object.assign(stack.api.actions.get(earlier.id)!, { status: "success", parameters: { message_id: message!.id }, results: { message_id: message!.id, new_message_id: "n-1", deleted: false }, created_by: "u-9" });
    expect((await run(linkId, "read-dead-letters", { limit: 10 })).data).toMatchObject({ history_checked: true, messages: [{ id: message!.id, sent_before: "sent" }] });
    const ran = await run(linkId, "redrive-message", { message_id: message!.id });
    expect([ran.answer.error?.code, ran.status, await stack.hidden(dlq)]).toEqual(["ALREADY_SENT", "failed", 0]);
    expect(stack.queues.calls.filter((call) => call === `SendMessage ${main}`)).toEqual([]);
  });

  test("is deleted alone, and one that is not there leaves the action to be executed again", async () => {
    const { linkId, dlq } = await withDead(["a", "b"]);
    const [message, other] = await stack.peek(dlq);
    expect((await run(linkId, "delete-message", { message_id: message!.id })).answer).toEqual({ message_id: message!.id, deleted: true });
    const gone = await run(linkId, "delete-message", { message_id: message!.id });
    expect([gone.answer.error?.code, gone.status, gone.results]).toEqual(["MESSAGE_NOT_FOUND", "pending", {}]);
    expect(await stack.hidden(dlq)).toBe(0);
    expect((await stack.peek(dlq)).map(({ id }) => id)).toEqual([other!.id]);
  });
});

describe("all of them", () => {
  test("go back at a rate, and can be stopped on the way", async () => {
    const { linkId, dlq } = await withDead(Array.from({ length: 12 }, (_, index) => `m${index}`));
    const started = await run(linkId, "start-redrive", { max_per_second: 2 });
    expect([started.answer.approximate_to_move, started.status, started.results]).toEqual([12, "success", started.answer]);
    expect((await run(linkId, "start-redrive")).answer.error?.code).toBe("MOVE_TASK_RUNNING");
    const { data } = await run(linkId, "queue-overview");
    expect(data.move_task).toMatchObject({ status: "RUNNING", to_move: 12, max_per_second: 2 });
    const cancelled = await run(linkId, "cancel-redrive");
    expect([cancelled.status, cancelled.answer.error]).toEqual(["success", undefined]);
    expect(cancelled.answer.approximate_moved as number).toBeLessThan(12);
    await Bun.sleep(1_500);
    const left = (await run(linkId, "queue-overview")).data.dlq as { visible: number };
    expect(left.visible).toBeGreaterThan(0);
    const none = await run(linkId, "cancel-redrive");
    expect([none.answer.error?.code, none.status]).toEqual(["NO_MOVE_TASK", "failed"]);
    expect(await stack.hidden(dlq)).toBe(0);
  });

  test("all the way to the end", async () => {
    const { linkId, main } = await withDead(["a", "b", "c", "d"]);
    await run(linkId, "start-redrive", { max_per_second: 50 });
    let task: Json = {};
    for (let tries = 0; tries < 40 && task.status !== "COMPLETED"; tries += 1) {
      await Bun.sleep(250);
      task = (await run(linkId, "queue-overview")).data.move_task as Json;
    }
    expect(task).toMatchObject({ status: "COMPLETED", moved: 4 });
    expect((await stack.peek(main)).map(({ body }) => body).sort()).toEqual(["a", "b", "c", "d"]);
  });
});

describe("whose messages", () => {
  test("a dead-letter queue that does not name the queue is not opened, and nothing is received", async () => {
    for (const allow of [null, [arnOf("np-other")]]) {
      const { linkId } = await withDead(["secret"], { allow });
      const { data } = await run(linkId, "queue-overview");
      expect(data.dlq).toMatchObject({ unavailable: "DLQ_NOT_SHARED_WITH_QUEUE", visible: null });
      const ran = await run(linkId, "read-dead-letters", { limit: 10 });
      expect([ran.answer.error?.code, ran.status]).toEqual(["DLQ_NOT_SHARED_WITH_QUEUE", "pending"]);
    }
    expect(stack.queues.calls.filter((call) => call.startsWith("Receive"))).toEqual([]);
  });

  test("two queues with one dead-letter queue see their own, and move their own", async () => {
    const [one, two] = [`np-q${(serial += 1)}`, `np-q${(serial += 1)}`];
    const allow = [arnOf(one), arnOf(two)];
    const a = await stack.addQueue(one, { dlq: "np-shared-dlq", allow });
    const b = await stack.addQueue(two, { dlq: "np-shared-dlq", allow });
    await stack.send(a.main, "of-one");
    await stack.send(b.main, "of-two");
    await stack.failAll(a.main);
    await stack.failAll(b.main);
    const sample = await run(a.linkId, "read-dead-letters", { limit: 10 });
    expect([messagesOf(sample).map(({ body }) => body), sample.data.other_sources, sample.data.received]).toEqual([["of-one"], 1, 2]);
    const theirs = messagesOf(await run(b.linkId, "read-dead-letters", { limit: 10 }))[0]!.id;
    const ran = await run(a.linkId, "redrive-message", { message_id: theirs });
    expect([ran.answer.error?.code, ran.status, await stack.hidden("np-shared-dlq")]).toEqual(["MESSAGE_OF_OTHER_QUEUE", "failed", 0]);
    expect((await run(a.linkId, "start-redrive")).answer.error?.code).toBe("DLQ_SHARED");
  });

  test("a FIFO queue's messages are read in their groups; one alone is not moved", async () => {
    const { linkId, dlq } = await withDead(["1", "2"], { fifo: true });
    const sample = await run(linkId, "read-dead-letters", { limit: 10 });
    expect(messagesOf(sample).map(({ body, group_id }) => [body, group_id])).toEqual([["1", "g-1"], ["2", "g-1"]]);
    expect(await stack.hidden(dlq)).toBe(0);
    const ran = await run(linkId, "redrive-message", { message_id: messagesOf(sample)[0]!.id });
    expect([ran.answer.error?.code, ran.status]).toEqual(["FIFO_NOT_SUPPORTED", "failed"]);
  });
});

describe("what was asked of AWS", () => {
  test("nothing outside each session's own policy, and nothing of a message in the log", () => {
    // Every test above ran through it.
    expect(stack.queues.denied).toEqual([]);
    const log = stack.log.join("");
    expect(log).toContain("[queue-console]");
    expect(log).not.toMatch(/hunter2|ñandú|of-one|secret|np-q\d|ASIA|token-of|sealed/);
  });
});
