/**
 * The six actions of the queue console, each in two steps. `before` runs while the action is still
 * `pending`: it opens the queue, checks everything that can be checked and finds the message, so that
 * a run that cannot go on leaves the action ready to be executed again. `run` does the work, once the
 * action is claimed. syncAction.ts calls them.
 */
import type { Meter } from "./budget";
import { parseQueueArn } from "./arn";
import { SEALED_MAX_BYTES } from "./seal";
import { fit } from "./fit";
import type { Sent } from "./history";
import type { SensitiveWords } from "./masking";
import { type Command, CommandError, DEFAULT_RATE, MAX_RATE, WRITE_ACTIONS } from "./protocol";
import { type Attributes, type Dlq, type Place, depthOf, numberOf, openDlq, openMain, redriveOf } from "./queue";
import { findMessage, readSample } from "./sample";
import type { ConsoleSettings } from "./settings";
import { type MoveTask, type ReceivedMessage, type Sqs, SqsError } from "./sqs";

/** Longest one action waits for another that is receiving from the same dead-letter queue. */
export const TURN_MS = 3_000;
const DAY_MS = 86_400_000;
/** The longest SQS lets a redrive run. */
const TASK_MS = 36 * 3_600_000;

/** The longest a sample waits to know what was sent before, and what it keeps of its time to answer. */
const HISTORY_MS = 2_000;
const ANSWER_MS = 1_500;

/** What an action runs with. */
export interface ActionContext {
  sqs: Sqs;
  place: Place;
  /** SQS with a session for this action on another place: the main queue and a dead-letter queue the service does not name. */
  reach(place: Place): Promise<Sqs>;
  /** What the link's earlier redrives say of the messages sent since `since`, by message id. */
  earlierSends(since: number, ms?: number): Promise<Map<string, Sent>>;
  meter: Meter;
  settings: Pick<ConsoleSettings, "allowWrites" | "showBodies" | "redriveMaxMessages">;
  sensitive: SensitiveWords;
  /** Whether the person who asked may change the link (`service:link:write`). */
  mayWrite: boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** When the answer has to be on its way. */
  answerBy: number;
  /** Work to do, or to wait for, before the action ends, however it ends. */
  onExit(work: () => Promise<unknown>): void;
  /** This process's turn on a dead-letter queue: two runs receiving at once would hide messages from each other. */
  turn(queueArn: string): Promise<void>;
}

/** What an action does once it is claimed: its answer. */
export type Run = () => Promise<Record<string, unknown>>;

/** The refusals that no later execution would change: the action is claimed and ends `failed`. */
export const FINAL_REFUSALS: ReadonlySet<string> = new Set(["DLQ_SHARED", "FIFO_NOT_SUPPORTED", "WRITES_DISABLED", "LINK_ACCESS_DENIED", "MESSAGE_OF_OTHER_QUEUE", "MESSAGE_TOO_LARGE", "ALREADY_SENT", "NO_MOVE_TASK"]);

/** What is refused before AWS is asked anything. */
export function checkCommand({ action }: Command, { settings, place }: Pick<ActionContext, "settings" | "place">): void {
  if (WRITE_ACTIONS.has(action) && !settings.allowWrites) throw new CommandError("changes are turned off in this installation (SQS_CONSOLE_ALLOW_WRITES)", 405, "WRITES_DISABLED");
  if ((action === "redrive-message" || action === "delete-message") && place.main.fifo) throw new CommandError("one message of a FIFO queue is not sent back or deleted: it would break the order of its group", 405, "FIFO_NOT_SUPPORTED");
}

export async function before(command: Command, context: ActionContext): Promise<Run> {
  const { sqs, place, meter } = context;
  const attributes = await openMain(sqs, place);
  switch (command.action) {
    case "queue-overview":
      return () => overview(context, attributes);
    case "read-dead-letters": {
      const dlq = await openDlq(sqs, place, attributes);
      await context.turn(dlq.queue.arn);
      return async () => {
        const sample = await readSample(sqs, dlq, meter, { mainArn: place.main.arn, limit: command.limit, showBodies: context.settings.showBodies, sensitive: context.sensitive, answerBy: context.answerBy, now: context.now });
        const oldest = Math.min(...sample.messages.map(({ sent_at }) => (sent_at ? Date.parse(sent_at) : 0)));
        // A sample is worth showing without this: a redrive asks again before it sends.
        const sends = sample.messages.length ? await context.earlierSends(oldest, Math.max(0, Math.min(HISTORY_MS, context.answerBy - context.now() - ANSWER_MS))).catch(() => undefined) : new Map<string, Sent>();
        const marked = sample.messages.map((message) => ({ ...message, sent_before: sends?.get(message.id) ?? null }));
        // What wraps the data in the seal: `{"ok":true,"data":…}`.
        return fit(marked, SEALED_MAX_BYTES - 64, (messages) => ({ ...sample, messages, history_checked: sends !== undefined }));
      };
    }
    case "redrive-message":
    case "delete-message": {
      const dlq = await openDlq(sqs, place, attributes);
      await context.turn(dlq.queue.arn);
      const message = await findMessage(sqs, dlq, meter, place.main.arn, command.messageId, (work) => context.onExit(() => work), context.now);
      /** Whether the message is to be shown again when the action ends: until something was done with it. */
      const held = { release: true };
      context.onExit(async () => {
        if (held.release) await sqs.release(dlq.queue, [message.handle]);
      });
      if (command.action === "delete-message") return () => deleteMessage(context, dlq, message, held);
      // With the message held: no other run can be sending it, and one that did has said how it ended.
      const sent = (await context.earlierSends(numberOf(message.system.SentTimestamp))).get(message.id);
      if (sent) throw new CommandError(`an earlier redrive ${sent === "sent" ? "sent this message and could not delete it" : "may have sent this message"}: it is not sent again, because your consumers could process it twice`, 409, "ALREADY_SENT");
      const max = numberOf(attributes.MaximumMessageSize);
      if (max && message.bytes > max) throw new CommandError(`the message takes ${message.bytes} bytes and the queue takes at most ${max} now`, 413, "MESSAGE_TOO_LARGE");
      return () => redriveMessage(context, dlq, message, held);
    }
    case "start-redrive": {
      const dlq = await openDlq(sqs, place, attributes);
      if (dlq.shared) throw shared("sending all of its messages back would move theirs");
      await context.turn(dlq.queue.arn);
      const tasks = await sqs.moveTasks(dlq.queue);
      checkRedrive(context, dlq, tasks);
      return () => startRedrive(context, dlq, tasks, command.rate);
    }
    case "cancel-redrive": {
      const { sqs: live, dlq } = await openLive(context, attributes);
      if (dlq.shared) throw shared("the redrive may be of their messages");
      const task = (await live.moveTasks(dlq.queue)).find(({ status, handle }) => status === "RUNNING" && handle);
      if (!task) throw new CommandError("no redrive of the dead-letter queue is running", 409, "NO_MOVE_TASK");
      meter.sawRedrive();
      return () => cancelRedrive(live, dlq, task);
    }
  }
}

const shared = (why: string) => new CommandError(`other queues send their failures to this dead-letter queue: ${why}`, 403, "DLQ_SHARED");

const isMoving = ({ status }: MoveTask) => status === "RUNNING" || status === "CANCELLING";

/**
 * The dead-letter queue the main queue has now, whatever the service says: a redrive that runs there must
 * be possible to stop. The queue has to name the main one all the same.
 */
async function openLive({ sqs, place, reach }: ActionContext, attributes: Attributes): Promise<{ sqs: Sqs; dlq: Dlq }> {
  const target = parseQueueArn(redriveOf(attributes).target);
  if (!target || target.arn === place.declared?.arn) return { sqs, dlq: await openDlq(sqs, place, attributes) };
  const live = { ...place, declared: target };
  const own = await reach(live);
  return { sqs: own, dlq: await openDlq(own, live, attributes) };
}

/**
 * How many messages were sent back in the last 24 hours, at the most, and whether there may be redrives that
 * SQS does not list. SQS says when a task started and not when it ended, nor when it moved each message: one
 * that may have ended in the last 24 hours counts whole. Only one runs at a time, so it ended before the next one started.
 */
function lastDay(tasks: MoveTask[], now: number): { moved: number; more: boolean } {
  const since = now - DAY_MS;
  let moved = 0;
  let next = Infinity;
  for (const { startedAt, moved: count } of [...tasks].sort((a, b) => b.startedAt - a.startedAt)) {
    if (Math.min(startedAt + TASK_MS, next) > since) moved += count;
    next = startedAt;
  }
  return { moved, more: tasks.length >= LISTED_TASKS && next > since };
}

/** SQS lists the last ten tasks: any other ended before the first of them started. */
const LISTED_TASKS = 10;

/** None is running, and what is there now, with what was sent back in the last 24 hours, is within the limit. */
function checkRedrive({ now, settings }: ActionContext, dlq: Dlq, tasks: MoveTask[]): void {
  if (tasks.some(isMoving)) throw new CommandError("a redrive of this dead-letter queue is already running", 409, "MOVE_TASK_RUNNING");
  const { moved, more } = lastDay(tasks, now());
  const depth = depthOf(dlq.attributes);
  if (!more && depth + moved <= settings.redriveMaxMessages) return;
  const why = more ? `${tasks.length} redrives or more started in the last 24 hours` : `the dead-letter queue holds about ${depth} messages and up to ${moved} were sent back in the last 24 hours`;
  throw new CommandError(`${why}; the console sends back at most ${settings.redriveMaxMessages} in 24 hours. Your consumers process every one of them again`, 409, "REDRIVE_TOO_LARGE");
}

async function redriveMessage({ sqs, place, sleep, now, answerBy }: ActionContext, dlq: Dlq, message: ReceivedMessage, held: { release: boolean }) {
  let sent: string;
  try {
    sent = await sqs.send(place.main, message);
  } catch (error) {
    if (error instanceof SqsError && error.clear) throw error;
    // It may be in the queue: neither sent again nor deleted. It shows up again in the dead-letter queue by itself.
    held.release = false;
    throw new CommandError("SQS did not confirm that the message was sent: it may be in both queues", 502, "SEND_UNKNOWN");
  }
  held.release = false;
  const deleted = await removeWhileThereIsTime({ sqs, sleep, now, answerBy }, dlq, message).then(
    () => true,
    () => false,
  );
  return { message_id: message.id, new_message_id: sent, deleted };
}

/** A delete may be tried as many times as it takes: the second one of a message changes nothing. */
async function removeWhileThereIsTime({ sqs, sleep, now, answerBy }: Pick<ActionContext, "sqs" | "sleep" | "now" | "answerBy">, dlq: Dlq, { handle }: ReceivedMessage): Promise<void> {
  for (let pause = 250; ; pause = Math.min(pause * 2, 1_000)) {
    try {
      return await sqs.remove(dlq.queue, handle);
    } catch (error) {
      if ((error instanceof SqsError && error.clear && error.code !== "REQUEST_THROTTLED") || now() + pause >= answerBy) throw error;
      await sleep(pause);
    }
  }
}

async function deleteMessage(context: ActionContext, dlq: Dlq, message: ReceivedMessage, held: { release: boolean }) {
  try {
    await removeWhileThereIsTime(context, dlq, message);
  } catch (error) {
    if (error instanceof SqsError && error.clear) throw error;
    held.release = false;
    throw new CommandError("SQS did not confirm that the message was deleted: it stays hidden for up to a minute, so read the dead-letter queue again in a minute to know", 502, "DELETE_UNKNOWN");
  }
  held.release = false;
  return { message_id: message.id, deleted: true };
}

async function startRedrive({ sqs, now }: ActionContext, dlq: Dlq, tasks: MoveTask[], rate: number) {
  const answer = { approximate_to_move: depthOf(dlq.attributes), started_at: new Date(now()).toISOString() };
  try {
    await sqs.startMove(dlq.queue, rate);
    return answer;
  } catch (error) {
    if (error instanceof SqsError && error.clear) throw error;
  }
  // SQS runs one task at a time and none was running: one that was not there before is this one.
  const latest = await sqs.moveTasks(dlq.queue).then(
    ([task]) => task,
    () => undefined,
  );
  if (latest && latest.startedAt > (tasks[0]?.startedAt ?? 0)) return { ...answer, started_at: new Date(latest.startedAt).toISOString() };
  throw new CommandError("SQS did not confirm that the redrive started: look at its progress before asking again", 502, "START_UNKNOWN");
}

async function cancelRedrive(sqs: Sqs, dlq: Dlq, task: MoveTask) {
  try {
    return { approximate_moved: await sqs.cancelMove(task.handle!) };
  } catch (error) {
    // It ended by itself meanwhile, or an earlier try did stop it.
    const latest = (await sqs.moveTasks(dlq.queue).catch(() => [])).find(({ startedAt }) => startedAt === task.startedAt);
    if (latest && (latest.status === "CANCELLED" || latest.status === "CANCELLING")) return { approximate_moved: latest.moved };
    throw error;
  }
}

const encryptionOf = ({ KmsMasterKeyId, SqsManagedSseEnabled }: Attributes): string => (KmsMasterKeyId ? "sse-kms" : SqsManagedSseEnabled === "true" ? "sse-sqs" : "none");

const counts = (attributes: Attributes) => ({
  visible: numberOf(attributes.ApproximateNumberOfMessages),
  in_flight: numberOf(attributes.ApproximateNumberOfMessagesNotVisible),
  delayed: numberOf(attributes.ApproximateNumberOfMessagesDelayed),
});

/** The queue, its dead-letter queue and its last redrive: attributes only, no message is received. */
async function overview(context: ActionContext, attributes: Attributes): Promise<Record<string, unknown>> {
  const { sqs, place, settings, mayWrite, now } = context;
  const { main } = place;
  const { target, maxReceives } = redriveOf(attributes);
  let dlq: Dlq | undefined;
  let tasks: MoveTask[] | undefined;
  let unavailable: string | null = null;
  try {
    dlq = await openDlq(sqs, place, attributes);
    tasks = await sqs.moveTasks(dlq.queue);
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    dlq = undefined;
    unavailable = error.code;
  }
  /** Why a redrive cannot be stopped, when it is another reason than the rest's. */
  let cancel: string | null = unavailable;
  if (unavailable === "DLQ_CHANGED") {
    try {
      const live = await openLive(context, attributes);
      tasks = await live.sqs.moveTasks(live.dlq.queue);
      cancel = live.dlq.shared ? "DLQ_SHARED" : null;
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      cancel = error.code;
    }
  }

  const refusals: Record<string, string> = {};
  for (const action of ["read-dead-letters", "redrive-message", "delete-message", "start-redrive", "cancel-redrive"] as const) {
    const single = action === "redrive-message" || action === "delete-message";
    const code =
      WRITE_ACTIONS.has(action) && !mayWrite
        ? "LINK_ACCESS_DENIED"
        : WRITE_ACTIONS.has(action) && !settings.allowWrites
          ? "WRITES_DISABLED"
          : unavailable
            ? ((action === "cancel-redrive" ? cancel : unavailable) ?? undefined)
            : single && main.fifo
              ? "FIFO_NOT_SUPPORTED"
              : (action === "start-redrive" || action === "cancel-redrive") && dlq?.shared
                ? "DLQ_SHARED"
                : undefined;
    if (code) refusals[action] = code;
  }

  const last = tasks?.[0];
  return {
    read_at: new Date(now()).toISOString(),
    queue: {
      name: main.name,
      arn: main.arn,
      region: main.region,
      fifo: main.fifo,
      ...counts(attributes),
      visibility_timeout_seconds: numberOf(attributes.VisibilityTimeout),
      retention_seconds: numberOf(attributes.MessageRetentionPeriod),
      delay_seconds: numberOf(attributes.DelaySeconds),
      receive_wait_seconds: numberOf(attributes.ReceiveMessageWaitTimeSeconds),
      max_message_bytes: numberOf(attributes.MaximumMessageSize),
      encryption: encryptionOf(attributes),
    },
    dlq: target
      ? {
          name: target.split(":").at(-1),
          arn: target,
          max_receives: maxReceives,
          unavailable,
          ...(dlq ? counts(dlq.attributes) : { visible: null, in_flight: null, delayed: null }),
          retention_seconds: dlq ? numberOf(dlq.attributes.MessageRetentionPeriod) : null,
          sources: dlq?.sources ?? [],
          shared: dlq?.shared ?? null,
        }
      : null,
    move_task: last
      ? { status: last.status, moved: last.moved, to_move: last.toMove, max_per_second: last.rate, started_at: new Date(last.startedAt).toISOString(), failure_reason: last.failureReason }
      : null,
    refusals,
    shows_bodies: settings.showBodies,
    redrive: { max_messages: settings.redriveMaxMessages, moved_last_24h: dlq && tasks ? lastDay(tasks, now()).moved : null, default_per_second: DEFAULT_RATE, max_per_second: MAX_RATE },
  };
}
