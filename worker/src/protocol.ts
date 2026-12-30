/**
 * The queue console's operations: six custom actions of an SQS service's link
 * (sqs/specs/links/connect/actions/*.json.tpl), all of them sync. The console creates one on the
 * link and runs it with `POST /link/{id}/action/{id}/execute`; syncAction.ts answers that call.
 */
export const CONSOLE_ACTIONS = ["queue-overview", "read-dead-letters", "redrive-message", "delete-message", "start-redrive", "cancel-redrive"] as const;
export type Action = (typeof CONSOLE_ACTIONS)[number];

/** The reads: their answer is sealed to the tab that asked (seal.ts) and stored nowhere (`persist_result: false`). */
export const READ_ACTIONS: ReadonlySet<Action> = new Set<Action>(["queue-overview", "read-dead-letters"]);

/** The writes: their answer (ids and counts, never content) is in clear and stored on the action (`persist_result: true`). */
export const WRITE_ACTIONS: ReadonlySet<Action> = new Set<Action>(["redrive-message", "delete-message", "start-redrive", "cancel-redrive"]);

/** The actions that receive messages from the dead-letter queue. */
export const RECEIVING_ACTIONS: ReadonlySet<Action> = new Set<Action>(["read-dead-letters", "redrive-message", "delete-message"]);

/** The sizes of sample `read-dead-letters` takes. */
export const SAMPLE_SIZES = [10, 25, 50] as const;

/** A message's id, as SQS gives it. */
export const MESSAGE_ID = /^[A-Za-z0-9-]{1,100}$/;

/**
 * The rate of `start-redrive` when none is asked for, and the fastest one it takes, in messages a second. SQS
 * takes up to 500: a message that keeps failing goes round again for as long as the redrive runs, so its rate
 * is what bounds the cost.
 */
export const DEFAULT_RATE = 10;
export const MAX_RATE = 50;


/** How old an action that changes something may be when it runs, its approval included. */
export const CHANGE_MAX_AGE_MS = 7 * 86_400_000;

/** A reply key's form: an X25519 public key, 32 bytes in base64url without padding. Whether it is a usable point is seal.ts's checkReplyKey. */
export const REPLY_KEY = /^[A-Za-z0-9_-]{43}$/;

export type Command =
  | { action: "queue-overview" | "cancel-redrive" }
  | { action: "read-dead-letters"; limit: number }
  | { action: "redrive-message" | "delete-message"; messageId: string }
  | { action: "start-redrive"; rate: number };

/** A refusal the caller can act on, in the worker's own words; `status` follows HTTP semantics. Its message never holds a message's content. */
export class CommandError extends Error {
  constructor(message: string, readonly status: number, readonly code = "BAD_REQUEST") {
    super(message);
    this.name = "CommandError";
  }
}

/** The parameters each action takes; anything else is refused, as the schemas do (additionalProperties: false). */
export const ACTION_FIELDS: Record<Action, readonly string[]> = {
  "queue-overview": [],
  "read-dead-letters": ["limit"],
  "redrive-message": ["message_id"],
  "delete-message": ["message_id"],
  "start-redrive": ["max_per_second"],
  "cancel-redrive": [],
};

export function isConsoleAction(slug: unknown): slug is Action {
  return typeof slug === "string" && (CONSOLE_ACTIONS as readonly string[]).includes(slug);
}

type Annotated = { annotations?: Record<string, unknown> | null } | undefined;

/** Whether an action specification runs its actions as this worker does: sync, a read's result not persisted, a write's persisted. */
export function isSyncSpecificationOf(slug: Action, specification: Annotated): boolean {
  const annotations = specification?.annotations;
  return annotations?.execution === "sync" && annotations.persist_result === !READ_ACTIONS.has(slug);
}

/** Refuses an action that changes something and was created too long ago. `createdAt` is service-api's; one that cannot be read is too old. */
export function checkAge(action: Action, createdAt: unknown, now: number): void {
  if (!WRITE_ACTIONS.has(action)) return;
  const created = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
  if (Number.isNaN(created)) throw new CommandError("when this was asked for could not be read, so it does not run; ask for it again", 409, "ACTION_TOO_OLD");
  if (now - created > CHANGE_MAX_AGE_MS) throw new CommandError("this was asked for more than 7 days ago, so it does not run; ask for it again", 409, "ACTION_TOO_OLD");
}

/** An action's parameters, read from the action as service-api returns it, never from the delivery. */
export function parseParameters(action: Action, raw: unknown): Command {
  const input = raw === undefined || raw === null ? {} : raw;
  if (typeof input !== "object" || Array.isArray(input)) throw new CommandError("parameters must be an object", 400);
  const body = input as Record<string, unknown>;
  // How many, not which: a parameter's name could hold anything.
  const extra = Object.keys(body).filter((field) => !ACTION_FIELDS[action].includes(field)).length;
  if (extra) throw new CommandError(`${extra} unexpected parameter(s); ${action} takes ${ACTION_FIELDS[action].join(", ") || "none"}`, 400);
  switch (action) {
    case "queue-overview":
    case "cancel-redrive":
      return { action };
    case "read-dead-letters":
      if (!(SAMPLE_SIZES as readonly unknown[]).includes(body.limit)) throw new CommandError(`limit must be one of ${SAMPLE_SIZES.join(", ")}`, 400);
      return { action, limit: body.limit as number };
    case "redrive-message":
    case "delete-message":
      if (typeof body.message_id !== "string" || !MESSAGE_ID.test(body.message_id)) throw new CommandError("message_id must be a message's ID, as the sample shows it", 400);
      return { action, messageId: body.message_id };
    case "start-redrive": {
      const rate = body.max_per_second === undefined ? DEFAULT_RATE : body.max_per_second;
      if (typeof rate !== "number" || !Number.isInteger(rate) || rate < 1) throw new CommandError(`max_per_second must be a whole number from 1 to ${MAX_RATE}`, 400);
      if (rate > MAX_RATE) throw new CommandError(`a redrive sends back at most ${MAX_RATE} messages a second; ask for it again with a lower rate`, 400, "RATE_TOO_HIGH");
      return { action, rate };
    }
  }
}
