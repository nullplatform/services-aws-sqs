/**
 * What the tests share: service-api as the worker sees it (the link, its service, the action
 * specifications of this repository and the actions, moved as service-api moves a sync action), two
 * queues in memory behind the worker's own Sqs interface, and a runner that creates an action,
 * reserves its run as `execute` does and hands the delivery to the worker.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseQueueArn } from "../src/arn";
import { type ActionSpecification, type Link, type LinkAction, type LinkActionReport, type Platform, PlatformError, type Service } from "../src/platform";
import { CONSOLE_ACTIONS, READ_ACTIONS } from "../src/protocol";
import type { AssumeRoleRequest, SessionCredentials } from "../src/role";
import { type Sealed, type SealedPayload, createReplyKey, openSealed } from "../src/seal";
import { type ConsoleSettings, consoleSettingsOf } from "../src/settings";
import { type MoveTask, type OpenSqs, type ReceivedMessage, type Sqs, SqsError } from "../src/sqs";
import { EXECUTE_ACTION, type SyncActionOptions, type SyncAnswer, createSyncActionHandler } from "../src/syncAction";

export const APP_NRN = "organization=1:account=2:namespace=3:application=4";
export const LINK_ID = "lnk-1";
export const SERVICE_ID = "svc-1";
export const LINK_SPEC = "ls-connect";
export const ROLE_ARN = "arn:aws:iam::123456789012:role/nullplatform_test_sqs_console_role";
export const MAIN = parseQueueArn("arn:aws:sqs:us-east-1:123456789012:np-orders")!;
export const DLQ = parseQueueArn("arn:aws:sqs:us-east-1:123456789012:np-orders-dlq")!;
export const OTHER = parseQueueArn("arn:aws:sqs:us-east-1:123456789012:np-billing")!;
// Distinctive values: none of them may appear in a log or an answer.
export const SESSION: SessionCredentials = { accessKeyId: "ASIASESSIONKEYID0001", secretAccessKey: "sessionSecret/Example+Value01", sessionToken: "sessionToken/Example+Value0001" };
export const BODY = '{"orderId":"A-1","password":"hunter2","note":"distinctive-body-text"}';
/** The console's key pair in a tab. */
export const CLIENT = createReplyKey(Buffer.alloc(32, 0x11));

export const SPECS_DIR = resolve(import.meta.dir, "../../sqs/specs/links/connect/actions");
export interface SpecFile {
  name: string;
  slug: string;
  type: string;
  annotations: Record<string, unknown>;
  retryable: boolean;
  parallelize: boolean;
  parameters: { schema: Record<string, unknown> };
  results: { schema: Record<string, unknown> };
}
export const specOf = (slug: string): SpecFile => JSON.parse(readFileSync(resolve(SPECS_DIR, `${slug}.json.tpl`), "utf8")) as SpecFile;
/** The link specification's action specifications, as this repository publishes them. */
export const specifications = (): ActionSpecification[] => CONSOLE_ACTIONS.map((slug) => ({ id: `as-${slug}`, slug, annotations: specOf(slug).annotations }));

export const PARAMETERS: Record<string, Record<string, unknown>> = {
  "queue-overview": {},
  "read-dead-letters": { limit: 10 },
  "redrive-message": { message_id: "m-1" },
  "delete-message": { message_id: "m-1" },
  "start-redrive": {},
  "cancel-redrive": {},
};

type Attributes = Record<string, string>;

interface Stored {
  id: string;
  body: string;
  attributes: ReceivedMessage["attributes"];
  system: Record<string, string>;
  /** Hidden until this time. */
  until: number;
  handle?: string;
}

export const allowPolicy = (...arns: string[]) => JSON.stringify({ redrivePermission: "byQueue", sourceQueueArns: arns });

/** An error as SQS refuses with, and one where nobody knows. */
export const refusal = (code = "ACCESS_DENIED", status = 403) => new SqsError("SQS refused the request", status, code, true);
export const silence = () => new SqsError("SQS did not answer", 502, "SQS_UNREACHABLE", false);

/** Two queues in memory: enough of SQS for the worker's rules (what is hidden, for how long, and by whose handle). */
export function fakeQueues(now: () => number) {
  const calls: Array<{ op: string; queue?: string; arg?: unknown }> = [];
  const dead: Stored[] = [];
  const main: Stored[] = [];
  let serial = 0;
  const state = {
    tags: { "service-id": SERVICE_ID } as Record<string, string>,
    main: { VisibilityTimeout: "30", MessageRetentionPeriod: "345600", DelaySeconds: "0", ReceiveMessageWaitTimeSeconds: "0", MaximumMessageSize: "1048576", SqsManagedSseEnabled: "true", RedrivePolicy: JSON.stringify({ deadLetterTargetArn: DLQ.arn, maxReceiveCount: 5 }) } as Attributes,
    dlq: { MessageRetentionPeriod: "1209600", RedriveAllowPolicy: allowPolicy(MAIN.arn) } as Attributes,
    /** Overrides the DLQ's count of messages. */
    depth: undefined as { visible?: number; inFlight?: number; delayed?: number } | undefined,
    sources: { names: [MAIN.name], more: false },
    tasks: [] as MoveTask[],
    /** What a call does instead of answering: an error to throw, before or `after` it took effect. */
    fail: {} as Partial<Record<keyof Sqs, (call: number) => { error: unknown; after?: boolean } | undefined>>,
    messageHook: undefined as (() => void) | undefined,
  };
  const count: Record<string, number> = {};
  const add = (list: Stored[], message: Partial<Stored> = {}): Stored => {
    serial += 1;
    const stored: Stored = { id: `m-${serial}`, body: BODY, attributes: {}, until: 0, ...message, system: { SentTimestamp: "1766900000000", ApproximateFirstReceiveTimestamp: "1766900100000", ApproximateReceiveCount: "6", DeadLetterQueueSourceArn: MAIN.arn, SenderId: "AIDASENDERIDENTITY01", ...message.system } };
    list.push(stored);
    return stored;
  };
  const openSqs: OpenSqs = (_region, _credentials, meter) => {
    async function call<T>(op: keyof Sqs, queue: string | undefined, arg: unknown, work: () => T): Promise<T> {
      calls.push({ op, queue, arg });
      meter.count();
      count[op] = (count[op] ?? 0) + 1;
      const failure = state.fail[op]?.(count[op]!);
      if (failure && !failure.after) throw failure.error;
      const answer = work();
      if (failure) throw failure.error;
      return answer;
    }
    const byHandle = (handle: string) => dead.findIndex((message) => message.handle === handle);
    return {
      attributes: (queue) =>
        call("attributes", queue.name, undefined, () => {
          if (queue.arn !== DLQ.arn) return { ...state.main, ApproximateNumberOfMessages: String(main.length) };
          const hidden = dead.filter(({ until }) => until > now()).length;
          const { visible = dead.length - hidden, inFlight = hidden, delayed = 0 } = state.depth ?? {};
          return { ...state.dlq, ApproximateNumberOfMessages: String(visible), ApproximateNumberOfMessagesNotVisible: String(inFlight), ApproximateNumberOfMessagesDelayed: String(delayed) };
        }),
      tags: (queue) => call("tags", queue.name, undefined, () => state.tags),
      sources: (queue) => call("sources", queue.name, undefined, () => state.sources),
      receive: (queue, max, hiddenSeconds) =>
        call("receive", queue.name, { max, hiddenSeconds }, () =>
          dead
            .filter(({ until }) => until <= now())
            .slice(0, max)
            .map((message) => {
              message.until = now() + hiddenSeconds * 1000;
              message.handle = `handle-${message.id}-${(serial += 1)}`;
              return { id: message.id, handle: message.handle, body: message.body, attributes: message.attributes, system: message.system, bytes: Buffer.byteLength(message.body) };
            }),
        ),
      release: (queue, handles) =>
        call("release", queue.name, handles, () => {
          for (const handle of handles) {
            const found = dead[byHandle(handle)];
            if (found) found.until = 0;
          }
          return 0;
        }),
      send: (queue, message) =>
        call("send", queue.name, message, () => {
          const sent = add(main, { body: message.body, attributes: message.attributes });
          sent.id = `new-${sent.id}`;
          return sent.id;
        }),
      remove: (queue, handle) => call("remove", queue.name, handle, () => void (byHandle(handle) >= 0 && dead.splice(byHandle(handle), 1))),
      moveTasks: (queue) => call("moveTasks", queue.name, undefined, () => state.tasks.map((task) => ({ ...task }))),
      startMove: (queue, rate) =>
        call("startMove", queue.name, rate, () => {
          state.tasks.unshift({ handle: "task-handle", status: "RUNNING", moved: 0, toMove: dead.length, rate, startedAt: now(), failureReason: null });
        }),
      cancelMove: (handle) =>
        call("cancelMove", undefined, handle, () => {
          const task = state.tasks.find((item) => item.handle === handle)!;
          task.status = "CANCELLING";
          return task.moved;
        }),
    };
  };
  const ops = (op: string) => calls.filter((item) => item.op === op);
  return { state, calls, ops, dead, main, add: (message?: Partial<Stored>) => add(dead, message), openSqs, hidden: () => dead.filter(({ until }) => until > now()).map(({ id }) => id) };
}

export const task = (overrides: Partial<MoveTask> = {}): MoveTask => ({ handle: "task-handle", status: "RUNNING", moved: 5, toMove: 100, rate: 10, startedAt: Date.now() - 60_000, failureReason: null, ...overrides });

export interface SetupOptions {
  env?: Record<string, string>;
  link?: Partial<Link>;
  service?: Partial<Service>;
  serviceAttributes?: Record<string, unknown>;
  serviceSpecification?: string;
  grants?: (user: string, action: string, nrn: string) => boolean | Promise<boolean>;
  specifications?: (fresh: boolean) => ActionSpecification[];
  /** Calls that replace the fake's, by name. */
  platform?: (fake: Platform) => Partial<Platform>;
  assumeRole?: (request: AssumeRoleRequest) => Promise<SessionCredentials>;
  handler?: Partial<SyncActionOptions>;
}

export function setup(options: SetupOptions = {}) {
  /** The worker's clock: it stands still, but for its own pauses and what a test adds. */
  const clock = { now: Date.now() };
  const now = () => clock.now;
  const seen: string[] = [];
  const asked: string[] = [];
  const updates: LinkActionReport[] = [];
  const logs: string[] = [];
  const assumed: AssumeRoleRequest[] = [];
  const actions = new Map<string, LinkAction>();
  const queues = fakeQueues(now);
  const settings: ConsoleSettings = consoleSettingsOf({ SQS_CONSOLE_ROLE_ARN: ROLE_ARN, SQS_CONSOLE_ALLOW_WRITES: "1", SQS_CONSOLE_SHOW_BODIES: "1", ...options.env });
  const link: Link = { id: LINK_ID, status: "active", service_id: SERVICE_ID, specification_id: LINK_SPEC, entity_nrn: APP_NRN, attributes: { access_key_id: "AKIALINKKEYID0000001", secret_access_key: null }, ...options.link };
  const service: Service = { id: SERVICE_ID, status: "active", specification_id: "ss-sqs", attributes: { queue_arn: MAIN.arn, queue_url: "https://elsewhere.invalid/123456789012/np-orders", dlq_enabled: "enabled", dlq_arn: DLQ.arn, ...options.serviceAttributes }, ...options.service };

  function patch(actionId: string, { status, results }: LinkActionReport): LinkAction {
    seen.push(`patch ${status}`);
    const refuse = (http: number) => new PlatformError(`PATCH answered HTTP ${http}`, http);
    const action = actions.get(actionId);
    if (!action) throw refuse(404);
    const claim = status === "in_progress";
    if (action.status !== (claim ? "pending" : "in_progress")) throw refuse(409);
    if (claim && !(Date.parse(String(action.results?.execution_expires_at)) > now())) throw refuse(409);
    const slug = String(action.specification_id).slice(3);
    // A result that is not to be stored is refused, whatever it is but an error's code.
    if (READ_ACTIONS.has(slug as never) && results && JSON.stringify(results) !== JSON.stringify({ error: { code: (results.error as { code?: string })?.code } })) throw refuse(400);
    updates.push(structuredClone({ status, ...(results ? { results } : {}) }));
    const next = { ...action, status, results: claim ? action.results : (results ?? {}) };
    actions.set(actionId, next);
    return structuredClone(next);
  }

  const fake: Platform = {
    async isActionGranted(user, action, nrn) {
      asked.push(`${user} ${action} ${nrn}`);
      return options.grants ? options.grants(user, action, nrn) : true;
    },
    getService: async (id) => (seen.push(`service ${id}`), structuredClone(service)),
    getSpecification: async (id) => ({ id, slug: options.serviceSpecification ?? "aws-sqs" }),
    getLink: async (id) => (seen.push(`link ${id}`), structuredClone(link)),
    async getLinkAction(_linkId, id) {
      seen.push(`action ${id}`);
      const found = actions.get(id);
      if (!found) throw new PlatformError("not found", 404, "NOT_FOUND");
      return structuredClone(found);
    },
    async listLinkActionSpecifications(id, { fresh = false } = {}) {
      seen.push(`specifications ${id}${fresh ? " fresh" : ""}`);
      return (options.specifications ?? specifications)(fresh);
    },
    async listLinkActions(linkId, specificationId, { limit, offset }) {
      seen.push(`actions ${linkId} ${specificationId} ${offset}`);
      const all = [...actions.values()].filter((action) => action.link_id === linkId && action.specification_id === specificationId).reverse();
      return structuredClone(all.slice(offset, offset + limit));
    },
    updateLinkAction: async (_linkId, id, report) => void patch(id, report),
    claimSyncAction: async (_linkId, id) => patch(id, { status: "in_progress" }),
  };
  const sync = createSyncActionHandler({
    platform: { ...fake, ...options.platform?.(fake) },
    settings,
    assumeRole: async (request) => {
      assumed.push(request);
      return options.assumeRole ? options.assumeRole(request) : SESSION;
    },
    openSqs: queues.openSqs,
    log: (text) => void logs.push(text),
    now,
    sleep: async (ms) => {
      clock.now += ms;
      await new Promise<void>((done) => setImmediate(done));
    },
    ...options.handler,
  });

  let serial = 0;
  /** An action created and, when approved, reserved by `execute`; and its delivery. */
  function start(slug: string, parameters: Record<string, unknown> | undefined = PARAMETERS[slug], { action = {}, delivery = {}, id = `act-${(serial += 1)}` }: { action?: Partial<LinkAction>; delivery?: Record<string, unknown>; id?: string } = {}) {
    const timeout = specOf(CONSOLE_ACTIONS.includes(slug as never) ? slug : "queue-overview").annotations.timeout_ms as number;
    const expires = new Date(now() + timeout).toISOString();
    const input = READ_ACTIONS.has(slug as never) ? { execution_input: { reply_key: CLIENT.replyKey } } : {};
    actions.set(id, { id, link_id: LINK_ID, status: "pending", specification_id: `as-${slug}`, parameters, created_by: "u-1", created_at: new Date(now()).toISOString(), results: { ...input, execution_expires_at: expires }, ...action });
    const payload = { id, action: EXECUTE_ACTION, specification: { id: `as-${slug}`, slug }, link: { id: LINK_ID }, service: { id: SERVICE_ID }, created_by: "u-1", requested_by: "u-1", execution_expires_at: expires, ...delivery };
    return { id, payload };
  }
  async function run(slug: string, parameters?: Record<string, unknown>, startOptions?: Parameters<typeof start>[2]) {
    const { id, payload } = start(slug, parameters, startOptions);
    const answer = await sync(payload);
    return { id, payload, answer, action: actions.get(id)!, ...opened(id, answer) };
  }
  return { ...queues, queues, clock, now, sync, start, run, seen, asked, updates, logs, assumed, actions, settings };
}

/** What the tab reads: the data, or the error with its words. */
export function opened(id: string, answer: SyncAnswer): { data?: Record<string, unknown>; error?: { status?: number; code: string; message?: string } } {
  if (!answer.sealed) return answer.error ? { error: answer.error } : { data: answer };
  const payload = openSealed(answer.sealed as Sealed, CLIENT.privateKey, id) as SealedPayload;
  return payload.ok ? { data: payload.data as Record<string, unknown> } : { error: payload.error as { code: string } };
}
