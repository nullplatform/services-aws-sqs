/**
 * What the console costs the AWS account: SQS requests, a receive or a send counting one per 64 KB as
 * SQS bills them. A queue's console makes at most `limit` of them a day (UTC). The count is this
 * process's: zero after a restart, and one per replica.
 *
 * It is one count, and each action stops at its own part of the day, so that what only reads cannot take
 * what a change needs. Stopping a redrive is apart: it takes nothing of the day, and has its own tries.
 */
import { type Action, CommandError } from "./protocol";

export const CHUNK_BYTES = 65_536;

/** How much of the day may be spent when an action starts. The rest, 5 %, is for what one that started still asks. */
const DAY_PART: Record<Exclude<Action, "cancel-redrive">, number> = {
  "read-dead-letters": 0.75,
  "queue-overview": 0.85,
  "redrive-message": 0.95,
  "delete-message": 0.95,
  "start-redrive": 0.95,
};

/**
 * Stopping a redrive: a queue's tries that see none running, because there is none or because AWS failed first.
 * So many at once, and one more each time this passes. One that sees a redrive is not counted, whatever comes
 * of it. A try makes five calls to SQS before it knows, each at most twice.
 */
const STOP_TRIES = 10;
const STOP_EVERY_MS = 60_000;

export interface Budget {
  /** The requests `action` may still make today. */
  left(queueArn: string, action: Action): number;
  spend(queueArn: string, action: Action, requests: number): void;
  /** Takes one of the tries to stop a redrive; false when there is none left. */
  takeStop(queueArn: string): boolean;
  /** Gives it back: it saw a redrive running. */
  giveStopBack(queueArn: string): void;
}

export function createBudget(limit: number, now: () => number = Date.now): Budget {
  let day = "";
  const spent = new Map<string, number>();
  const stops = new Map<string, { left: number; at: number }>();
  const today = () => {
    const date = new Date(now()).toISOString().slice(0, 10);
    if (date !== day) {
      day = date;
      spent.clear();
    }
    return spent;
  };
  /** The tries a queue has now, and since when it waits for the next one. */
  const stopsOf = (queueArn: string) => {
    const { left, at } = stops.get(queueArn) ?? { left: STOP_TRIES, at: now() };
    const more = Math.max(0, Math.floor((now() - at) / STOP_EVERY_MS));
    return left + more >= STOP_TRIES ? { left: STOP_TRIES, at: now() } : { left: left + more, at: at + more * STOP_EVERY_MS };
  };
  return {
    left: (queueArn, action) => (action === "cancel-redrive" ? Infinity : Math.max(0, Math.ceil(limit * DAY_PART[action]) - (today().get(queueArn) ?? 0))),
    spend: (queueArn, action, requests) => void (action !== "cancel-redrive" && today().set(queueArn, (spent.get(queueArn) ?? 0) + requests)),
    takeStop(queueArn) {
      const { left, at } = stopsOf(queueArn);
      if (left > 0) stops.set(queueArn, { left: left - 1, at });
      return left > 0;
    },
    giveStopBack(queueArn) {
      const { left, at } = stopsOf(queueArn);
      stops.set(queueArn, { left: Math.min(STOP_TRIES, left + 1), at });
    },
  };
}

/** One action's own count, for its log line and against its queue's day. */
export class Meter {
  /** Calls made to SQS, retries included, and what SQS bills for them. */
  calls = 0;
  requests = 0;
  /** AWS's id of the last answered request. */
  lastRequestId?: string;

  constructor(
    private readonly budget: Budget,
    readonly queueArn: string,
    private readonly action: Action,
  ) {}

  count(bytes = 0): void {
    const requests = Math.max(1, Math.ceil(bytes / CHUNK_BYTES));
    this.calls += 1;
    this.requests += requests;
    this.budget.spend(this.queueArn, this.action, requests);
  }

  /** What an answer larger than one chunk adds to the call already counted. */
  countAnswer(bytes: number): void {
    const more = Math.max(0, Math.ceil(bytes / CHUNK_BYTES) - 1);
    this.requests += more;
    this.budget.spend(this.queueArn, this.action, more);
  }

  exhausted(): boolean {
    return this.budget.left(this.queueArn, this.action) <= 0;
  }

  /** Refuses to go on once the action's part of its queue's day is spent. */
  check(): void {
    if (this.exhausted()) throw new CommandError("the console already made today's requests to SQS for this queue; it answers again tomorrow (UTC)", 429, "DAILY_LIMIT_REACHED");
  }

  /** Before an action's first call: the day has room for it, or there is a try left to stop a redrive. */
  open(): void {
    if (this.action !== "cancel-redrive") return this.check();
    if (!this.budget.takeStop(this.queueArn)) throw new CommandError("too many tries to stop a redrive of this queue; try again in a minute", 429, "STOP_LIMIT_REACHED");
  }

  /** A try to stop a redrive saw it running: it is not counted. */
  sawRedrive(): void {
    this.budget.giveStopBack(this.queueArn);
  }
}
