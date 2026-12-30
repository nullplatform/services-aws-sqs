/**
 * The only module that talks to SQS, always with the credentials of one action's role session and only
 * to SQS's own address. One client per action, never cached. The SDK retries nothing: this module
 * decides what may be tried twice, and tells an answer SQS refused (nothing happened) from one that
 * never came (it may have happened).
 *
 * An error of SQS, KMS or the network is turned into a code and the worker's own words here: AWS's
 * messages can quote ARNs and identities, and go nowhere.
 */
import {
  CancelMessageMoveTaskCommand,
  ChangeMessageVisibilityBatchCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ListDeadLetterSourceQueuesCommand,
  ListMessageMoveTasksCommand,
  ListQueueTagsCommand,
  type Message,
  type MessageAttributeValue,
  ReceiveMessageCommand,
  SQSClient,
  SendMessageCommand,
  StartMessageMoveTaskCommand,
} from "@aws-sdk/client-sqs";
import { type QueueRef, sqsEndpoint } from "./arn";
import type { Meter } from "./budget";
import { CommandError } from "./protocol";
import type { SessionCredentials } from "./role";

/** How long one try of a call may take. */
export const CALL_MS = 3_000;
/** Long polling: a short poll asks some of SQS's servers only, and can answer empty with messages there. */
export const WAIT_SECONDS = 1;
/** The most messages one receive, and one batch, holds. */
export const BATCH = 10;
const RETRY_PAUSE_MS = 100;

/** A call to AWS that failed. `clear`: AWS refused it, so nothing happened; otherwise nobody knows. */
export class SqsError extends CommandError {
  constructor(message: string, status: number, code: string, readonly clear: boolean) {
    super(message, status, code);
    this.name = "SqsError";
  }
}

const WORDS: Record<string, [status: number, message: string]> = {
  ACCESS_DENIED: [403, "AWS does not let the console's role do this on the queue"],
  KMS_ACCESS_DENIED: [403, "the console's role may not use the KMS key of the queue; the key's policy, or the role's kms_key_arns, must allow it"],
  QUEUE_DOES_NOT_EXIST: [404, "SQS has no such queue"],
  REQUEST_THROTTLED: [429, "AWS is limiting the requests of the account; try again in a moment"],
  MESSAGE_TOO_LARGE: [413, "the message is larger than what the queue takes now"],
  SQS_UNREACHABLE: [502, "SQS did not answer"],
};

const NAMES: Array<[RegExp, string]> = [
  [/kms.*(access|denied)/i, "KMS_ACCESS_DENIED"],
  [/^AccessDenied/i, "ACCESS_DENIED"],
  [/NonExistentQueue|QueueDoesNotExist/i, "QUEUE_DOES_NOT_EXIST"],
  [/throttl|TooManyRequests/i, "REQUEST_THROTTLED"],
];

/** An AWS error's name in the form of a code: `KmsDisabled`, `AWS.SimpleQueueService.X` are `KMS_DISABLED`, `X`. */
const codeOfName = (name: string): string =>
  name
    .replace(/^.*\./, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^[^A-Z]+/, "")
    .slice(0, 64);

/** What an error of the SDK means. */
export function sqsErrorOf(error: unknown): SqsError {
  if (error instanceof SqsError) return error;
  const { name = "", message = "", $metadata } = (error ?? {}) as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const http = $metadata?.httpStatusCode ?? 0;
  // Only a 4xx says that AWS looked at the request and did nothing. A 5xx, a timeout, a broken answer do not.
  const clear = http >= 400 && http < 500 && http !== 408;
  if (!clear) return new SqsError(WORDS.SQS_UNREACHABLE![1], 502, "SQS_UNREACHABLE", false);
  const code = NAMES.find(([pattern]) => pattern.test(name))?.[1] ?? (/must be shorter than/i.test(message) ? "MESSAGE_TOO_LARGE" : codeOfName(name) || "SQS_REFUSED");
  const [status, words] = WORDS[code] ?? [http, "SQS refused the request"];
  return new SqsError(words, status, code, true);
}

export interface ReceivedMessage {
  id: string;
  handle: string;
  body: string;
  attributes: Record<string, MessageAttributeValue>;
  system: Record<string, string>;
  /** The body and its attributes, in bytes: what SQS counts as the message's size. */
  bytes: number;
}

export interface MoveTask {
  /** SQS's handle of a running task; it never leaves the worker. */
  handle?: string;
  status: string;
  moved: number;
  toMove: number | null;
  rate: number | null;
  startedAt: number;
  failureReason: string | null;
}

export interface Sqs {
  attributes(queue: QueueRef): Promise<Record<string, string>>;
  tags(queue: QueueRef): Promise<Record<string, string>>;
  /** The names of the queues whose dead-letter queue this is; `more` when there are others SQS did not list. */
  sources(queue: QueueRef): Promise<{ names: string[]; more: boolean }>;
  /** One receive: it hides what it returns for `hiddenSeconds`, and is never tried twice, since a lost answer hides messages too. */
  receive(queue: QueueRef, max: number, hiddenSeconds: number): Promise<ReceivedMessage[]>;
  /** Shows hidden messages again; answers how many could not be. */
  release(queue: QueueRef, handles: string[]): Promise<number>;
  /** Sends a received message as it came; one try. Answers its new id. */
  send(queue: QueueRef, message: ReceivedMessage): Promise<string>;
  remove(queue: QueueRef, handle: string): Promise<void>;
  moveTasks(queue: QueueRef): Promise<MoveTask[]>;
  /** Starts sending every message back to its source queue; one try. */
  startMove(queue: QueueRef, rate: number): Promise<void>;
  /** Stops a move task; answers about how many messages it had moved. */
  cancelMove(handle: string): Promise<number>;
}

export type OpenSqs = (region: Pick<QueueRef, "region" | "partition">, credentials: SessionCredentials, meter: Meter) => Sqs;

const size = (text: string | undefined): number => (text ? Buffer.byteLength(text, "utf8") : 0);

/** A message attribute's size as SQS counts it: its name, its type and its value. */
export const attributeBytes = (name: string, { DataType, StringValue, BinaryValue }: MessageAttributeValue): number => size(name) + size(DataType) + size(StringValue) + (BinaryValue?.byteLength ?? 0);

function received(message: Message): ReceivedMessage | undefined {
  const { MessageId: id, ReceiptHandle: handle, Body: body = "", MessageAttributes: attributes = {}, Attributes: system = {} } = message;
  if (!id || !handle) return undefined;
  const bytes = size(body) + Object.entries(attributes).reduce((sum, [name, value]) => sum + attributeBytes(name, value), 0);
  return { id, handle, body, attributes, system: system as Record<string, string>, bytes };
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `work` with a signal that aborts at `ms`, and an end at `ms` even when the abort is not heard. */
async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("no answer in time"));
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Opens SQS for one action. `endpoint` is the tests' stand-in; without it, SQS's own address, whatever the environment says. */
export function createOpenSqs({ endpoint, callMs = CALL_MS }: { endpoint?: string; callMs?: number } = {}): OpenSqs {
  return (place, credentials, meter) => {
    const client = new SQSClient({
      region: place.region,
      credentials,
      endpoint: endpoint ?? sqsEndpoint(place),
      // By default the SDK sends a request to the host of its QueueUrl.
      useQueueUrlAsEndpoint: false,
      useFipsEndpoint: false,
      useDualstackEndpoint: false,
      maxAttempts: 1,
      // No SDK logger: it would write requests and answers.
      logger: undefined,
    });

    /** A call, counted. It is tried again only when `tries` allows it and SQS did not refuse it for good. */
    async function call<T extends { $metadata: { requestId?: string } }>(send: (options: { abortSignal: AbortSignal }) => Promise<T>, { tries = 2, bytes = 0, ms = callMs } = {}): Promise<T> {
      for (let attempt = 1; ; attempt += 1) {
        meter.count(bytes);
        try {
          const answer = await within(ms, (abortSignal) => send({ abortSignal }));
          meter.lastRequestId = answer.$metadata.requestId;
          return answer;
        } catch (cause) {
          meter.lastRequestId = (cause as { $metadata?: { requestId?: string } })?.$metadata?.requestId ?? meter.lastRequestId;
          const error = sqsErrorOf(cause);
          if (attempt >= tries || (error.clear && error.code !== "REQUEST_THROTTLED")) throw error;
          await wait(RETRY_PAUSE_MS);
        }
      }
    }

    return {
      attributes: async ({ url }) => (await call((o) => client.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["All"] }), o))).Attributes ?? {},
      tags: async ({ url }) => (await call((o) => client.send(new ListQueueTagsCommand({ QueueUrl: url }), o))).Tags ?? {},
      sources: async ({ url }) => {
        const answer = await call((o) => client.send(new ListDeadLetterSourceQueuesCommand({ QueueUrl: url, MaxResults: 1000 }), o));
        // A dead-letter queue and its sources share account and region: the name tells them apart.
        const names = (answer.queueUrls ?? []).map((source) => source.replace(/\/+$/, "").split("/").at(-1)!);
        return { names, more: Boolean(answer.NextToken) };
      },
      receive: async ({ url }, max, hiddenSeconds) => {
        const input = { QueueUrl: url, MaxNumberOfMessages: Math.min(max, BATCH), VisibilityTimeout: hiddenSeconds, WaitTimeSeconds: WAIT_SECONDS, MessageAttributeNames: ["All"], MessageSystemAttributeNames: ["All" as const] };
        const answer = await call((o) => client.send(new ReceiveMessageCommand(input), o), { tries: 1, ms: callMs + WAIT_SECONDS * 1000 });
        const messages = (answer.Messages ?? []).flatMap((message) => received(message) ?? []);
        meter.countAnswer(messages.reduce((sum, { bytes }) => sum + bytes, 0));
        return messages;
      },
      release: async ({ url }, handles) => {
        const batches: string[][] = [];
        for (let start = 0; start < handles.length; start += BATCH) batches.push(handles.slice(start, start + BATCH));
        const release = async (batch: string[]): Promise<number> => {
          try {
            const Entries = batch.map((ReceiptHandle, index) => ({ Id: String(index), ReceiptHandle, VisibilityTimeout: 0 }));
            const answer = await call((o) => client.send(new ChangeMessageVisibilityBatchCommand({ QueueUrl: url, Entries }), o));
            // One that is no longer in flight is visible already.
            return (answer.Failed ?? []).filter(({ Code }) => !/NotInflight/i.test(Code ?? "")).length;
          } catch {
            return batch.length;
          }
        };
        let failed = 0;
        // Ten at a time: a search can hold a thousand.
        for (let start = 0; start < batches.length; start += 10) failed += (await Promise.all(batches.slice(start, start + 10).map(release))).reduce((sum, count) => sum + count, 0);
        return failed;
      },
      send: async ({ url }, { body, attributes, system, bytes }) => {
        const MessageAttributes = Object.fromEntries(Object.entries(attributes).map(([name, { DataType, StringValue, BinaryValue }]) => [name, { DataType, ...(BinaryValue === undefined ? { StringValue } : { BinaryValue }) }]));
        const answer = await call(
          (o) =>
            client.send(
              new SendMessageCommand({
                QueueUrl: url,
                MessageBody: body,
                ...(Object.keys(MessageAttributes).length ? { MessageAttributes } : {}),
                ...(system.MessageGroupId ? { MessageGroupId: system.MessageGroupId } : {}),
                ...(system.AWSTraceHeader ? { MessageSystemAttributes: { AWSTraceHeader: { DataType: "String", StringValue: system.AWSTraceHeader } } } : {}),
              }),
              o,
            ),
          { tries: 1, bytes },
        );
        // An answer without an id confirms nothing.
        if (!answer.MessageId) throw new SqsError(WORDS.SQS_UNREACHABLE![1], 502, "SQS_UNREACHABLE", false);
        return answer.MessageId;
      },
      remove: async ({ url }, handle) => void (await call((o) => client.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: handle }), o))),
      moveTasks: async ({ arn }) => {
        const answer = await call((o) => client.send(new ListMessageMoveTasksCommand({ SourceArn: arn, MaxResults: 10 }), o));
        return (answer.Results ?? [])
          .map((task) => ({
            handle: task.TaskHandle,
            status: task.Status ?? "UNKNOWN",
            moved: task.ApproximateNumberOfMessagesMoved ?? 0,
            toMove: task.ApproximateNumberOfMessagesToMove ?? null,
            rate: task.MaxNumberOfMessagesPerSecond ?? null,
            startedAt: task.StartedTimestamp ?? 0,
            failureReason: task.FailureReason ?? null,
          }))
          .sort((a, b) => b.startedAt - a.startedAt);
      },
      startMove: async ({ arn }, rate) => void (await call((o) => client.send(new StartMessageMoveTaskCommand({ SourceArn: arn, MaxNumberOfMessagesPerSecond: rate }), o), { tries: 1 })),
      cancelMove: async (handle) => (await call((o) => client.send(new CancelMessageMoveTaskCommand({ TaskHandle: handle }), o))).ApproximateNumberOfMessagesMoved ?? 0,
    };
  };
}
