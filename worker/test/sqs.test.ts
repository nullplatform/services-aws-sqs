import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Meter, createBudget } from "../src/budget";
import { SqsError, createOpenSqs, sqsErrorOf } from "../src/sqs";
import { DLQ, MAIN, SESSION } from "./support";

// SQS's JSON protocol, answered here: what the worker sends, and what it makes of each answer.
type Reply = { status?: number; body?: unknown; type?: string; delay?: number };
let requests: Array<{ op: string; body: Record<string, unknown>; host: string | null; path: string }> = [];
let reply: (op: string, count: number) => Reply = () => ({});
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const op = (request.headers.get("x-amz-target") ?? "").replace("AmazonSQS.", "");
    requests.push({ op, body: (await request.json()) as Record<string, unknown>, host: request.headers.get("host"), path: new URL(request.url).pathname });
    const { status = 200, body = {}, type, delay = 0 } = reply(op, requests.length);
    if (delay) await Bun.sleep(delay);
    return Response.json(type ? { __type: `com.amazonaws.sqs#${type}`, message: "User: arn:aws:sts::123456789012:assumed-role/x is not authorized" } : body, { status, headers: { "x-amzn-requestid": "req-1", ...(type ? { "x-amzn-query-error": `${type};Sender` } : {}) } });
  },
});
afterAll(() => server.stop(true));

let meter: Meter;
const open = (callMs = 300) => {
  meter = new Meter(createBudget(1_000), MAIN.arn, "redrive-message");
  return createOpenSqs({ endpoint: server.url.origin, callMs })(MAIN, SESSION, meter);
};
/** What the SDK checks an answer with. */
const md5 = (text: string) => new Bun.CryptoHasher("md5").update(text).digest("hex");
const caught = async (work: Promise<unknown>) => work.then(() => undefined, (error: SqsError) => ({ code: error.code, clear: error.clear, message: error.message }));
const message = { id: "m-1", handle: "h-1", body: "b", attributes: {}, system: {}, bytes: 1 };

beforeEach(() => {
  requests = [];
  reply = () => ({});
});

describe("what is sent", () => {
  test("to the endpoint, never to the host of the queue's URL, and without the SDK's own retries", async () => {
    await open().attributes(MAIN);
    expect(requests).toEqual([{ op: "GetQueueAttributes", body: { QueueUrl: MAIN.url, AttributeNames: ["All"] }, host: server.url.host, path: "/" }]);
    expect([meter.calls, meter.requests, meter.lastRequestId]).toEqual([1, 1, "req-1"]);
  });

  test("a redrive always carries its rate, and names no destination", async () => {
    await open().startMove(DLQ, 10);
    expect(requests[0]!.body).toEqual({ SourceArn: DLQ.arn, MaxNumberOfMessagesPerSecond: 10 });
  });

  test("a message goes back with its attributes, group and trace, binary ones intact", async () => {
    reply = () => ({ body: { MessageId: "n-1", MD5OfMessageBody: md5("b") } });
    await open().send(MAIN, { ...message, attributes: { raw: { DataType: "Binary", BinaryValue: new Uint8Array([0, 255, 1]) }, n: { DataType: "Number.int", StringValue: "5" } }, system: { MessageGroupId: "g", AWSTraceHeader: "Root=1-a", SenderId: "x" } });
    expect(requests[0]!.body).toEqual({ QueueUrl: MAIN.url, MessageBody: "b", MessageAttributes: { raw: { DataType: "Binary", BinaryValue: "AP8B" }, n: { DataType: "Number.int", StringValue: "5" } }, MessageGroupId: "g", MessageSystemAttributes: { AWSTraceHeader: { DataType: "String", StringValue: "Root=1-a" } } });
  });

  test("a receive hides for the time it is asked, and polls long", async () => {
    await open().receive(DLQ, 50, 30);
    expect(requests[0]!.body).toMatchObject({ MaxNumberOfMessages: 10, VisibilityTimeout: 30, WaitTimeSeconds: 1 });
  });
});

describe("what may be tried twice", () => {
  test("reads, releases and deletes; never a receive, a send or a start", async () => {
    reply = () => ({ status: 500, type: "InternalFailure" });
    const sqs = open();
    for (const [name, work, tries] of [
      ["attributes", () => sqs.attributes(MAIN), 2],
      ["delete", () => sqs.remove(DLQ, "h"), 2],
      ["cancel", () => sqs.cancelMove("t"), 2],
      ["receive", () => sqs.receive(DLQ, 10, 30), 1],
      ["send", () => sqs.send(MAIN, message), 1],
      ["start", () => sqs.startMove(DLQ, 10), 1],
    ] as Array<[string, () => Promise<unknown>, number]>) {
      requests = [];
      expect([name, await caught(work())]).toEqual([name, { code: "SQS_UNREACHABLE", clear: false, message: "SQS did not answer" }]);
      expect([name, requests.length]).toEqual([name, tries]);
    }
  });

  test("a refusal is not tried again, but for a limit of requests", async () => {
    reply = () => ({ status: 400, type: "AccessDeniedException" });
    expect(await caught(open().attributes(MAIN))).toMatchObject({ code: "ACCESS_DENIED", clear: true });
    expect(requests).toHaveLength(1);
    reply = (_op, count) => (count === 2 ? { status: 400, type: "RequestThrottled" } : { body: { Attributes: { A: "1" } } });
    expect(await open().attributes(MAIN)).toEqual({ A: "1" });
  });

  test("no answer in time is an answer nobody knows", async () => {
    reply = () => ({ delay: 400, body: { MessageId: "late" } });
    expect(await caught(open(50).send(MAIN, message))).toMatchObject({ code: "SQS_UNREACHABLE", clear: false });
    reply = () => ({ body: {} });
    // Nor does one that names no message, or whose body is not the one sent.
    expect(await caught(open().send(MAIN, message))).toMatchObject({ code: "SQS_UNREACHABLE", clear: false });
    reply = () => ({ body: { MessageId: "n", MD5OfMessageBody: md5("other") } });
    expect(await caught(open().send(MAIN, message))).toMatchObject({ code: "SQS_UNREACHABLE", clear: false });
  });
});

describe("errors", () => {
  test("a code and the worker's words: AWS's own never", () => {
    const of = (name: string, httpStatusCode: number, text = "") => sqsErrorOf(Object.assign(new Error(text || "arn:aws:sts::1:assumed-role/x"), { name, $metadata: { httpStatusCode } }));
    const cases: Array<[string, number, string, boolean]> = [
      ["AccessDenied", 403, "ACCESS_DENIED", true],
      ["AccessDeniedException", 400, "ACCESS_DENIED", true],
      ["KmsAccessDenied", 400, "KMS_ACCESS_DENIED", true],
      ["AWS.SimpleQueueService.NonExistentQueue", 400, "QUEUE_DOES_NOT_EXIST", true],
      ["QueueDoesNotExist", 400, "QUEUE_DOES_NOT_EXIST", true],
      ["ThrottlingException", 400, "REQUEST_THROTTLED", true],
      ["KmsDisabled", 400, "KMS_DISABLED", true],
      ["ServiceUnavailable", 503, "SQS_UNREACHABLE", false],
      ["RequestTimeout", 408, "SQS_UNREACHABLE", false],
      ["TimeoutError", 0, "SQS_UNREACHABLE", false],
    ];
    for (const [name, status, code, clear] of cases) {
      const error = of(name, status);
      expect([name, error.code, error.clear]).toEqual([name, code, clear]);
      expect(error.message).not.toContain("arn:");
    }
    expect(of("InvalidParameterValue", 400, "One or more parameters are invalid. Reason: Message must be shorter than 1024 bytes.").code).toBe("MESSAGE_TOO_LARGE");
  });
});

describe("what it counts", () => {
  test("64 KB of messages as one request, in and out, and every try", async () => {
    const body = "x".repeat(200_000);
    reply = (op) => (op === "ReceiveMessage" ? { body: { Messages: [{ MessageId: "m", ReceiptHandle: "h", Body: body, MD5OfBody: md5(body) }] } } : { body: { MessageId: "n", MD5OfMessageBody: md5(body) } });
    const sqs = open();
    const [received] = await sqs.receive(DLQ, 10, 30);
    expect(received!.bytes).toBe(200_000);
    expect([meter.calls, meter.requests]).toEqual([1, 4]);
    await sqs.send(MAIN, received!);
    expect([meter.calls, meter.requests]).toEqual([2, 8]);
    reply = () => ({ status: 500, type: "InternalFailure" });
    await caught(sqs.attributes(MAIN));
    expect([meter.calls, meter.requests]).toEqual([4, 10]);
  });

  test("a queue's day is its own, and starts again at midnight UTC", () => {
    let now = Date.parse("2026-06-01T23:59:00Z");
    const budget = createBudget(100, () => now);
    budget.spend("a", "queue-overview", 101);
    expect([budget.left("a", "start-redrive"), budget.left("b", "start-redrive")]).toEqual([0, 95]);
    now += 60_000;
    expect([budget.left("a", "start-redrive"), budget.left("a", "queue-overview"), budget.left("a", "read-dead-letters")]).toEqual([95, 85, 75]);
  });
});

describe("a release", () => {
  test("ten by ten; one that is visible already is not a failure, and one that fails is counted", async () => {
    reply = (_op, count) => (count === 1 ? { body: { Failed: [{ Id: "0", Code: "AWS.SimpleQueueService.MessageNotInflight" }, { Id: "1", Code: "InternalError" }] } } : { status: 400, type: "AccessDenied" });
    expect(await open().release(DLQ, Array.from({ length: 12 }, (_, index) => `h${index}`))).toBe(3);
    expect(requests.map(({ body }) => (body.Entries as unknown[]).length)).toEqual([10, 2]);
    requests = [];
    expect(await open().release(DLQ, [])).toBe(0);
    expect(requests).toEqual([]);
  });
});
