/**
 * Receiving from the dead-letter queue: a sample to look at, or one message by its id. SQS has no way
 * to look without receiving, so both hide messages for a moment and show them again before the action
 * ends. Nothing is kept between actions: a message is known by its id, and found again each time.
 */
import type { MessageAttributeValue } from "@aws-sdk/client-sqs";
import { parseQueueArn } from "./arn";
import type { Meter } from "./budget";
import type { ShownAttribute, ShownMessage } from "./fit";
import { MASK_MS, MaskTimeout, type Masked, type SensitiveWords, maskName, maskText } from "./masking";
import { CommandError } from "./protocol";
import { type Dlq, depthOf } from "./queue";
import { BATCH, type ReceivedMessage, type Sqs, attributeBytes } from "./sqs";

const MIB = 1024 * 1024;

export const SAMPLE_HIDDEN_SECONDS = 30;
export const SAMPLE_MS = 6_000;
export const SAMPLE_BYTES = 16 * MIB;

export const SEARCH_HIDDEN_SECONDS = 60;
export const SEARCH_MS = 8_000;
export const SEARCH_MESSAGES = 1_000;
export const SEARCH_BYTES = 64 * MIB;

/** What is shown of a trace header, which SQS lets grow past its format. */
const TRACE_CHARS = 512;

/** What a sample keeps of its time to show the messages again, mask them and close the action. */
export const SAMPLE_AFTER_MS = 4_000;
/** The longest a whole sample's masking takes, whatever each message is allowed: it runs with nothing else in the process. */
export const SAMPLE_MASK_MS = 2_000;

/** How much one receive loop may take. */
interface Limits {
  hiddenSeconds: number;
  messages: number;
  bytes: number;
  ms: number;
}

/**
 * Receives until a limit, an empty answer, or `each` says it is done. Every handle ends up in `handles`,
 * whatever happens. `sure` is false when a receive failed: what it hid, if anything, nobody can show again.
 */
async function receive(sqs: Sqs, { queue }: Dlq, meter: Meter, limits: Limits, handles: string[], now: () => number, each: (message: ReceivedMessage) => boolean): Promise<{ looked: number; sure: boolean; error?: unknown }> {
  const until = now() + limits.ms;
  let looked = 0;
  let bytes = 0;
  while (looked < limits.messages && bytes < limits.bytes && now() < until && !meter.exhausted()) {
    let messages: ReceivedMessage[];
    try {
      messages = await sqs.receive(queue, Math.min(BATCH, limits.messages - looked), limits.hiddenSeconds);
    } catch (error) {
      return { looked, sure: (error as { clear?: boolean }).clear === true, error };
    }
    if (!messages.length) break;
    looked += messages.length;
    let done = false;
    for (const message of messages) {
      bytes += message.bytes;
      handles.push(message.handle);
      done = each(message) || done;
    }
    if (done) break;
  }
  return { looked, sure: true };
}

export interface Sample {
  messages: ShownMessage[];
  requested: number;
  received: number;
  other_sources: number;
  released: boolean;
  hidden_seconds: number;
  shows_bodies: boolean;
}

export interface SampleOptions {
  mainArn: string;
  limit: number;
  showBodies: boolean;
  sensitive: SensitiveWords;
  /** When the answer has to be on its way. */
  answerBy?: number;
  now?: () => number;
}

/** Whether a message failed in the action's own queue. One with no source was sent here by hand: it is nobody's when several queues share this one. */
const isOwn = ({ system }: ReceivedMessage, mainArn: string, { shared }: Dlq): boolean => (system.DeadLetterQueueSourceArn ? system.DeadLetterQueueSourceArn === mainArn : !shared);

/** A sample of the dead-letter queue, masked; everything it hid is visible again before it returns. */
export async function readSample(sqs: Sqs, dlq: Dlq, meter: Meter, { mainArn, limit, showBodies, sensitive, answerBy = Infinity, now = Date.now }: SampleOptions): Promise<Sample> {
  const handles: string[] = [];
  const own = new Map<string, ReceivedMessage>();
  let others = 0;
  const { looked, sure, error } = await receive(sqs, dlq, meter, { hiddenSeconds: SAMPLE_HIDDEN_SECONDS, messages: limit, bytes: SAMPLE_BYTES, ms: Math.min(SAMPLE_MS, answerBy - now() - SAMPLE_AFTER_MS) }, handles, now, (message) => {
    if (isOwn(message, mainArn, dlq)) own.set(message.id, message);
    else others += 1;
    return false;
  });
  const failed = await sqs.release(dlq.queue, handles);
  // A receive that failed after others answered: what they brought is still a sample.
  if (error && !looked) throw error;
  const messages: ShownMessage[] = [];
  const budget = { left: SAMPLE_MASK_MS };
  for (const message of own.values()) {
    messages.push(show(message, showBodies, sensitive, budget));
    // Other actions run between one message and the next.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { messages, requested: limit, received: looked, other_sources: others, released: sure && failed === 0, hidden_seconds: SAMPLE_HIDDEN_SECONDS, shows_bodies: showBodies };
}

const time = (value: string | undefined): string | null => {
  const date = new Date(Number(value));
  return value && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
};

/** A message as the console shows it: masked, and without what is nobody's to see (its handle, its sender). */
function show({ id, body, attributes, system }: ReceivedMessage, showBodies: boolean, sensitive: SensitiveWords, budget: { left: number }): ShownMessage {
  const started = performance.now();
  const until = started + Math.min(MASK_MS, Math.max(0, budget.left));
  let masked = 0;
  /** The text masked, or null when the message's time ran out. */
  const mask: Mask = (text, how = maskText) => {
    try {
      const result = how(text, { sensitive, until });
      masked += result.masked;
      return result;
    } catch (error) {
      if (error instanceof MaskTimeout) return null;
      throw error;
    }
  };
  // The small texts first, so that a long body does not take their time.
  const label = (text: string | undefined) => (text ? (mask(text)?.value ?? NOT_IN_TIME) : null);
  const trace = label(system.AWSTraceHeader?.slice(0, TRACE_CHARS));
  const group = label(system.MessageGroupId);
  const deduplication = label(system.MessageDeduplicationId);
  const shown: ShownAttribute[] = Object.entries(attributes).map(([name, value]) => attribute(name, value, showBodies, sensitive, mask, () => (masked += 1)));
  const text = showBodies ? mask(body) : null;
  const shownBody = text && !text.hidden ? text.value : null;
  budget.left -= performance.now() - started;
  return {
    id,
    body: shownBody,
    body_omitted: !showBodies ? "bodies_disabled" : text === null ? "not_masked_in_time" : text.hidden ? "sensitive_text" : null,
    bytes: Buffer.byteLength(body, "utf8"),
    truncated: false,
    masked,
    attributes: shown,
    attributes_omitted: 0,
    trace_header: trace,
    sent_at: time(system.SentTimestamp),
    first_received_at: time(system.ApproximateFirstReceiveTimestamp),
    receive_count: Number(system.ApproximateReceiveCount ?? 0) || 0,
    source: parseQueueArn(system.DeadLetterQueueSourceArn)?.name ?? null,
    group_id: group,
    deduplication_id: deduplication,
    sequence_number: system.SequenceNumber ?? null,
    sent_before: null,
  };
}

const NOT_IN_TIME = "[not masked in time]";
type Mask = (text: string, how?: typeof maskText) => Masked | null;

function attribute(name: string, value: MessageAttributeValue, showValues: boolean, sensitive: SensitiveWords, mask: Mask, mark: () => void): ShownAttribute {
  const bytes = attributeBytes("", { DataType: undefined, StringValue: value.StringValue, BinaryValue: value.BinaryValue });
  const shown = { name: mask(name, maskName)?.value ?? NOT_IN_TIME, type: mask(value.DataType ?? "String", maskName)?.value ?? NOT_IN_TIME, bytes, truncated: false };
  // Binary values are never shown: their type and size only.
  if (!showValues || value.StringValue === undefined) return { ...shown, value: null };
  if (value.StringValue && sensitive.inName(name)) {
    mark();
    return { ...shown, value: "[masked]" };
  }
  return { ...shown, value: mask(value.StringValue)?.value ?? NOT_IN_TIME };
}

/**
 * One message by its id, hidden for SEARCH_HIDDEN_SECONDS. The others stay hidden until the search ends,
 * or SQS would bring them again; then they are shown at once. While one run holds the message, another does not find it.
 * `onRelease` gets what is still being shown again, to wait for before the action ends.
 */
export async function findMessage(sqs: Sqs, dlq: Dlq, meter: Meter, mainArn: string, messageId: string, onRelease: (work: Promise<unknown>) => void, now: () => number = Date.now): Promise<ReceivedMessage> {
  const handles: string[] = [];
  let found: ReceivedMessage | undefined;
  const { looked, error } = await receive(sqs, dlq, meter, { hiddenSeconds: SEARCH_HIDDEN_SECONDS, messages: SEARCH_MESSAGES, bytes: SEARCH_BYTES, ms: SEARCH_MS }, handles, now, (message) => {
    if (message.id !== messageId) return false;
    found = message;
    return true;
  });
  const keep = found;
  const mine = keep && isOwn(keep, mainArn, dlq);
  onRelease(sqs.release(dlq.queue, handles.filter((handle) => !mine || handle !== keep.handle)));
  if (keep && !mine) throw new CommandError("the message failed in another queue that shares this dead-letter queue", 403, "MESSAGE_OF_OTHER_QUEUE");
  if (keep) return keep;
  if (error) throw error;
  if (meter.exhausted()) meter.check();
  throw new CommandError(`the message did not show up: ${looked} messages were looked at, and the dead-letter queue holds about ${depthOf(dlq.attributes)}`, 404, "MESSAGE_NOT_FOUND");
}
