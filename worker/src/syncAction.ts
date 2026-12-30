/**
 * The queue console's actions as SYNC link actions: their specifications declare
 * `"annotations": { "execution": "sync", "persist_result": …, "timeout_ms": … }`
 * (sqs/specs/links/connect/actions). The console creates the action with its parameters; service-api
 * does not notify the agent when it becomes `pending` (after any approval). Its creator then calls
 * `POST /link/{id}/action/{id}/execute`, from any tab: service-api reserves the run for the
 * specification's `timeout_ms`, storing on the action what the call sent and when it expires
 * (`results.execution_input`, `results.execution_expires_at`), and delivers it here synchronously. The
 * delivery carries identifiers and that same expiry, which says which run it is for:
 *
 *   `{ id, action: "service:action:execute", specification: { id, slug }, link: { id, … }, service: { … },
 *      created_by, requested_by, execution_expires_at, … }`
 *
 * This worker moves the action to `in_progress` and to its final status, and answers on stdout:
 *
 *   a read   `{ "sealed": {v,epk,iv,ct} }`  or  `{ "error": { "code" }, "sealed"?: {…} }`
 *   a write  `{ "message_id": …, … }`       or  `{ "error": { "code", "message" } }`
 *
 * A read's answer is sealed to the reply key of its execute call and stored nowhere. A write's holds
 * ids and counts, is in clear, and is stored on the action, so that whoever approved it can see how it ended.
 * Per delivery, failing closed:
 *
 *   a. a worker without the console's role answers CONSOLE_NOT_CONFIGURED without a call; a delivery
 *      without valid ids, BAD_REQUEST.
 *   b. a run (the action and its reservation) is taken in this process before the first await, and at most
 *      `maxConcurrentRequests` run at once (WORKER_BUSY): the last place is for stopping a redrive, and the one before it for a change.
 *   c. from service-api only: the action is this link's and `pending`, was created by who asks, its
 *      reservation is the delivery's own (EXECUTION_EXPIRED), its specification is the link
 *      specification's own one of the six, sync, and the link is active. A read holds a usable reply key.
 *   d. `/authz`: the action's creator holds LINK_PERMISSION at the link's NRN.
 *   e. the queue is the link's service's (queue.ts); the console's role is assumed for this action on this
 *      queue alone (role.ts); AWS confirms the queue and its dead-letter queue; `before` (actions.ts) checks and searches.
 *   f. claim: PATCH `in_progress`, which service-api refuses (409, CLAIM_LOST) when another run has the action
 *      or its time ran out. Up to here nothing ran and the action stays `pending`, to be executed again.
 *      Only a refusal no retry would change goes on to claim it, and ends it `failed`.
 *   g. the work, with what (e) found, if the claimed parameters are the ones it was found with.
 *   h. close: PATCH `success` or `failed`, before answering, tried again while there is time.
 *
 * The flow of the claim and the close is the one of nullplatform/services-s-3 worker/src/syncAction.ts (a4106b3).
 * Nothing of a message, a parameter, a reply key or an answer is logged.
 */
import { type ActionContext, FINAL_REFUSALS, type Run, TURN_MS, before, checkCommand } from "./actions";
import { type Budget, Meter, createBudget } from "./budget";
import { earlierSends } from "./history";
import { type SensitiveWords, sensitiveWords } from "./masking";
import { type ActionSpecification, type Link, type LinkAction, type LinkActionReport, type Platform, PlatformError } from "./platform";
import { type Action, type Command, CommandError, READ_ACTIONS, checkAge, isConsoleAction, isSyncSpecificationOf, parseParameters } from "./protocol";
import { type Place, locate } from "./queue";
import { type AssumeRole, ROLE_SESSION_SECONDS, type SessionCredentials, roleSessionName, sessionPolicy } from "./role";
import { type Sealed, checkReplyKey, seal } from "./seal";
import type { ConsoleRole, ConsoleSettings } from "./settings";
import type { OpenSqs } from "./sqs";

/** The action service-api delivers a sync execution under. */
export const EXECUTE_ACTION = "service:action:execute";

/** The form of an answer's `error.code`. */
export const WIRE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The longest service-api waits for an answer: a sync specification's `timeout_ms` is at most this. */
export const EXECUTION_TIMEOUT_MAX_MS = 22_000;
/** How long service-api waits when a sync specification names no `timeout_ms`. */
export const EXECUTION_TIMEOUT_DEFAULT_MS = 15_000;
/** What is kept of that wait for the delivery to have arrived and the answer to travel back. */
export const ANSWER_MARGIN_MS = 2_000;
/** How long one call to service-api may take. */
export const CALL_TIMEOUT_MS = 5_000;
/** The pause before a call is tried again: it doubles from the first to the second. */
export const RETRY_MS = 250;
export const RETRY_MAX_MS = 1_000;

/** What each action needs after its claim: with less time left, it is not claimed. */
export const WORK_MS: Record<Action, number> = {
  "queue-overview": 1_000,
  "read-dead-letters": 8_000,
  "redrive-message": 3_500,
  "delete-message": 1_500,
  "start-redrive": 3_500,
  "cancel-redrive": 1_500,
};

/**
 * The services permission the user who created the action needs on the link: the one that reads a link
 * for reading its queue, the one that changes a link for changing it. service-api checks neither:
 * creating a link action needs only `service:action:create`.
 */
export const LINK_PERMISSION = (action: Action): string => (READ_ACTIONS.has(action) ? "service:link:read" : "service:link:write");

/** The statuses of a link whose queue may be opened: an update of the link does not close it. */
const OPEN_LINK_STATUSES: ReadonlySet<string> = new Set(["active", "updating"]);

const ID = /^[A-Za-z0-9-]{1,64}$/;
const record = (x: unknown): Record<string, unknown> | undefined => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined);

/** Whether a payload is a sync execution: by its action alone, so that none ever reaches bash. */
export const isSyncPayload = (payload: Record<string, unknown>): boolean => payload.action === EXECUTE_ACTION;

/** What the worker answers an execution with, on stdout: a failure, a read's sealed answer or a write's own fields. */
export type SyncAnswer = Record<string, unknown> & { error?: { code: string; message?: string }; sealed?: Sealed };

export type SyncActionHandler = (payload: Record<string, unknown>) => Promise<SyncAnswer>;

export interface SyncActionOptions {
  platform: Platform;
  settings: ConsoleSettings;
  assumeRole: AssumeRole;
  openSqs: OpenSqs;
  /** What each queue's console spent today; the tests share or fill one. */
  budget?: Budget;
  /** The worker's log (stderr): ids, slugs, codes and counts only. */
  log?: (text: string) => void;
  callTimeoutMs?: number;
  /** The pause before a try; the tests move their clock instead. */
  sleep?: (ms: number) => Promise<void>;
  /** The worker's clock; the tests move it. */
  now?: () => number;
}

/** An error's code; the worker's own errors have one, and anything else is a fault of the worker. */
export const codeOf = (error: unknown): string => {
  const code = error instanceof CommandError || error instanceof PlatformError ? error.code : "WORKER";
  return WIRE_CODE.test(code) ? code : "WORKER";
};

/**
 * What the log says about an error: its code and status, and a failed call to the platform's own
 * words (a path, an HTTP status). An unexpected error could quote anything: its kind only.
 */
export function logText(error: unknown): string {
  if (error instanceof PlatformError) return `${codeOf(error)} (${error.status})${error.status >= 500 ? `: ${error.message}` : ""}`;
  if (error instanceof CommandError) return `${codeOf(error)} (${error.status})`;
  return `WORKER (${(error as Error)?.name ?? typeof error})`;
}

/** An error as the person who asked reads it. */
function describe(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof CommandError || error instanceof PlatformError) return { status: error.status, code: codeOf(error), message: error.message };
  return { status: 500, code: "WORKER", message: "the worker failed" };
}

/** How long service-api waits for this specification's answer. */
export function executionTimeoutOf(specification: ActionSpecification): number {
  const value = specification.annotations?.timeout_ms;
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= EXECUTION_TIMEOUT_MAX_MS ? value : EXECUTION_TIMEOUT_DEFAULT_MS;
}

/** What a delivery names: the action, its link and who asked for the execution. */
interface Delivery {
  actionId: string;
  linkId: string;
  requestedBy: string;
  /** When the reservation of the run it is for expires, as service-api wrote it on the action. */
  expiresAt?: string;
  /** How many executions were running when it started, itself included. */
  place: number;
}

interface Verified {
  link: Link;
  slug: Action;
  createdBy: string;
  createdAt: unknown;
  parameters: unknown;
  /** A read's reply key as read before the claim: only what leaves the action `pending` is sealed to it. */
  replyKey?: string;
  timeoutMs: number;
}

/** The reply key of the action's execute call, when it is one an answer can be sealed to. */
function replyKeyOf(action: LinkAction): string | undefined {
  const value = record(record(action.results)?.execution_input)?.reply_key;
  try {
    checkReplyKey(value as string);
    return value as string;
  } catch {
    return undefined;
  }
}

/** Whether service-api refused a call (a 4xx): trying it again would change nothing. */
const isRefusal = (error: unknown): error is PlatformError => error instanceof PlatformError && error.status < 500;

/** `work`, or a failure when it takes longer than `ms`. The call is not cancelled: a close that lands late still ends the action. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new PlatformError(`no answer from service-api in ${ms} ms`, 504)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Turns on each dead-letter queue, in this process: a change that waits for one goes before a read. */
function createTurns(now: () => number, sleep: (ms: number) => Promise<void>) {
  const taken = new Set<string>();
  const changes = new Map<string, number>();
  const waiting = (queueArn: string, more: number) => changes.set(queueArn, (changes.get(queueArn) ?? 0) + more);
  return async (queueArn: string, read: boolean): Promise<() => void> => {
    const until = now() + TURN_MS;
    if (!read) waiting(queueArn, 1);
    try {
      while (taken.has(queueArn) || (read && (changes.get(queueArn) ?? 0) > 0)) {
        if (now() >= until) throw new CommandError("another request is receiving from this dead-letter queue; try again in a moment", 503, "WORKER_BUSY");
        await sleep(100);
      }
      taken.add(queueArn);
    } finally {
      if (!read) waiting(queueArn, -1);
    }
    return () => void taken.delete(queueArn);
  };
}

/** How many executions may run, itself included, for one of this action to start: reads leave a place for a change, and every other action one for stopping. */
const placesFor = (action: Action | undefined, places: number): number => (action === "cancel-redrive" ? places : places - (action && !READ_ACTIONS.has(action) ? 1 : 2));

export function createSyncActionHandler({
  platform,
  settings,
  assumeRole,
  openSqs,
  log = (text: string) => console.error(text),
  callTimeoutMs = CALL_TIMEOUT_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  budget = createBudget(settings.dailyRequests, now),
}: SyncActionOptions): SyncActionHandler {
  /** The runs of this process. By their reservation too: a late delivery never keeps the action's next run out. */
  const running = new Set<string>();
  const takeTurn = createTurns(now, sleep);
  const sensitive: SensitiveWords = sensitiveWords(settings.maskFields);

  /** The link specification's action specification with that id; asked again when the cached copy is not one this worker runs. */
  async function specificationOf(linkSpecificationId: string, specificationId: unknown): Promise<ActionSpecification | undefined> {
    const find = (all: ActionSpecification[]) => all.find(({ id }) => id === specificationId);
    const cached = find(await platform.listLinkActionSpecifications(linkSpecificationId));
    if (cached && isConsoleAction(cached.slug) && isSyncSpecificationOf(cached.slug, cached)) return cached;
    return find(await platform.listLinkActionSpecifications(linkSpecificationId, { fresh: true }));
  }

  /** The action, its specification and the link as service-api has them; see (c) above. */
  async function verify({ linkId, actionId, requestedBy, expiresAt }: Delivery): Promise<Verified> {
    const action = await platform.getLinkAction(linkId, actionId);
    // service-api reads an action by its id alone: the link in the path only authorizes the read.
    if (String(action.link_id ?? "") !== linkId) throw new CommandError(`action ${actionId} is not an action of link ${linkId}`, 403, "NOT_A_CONSOLE_ACTION");
    if (action.status !== "pending") throw new CommandError(`action ${actionId} is not pending`, 409, "ACTION_NOT_PENDING");
    const createdBy = action.created_by;
    if (typeof createdBy !== "string" || !createdBy) throw new CommandError(`action ${actionId} names no user who created it`, 403, "LINK_ACCESS_DENIED");
    if (createdBy !== requestedBy) throw new CommandError(`action ${actionId} was not created by the user who asked for this execution`, 403, "NOT_ACTION_CREATOR");
    // A delivery that arrives after its execute call ended must not take the run a later call reserved.
    if (!expiresAt || record(action.results)?.execution_expires_at !== expiresAt) throw new CommandError(`action ${actionId} is not reserved for this delivery's execution`, 409, "EXECUTION_EXPIRED");

    const link = await platform.getLink(linkId);
    if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
    // By the specification's id, never by a slug the delivery carries.
    const specification = await specificationOf(link.specification_id, action.specification_id);
    const slug = specification?.slug;
    if (!isConsoleAction(slug)) throw new CommandError(`action ${actionId} is not one of the queue console's`, 403, "NOT_A_CONSOLE_ACTION");
    if (!isSyncSpecificationOf(slug, specification)) throw new CommandError(`the specification of action ${actionId} does not run it as this worker does`, 409, "ACTION_NOT_SYNC");
    if (!OPEN_LINK_STATUSES.has(String(link.status ?? ""))) throw new CommandError(`link ${linkId} is not active`, 409, "LINK_NOT_READY");
    const replyKey = READ_ACTIONS.has(slug) ? replyKeyOf(action) : undefined;
    // Each execute call brings its own key: one that is no use must not spend the action.
    if (READ_ACTIONS.has(slug) && !replyKey) throw new CommandError(`action ${actionId} holds no usable reply key for this execution`, 400);
    return { link, slug, createdBy, createdAt: action.created_at, parameters: action.parameters, replyKey, timeoutMs: executionTimeoutOf(specification!) };
  }

  /** Whether a user holds a permission on the link. A check that cannot be made refuses, as a worker failure. */
  async function isGranted(userId: string, permission: string, link: Link): Promise<boolean> {
    if (typeof link.entity_nrn !== "string" || !link.entity_nrn) return false;
    try {
      return await platform.isActionGranted(userId, permission, link.entity_nrn);
    } catch (error) {
      if (error instanceof PlatformError && error.code === "NO_CREDENTIALS") throw error;
      throw new PlatformError("the user's permission on the link could not be checked", 502, "PERMISSION_CHECK_FAILED");
    }
  }

  /** The console's role, for this action on this queue; STS's own message names the worker's identity and goes nowhere. */
  async function openSession(role: ConsoleRole, place: Place, command: Command, actionId: string): Promise<SessionCredentials> {
    const policy = sessionPolicy(command.action, place.main, place.declared);
    try {
      return await assumeRole({ roleArn: role.arn, sessionName: roleSessionName(actionId), durationSeconds: ROLE_SESSION_SECONDS, region: place.main.region, policy });
    } catch (error) {
      const name = String((error as Error)?.name ?? "");
      log(`[queue-console] STS AssumeRole for action ${actionId} failed: ${/^\w{1,64}$/.test(name) ? name : "Error"}`);
      throw new CommandError("this worker could not assume the console's role: does the role exist, and does it trust the worker's own role?", 403, "CONSOLE_ROLE_DENIED");
    }
  }

  /** A failure: its code in clear; its words sealed for a read, in clear for a write, where they are the worker's own. */
  function failure(error: unknown, actionId: string, read: boolean, replyKey?: string): SyncAnswer {
    const { status, code, message } = describe(error);
    if (!read) return { error: { code, message } };
    if (!replyKey) return { error: { code } };
    return { error: { code }, sealed: seal(replyKey, actionId, { ok: false, error: { status, code, message } }) };
  }

  /** How long one call to service-api may take: what is left until `until`; past it, its full time. */
  function callTime(until: number): number {
    const left = until - now();
    return left > 0 ? Math.min(left, callTimeoutMs) : callTimeoutMs;
  }

  /** A call to service-api, tried again with a short backoff until `until` when it fails in transport, takes too long or answers a 5xx. */
  async function persist<T>(until: number, call: () => Promise<T>): Promise<T> {
    for (let wait = RETRY_MS; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      try {
        return await within(callTime(until), call());
      } catch (error) {
        if (isRefusal(error) || now() + wait >= until) throw error;
        await sleep(wait);
      }
    }
  }

  /**
   * The action as claimed for this run. A claim without a clear answer may have been stored: the action is
   * read again, and `in_progress` with this delivery's reservation is this run's; `pending` with it is claimed again.
   */
  async function claim({ linkId, actionId, expiresAt }: Delivery, claimBy: number): Promise<LinkAction> {
    const lost = () => new CommandError(`action ${actionId} is held by another run, or its execution's time ran out`, 409, "CLAIM_LOST");
    let unclear = false;
    for (let wait = RETRY_MS; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      if (now() >= claimBy) throw new CommandError(`the time to run action ${actionId} ran out before it was claimed`, 409, "EXECUTION_EXPIRED");
      let conflict = false;
      try {
        return await within(callTime(claimBy), platform.claimSyncAction(linkId, actionId));
      } catch (error) {
        conflict = isRefusal(error) && error.status === 409;
        // After an unclear claim, a 409 may be that same claim, stored since.
        if (conflict && !unclear) throw lost();
        if (isRefusal(error) && !conflict) throw error;
        unclear = true;
        log(`[queue-console] the claim of action ${actionId} had no clear answer: ${logText(error)}`);
      }
      const action = await persist(claimBy, () => platform.getLinkAction(linkId, actionId));
      const reserved = record(action.results)?.execution_expires_at === expiresAt;
      if (reserved && action.status === "in_progress") return action;
      if (!reserved || action.status !== "pending" || conflict) throw lost();
      await sleep(wait);
    }
  }

  /** Ends the action: a write with its answer, a read with its code at most. Never throws. */
  async function close({ linkId, actionId }: Delivery, answer: SyncAnswer, read: boolean, answerBy: number): Promise<void> {
    const report: LinkActionReport = answer.error
      ? { status: "failed", results: { error: read ? { code: answer.error.code } : answer.error } }
      : { status: "success", ...(read ? {} : { results: answer }) };
    try {
      await persist(answerBy, () => platform.updateLinkAction(linkId, actionId, report));
    } catch (error) {
      log(`[queue-console] execution of action ${actionId} could not be closed: ${logText(error)}`);
    }
  }

  async function run(delivery: Delivery, role: ConsoleRole): Promise<SyncAnswer> {
    const { linkId, actionId } = delivery;
    const receivedAt = now();
    let meter: Meter | undefined;
    const spent = () => `${meter ? ` sqs_calls=${meter.calls} sqs_requests=${meter.requests} aws_request_id=${/^[\w-]{1,64}$/.exec(meter.lastRequestId ?? "")?.[0] ?? "none"}` : ""} ms=${now() - receivedAt}`;
    /** Nothing ran, and the action is left as it is. */
    const refused = (error: unknown, slug?: Action, replyKey?: string): SyncAnswer => {
      log(`[queue-console] ${slug ?? "an"} execution of action ${actionId} refused: ${logText(error)}${spent()}`);
      return failure(error, actionId, !slug || READ_ACTIONS.has(slug), replyKey);
    };

    let verified: Verified;
    try {
      verified = await within(callTimeoutMs, verify(delivery));
    } catch (error) {
      return refused(error);
    }
    const { link, slug, createdBy, replyKey, timeoutMs } = verified;
    // The delivery's slug only said which place to take: it is this one that counts.
    if (delivery.place > placesFor(slug, settings.maxConcurrentRequests)) return refused(new CommandError("the worker is busy; try again in a moment", 503, "WORKER_BUSY"), slug, replyKey);
    const read = READ_ACTIONS.has(slug);
    const answerBy = receivedAt + timeoutMs - ANSWER_MARGIN_MS;

    const exits: Array<() => Promise<unknown>> = [];
    /** What ends the action without running: a refusal that no later execution would change. */
    let final: CommandError | undefined;
    let command: Command | undefined;
    let work: Run | undefined;
    try {
      try {
        if (!(await within(callTimeoutMs, isGranted(createdBy, LINK_PERMISSION(slug), link)))) throw new CommandError(`this needs ${LINK_PERMISSION(slug)} on the link`, 403, "LINK_ACCESS_DENIED");
        try {
          checkAge(slug, verified.createdAt, now());
          command = parseParameters(slug, verified.parameters);
        } catch (error) {
          // An action's date and parameters never change: neither would this.
          final = error as CommandError;
        }
        if (command) {
          const place = await within(callTimeoutMs, locate(platform, link, linkId, settings.specifications, role));
          checkCommand(command, { settings, place });
          meter = new Meter(budget, place.main.arn, slug);
          meter.open();
          const mayWrite = slug === "queue-overview" ? await within(callTimeoutMs, isGranted(createdBy, "service:link:write", link)) : !read;
          const asked = command;
          const spending = meter;
          const reach = async (one: Place) => openSqs(one.main, await openSession(role, one, asked, actionId), spending);
          const context: ActionContext = {
            sqs: await reach(place),
            place,
            reach,
            earlierSends: (since, ms = callTimeoutMs) =>
              within(
                ms,
                (async () => {
                  const redrives = (await platform.listLinkActionSpecifications(link.specification_id!)).find(({ slug: one }) => one === "redrive-message");
                  return redrives ? earlierSends(platform, linkId, redrives.id, since) : new Map();
                })(),
              ),
            meter,
            settings,
            sensitive,
            mayWrite,
            now,
            sleep,
            answerBy,
            onExit: (exit) => void exits.push(exit),
            turn: async (queueArn) => {
              const end = await takeTurn(queueArn, read);
              // The first to be registered is the last to run: after everything is visible again.
              exits.unshift(async () => end());
            },
          };
          work = await before(command, context);
        }
      } catch (error) {
        if (!(error instanceof CommandError) || !FINAL_REFUSALS.has(error.code)) return refused(error, slug, replyKey);
        final = error;
      }

      let claimed: LinkAction;
      try {
        claimed = await claim(delivery, final ? answerBy : answerBy - WORK_MS[slug]);
      } catch (error) {
        return refused(error, slug);
      }

      // The only key anything is sealed to from here on: the one of the execution this run claimed.
      const key = read ? replyKeyOf(claimed) : undefined;
      let answer: SyncAnswer;
      try {
        if (read && !key) throw new CommandError(`the claim of action ${actionId} answered no usable reply key`, 400);
        if (final) throw final;
        // What was found is for these parameters, and for no others.
        if (JSON.stringify(parseParameters(slug, claimed.parameters)) !== JSON.stringify(command)) throw new CommandError("the action's parameters changed while it was being prepared", 409);
        const data = await work!();
        answer = key ? { sealed: seal(key, actionId, { ok: true, data }) } : data;
        log(`[queue-console] ${slug} execution of action ${actionId} success${spent()}`);
      } catch (error) {
        log(`[queue-console] ${slug} execution of action ${actionId} failed: ${logText(error)}${spent()}`);
        answer = failure(error, actionId, read, key);
      }
      await close(delivery, answer, read, answerBy);
      return answer;
    } finally {
      // Messages are shown again before the answer, for as long as there is time to wait for it.
      const exiting = (async () => {
        for (const exit of exits.reverse()) await exit().catch(() => undefined);
      })();
      await within(Math.max(250, answerBy - now()), exiting).catch(() => log(`[queue-console] action ${actionId} answered before every message it hid was shown again`));
    }
  }

  return async (payload) => {
    const rawId = typeof payload.id === "string" ? payload.id : "";
    // Only a well-formed id is echoed to the log, or sealed to.
    const actionId = ID.test(rawId) ? rawId : "";
    const { role } = settings;
    if (!role) {
      log(`[queue-console] execution of action ${actionId || "(no valid id)"} refused: this worker has no console role (SQS_CONSOLE_ROLE_ARN)`);
      return { error: { code: "CONSOLE_NOT_CONFIGURED" } };
    }
    const linkValue = record(payload.link)?.id;
    const linkId = typeof linkValue === "string" && ID.test(linkValue) ? linkValue : "";
    const requestedBy = typeof payload.requested_by === "string" ? payload.requested_by : "";
    if (!actionId || !linkId || !requestedBy) {
      log(`[queue-console] execution of action ${actionId || "(no valid id)"} refused: the delivery names no valid action, link or requester`);
      return { error: { code: "BAD_REQUEST" } };
    }
    const expiresAt = typeof payload.execution_expires_at === "string" ? payload.execution_expires_at : undefined;
    const taken = `${actionId} ${expiresAt}`;
    if (running.has(taken)) return { error: { code: "CLAIM_LOST" } };
    const named = record(payload.specification)?.slug;
    if (running.size >= placesFor(isConsoleAction(named) ? named : undefined, settings.maxConcurrentRequests)) {
      log(`[queue-console] execution of action ${actionId} refused: WORKER_BUSY`);
      return { error: { code: "WORKER_BUSY" } };
    }
    running.add(taken);
    try {
      return await run({ actionId, linkId, requestedBy, expiresAt, place: running.size }, role);
    } finally {
      running.delete(taken);
    }
  };
}
