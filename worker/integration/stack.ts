/**
 * Everything the worker talks to, on this machine: SQS is ElasticMQ in a container, and STS and
 * service-api are stand-ins written here. The worker itself is the real one, a process driven over
 * the agent's gRPC protocol.
 *
 * What stands between the worker and ElasticMQ does what AWS does and ElasticMQ does not: every
 * call is held to the session policy the worker asked STS for, and a dead-letter queue answers its
 * redrive allow policy. It is not IAM: what a real role and its keys allow only AWS can tell.
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { CreateQueueCommand, DeleteQueueCommand, GetQueueAttributesCommand, ListQueuesCommand, ReceiveMessageCommand, SQSClient, SendMessageCommand, type SendMessageCommandInput } from "@aws-sdk/client-sqs";
import { type PluginTestClient, startPluginProcess } from "@nullplatform/plugin/testing";

export const ACCOUNT = "123456789012";
export const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/console`;
export const arnOf = (name: string) => `arn:aws:sqs:us-east-1:${ACCOUNT}:${name}`;
export const nameOf = (address: string) => address.split(/[/:]/).at(-1)!;
const IMAGE = "softwaremill/elasticmq:1.7.1";
const ELASTICMQ_CONF = resolve(import.meta.dir, "elasticmq.conf");
const SPECS = resolve(import.meta.dir, "../../sqs/specs/links/connect/actions");
/** The ports of the stand-ins: free ones, or consecutive from TEST_PORT. */
const portOf = (index: number) => (process.env.TEST_PORT ? Number(process.env.TEST_PORT) + index : 0);

type Json = Record<string, unknown>;

/** ElasticMQ: the one at ELASTICMQ_URL, or a container of its own that `stop` removes. */
export async function startElasticMq(): Promise<{ url: string; stop(): void }> {
  if (process.env.ELASTICMQ_URL) return { url: process.env.ELASTICMQ_URL, stop: () => {} };
  const docker = (...args: string[]) => {
    const { exitCode, stdout, stderr } = Bun.spawnSync(["docker", ...args]);
    if (exitCode) throw new Error(`docker ${args[0]}: ${stderr.toString()}`);
    return stdout.toString().trim();
  };
  const id = docker("run", "-d", "--rm", ...(process.env.TEST_CONTAINER ? ["--name", process.env.TEST_CONTAINER] : []), "-p", "127.0.0.1::9324", "-v", `${ELASTICMQ_CONF}:/opt/elasticmq.conf:ro`, IMAGE);
  const url = `http://${docker("port", id, "9324/tcp").split("\n")[0]}`;
  const stop = () => void docker("rm", "-f", "-v", id);
  for (let tries = 0; tries < 100; tries += 1) {
    if (await fetch(url).then(() => true, () => false)) return { url, stop };
    await Bun.sleep(100);
  }
  stop();
  throw new Error("ElasticMQ did not start");
}

interface Statement {
  Action: string[];
  Resource: string | string[];
}

export interface Queues {
  client: SQSClient;
  /** The redrive allow policy of each queue, by name. */
  allow: Map<string, unknown>;
  /** The calls the worker made: `ReceiveMessage np-orders-dlq`. */
  calls: string[];
  /** Calls the session's policy did not allow. */
  denied: string[];
  /** What to do with a call instead of passing it on: `drop` does it and answers a 500. */
  tamper?: (op: string, body: Json) => "drop" | "refuse" | undefined;
}

/** STS's AssumeRole, and SQS held to the policy of each session it gave. */
function startAws(elastic: string) {
  const sessions = new Map<string, Statement[]>();
  const sts = Bun.serve({
    hostname: "127.0.0.1",
    port: portOf(1),
    async fetch(request) {
      const form = new URLSearchParams(await request.text());
      const policy = form.get("Policy") ?? "";
      if (form.get("Action") !== "AssumeRole" || form.get("RoleArn") !== ROLE_ARN || !policy || policy.length > 2_048 || form.get("DurationSeconds") !== "900") return new Response("<ErrorResponse><Error><Code>AccessDenied</Code><Message>no</Message></Error></ErrorResponse>", { status: 403 });
      const key = `ASIA${String(sessions.size + 1).padStart(16, "0")}`;
      sessions.set(key, (JSON.parse(policy) as { Statement: Statement[] }).Statement);
      return new Response(
        `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>${key}</AccessKeyId><SecretAccessKey>secret-of-${key}</SecretAccessKey><SessionToken>token-of-${key}</SessionToken><Expiration>${new Date(Date.now() + 900_000).toISOString()}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
        { headers: { "content-type": "text/xml" } },
      );
    },
  });

  const queues: Queues = { client: new SQSClient({ region: "us-east-1", endpoint: elastic, credentials: { accessKeyId: "test", secretAccessKey: "test" } }), allow: new Map(), calls: [], denied: [] };
  let source = "";
  const refuse = (type: string, status = 400) => Response.json({ __type: `com.amazonaws.sqs#${type}`, message: "no" }, { status });
  const sqs = Bun.serve({
    hostname: "127.0.0.1",
    port: portOf(0),
    async fetch(request) {
      const op = (request.headers.get("x-amz-target") ?? "").replace("AmazonSQS.", "");
      const text = await request.text();
      const body = JSON.parse(text) as Json;
      if (op === "StartMessageMoveTask") source = String(body.SourceArn);
      const arn = body.QueueUrl ? arnOf(nameOf(String(body.QueueUrl))) : String(body.SourceArn ?? source);
      queues.calls.push(`${op} ${nameOf(arn)}`);
      const key = /Credential=(\w+)\//.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
      const token = request.headers.get("x-amz-security-token");
      const may = (name: string, on: string) => (sessions.get(key) ?? []).some(({ Action, Resource }) => Action.includes(`sqs:${name}`) && [Resource].flat().includes(on));
      const needed = op === "StartMessageMoveTask" ? [op, "ReceiveMessage", "DeleteMessage"] : [op.replace("ChangeMessageVisibilityBatch", "ChangeMessageVisibility")];
      if (token !== `token-of-${key}` || !needed.every((name) => may(name, arn))) {
        queues.denied.push(`${op} ${nameOf(arn)}`);
        return refuse("AccessDeniedException", 403);
      }
      const tampered = queues.tamper?.(op, body);
      if (tampered === "refuse") return refuse("AccessDeniedException", 403);
      const answer = await fetch(elastic, { method: "POST", headers: { "x-amz-target": `AmazonSQS.${op}`, "content-type": "application/x-amz-json-1.0" }, body: text });
      if (tampered === "drop") return refuse("InternalFailure", 500);
      const result = (await answer.json()) as Json;
      if (op === "GetQueueAttributes" && answer.ok) {
        const allow = queues.allow.get(nameOf(arn));
        result.Attributes = { MaximumMessageSize: "1048576", MessageRetentionPeriod: "345600", SqsManagedSseEnabled: "true", ...(result.Attributes as Json), ...(allow ? { RedriveAllowPolicy: JSON.stringify(allow) } : {}) };
      }
      return Response.json(result, { status: answer.status });
    },
  });
  return { queues, sessions, sqsUrl: sqs.url.origin, stsUrl: sts.url.origin, stop: () => (sqs.stop(true), sts.stop(true)) };
}

interface Action extends Json {
  id: string;
  link_id: string;
  status: string;
  specification_id: string;
  parameters: Json;
  results: Json;
  created_by: string;
}

export interface Service {
  id: string;
  attributes: Json;
}

export const USER = "u-1";
/** The console's page, in a harness, is of another origin. */
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
const NRN = "organization=1:account=2:namespace=3:application=4";

/**
 * service-api: the link and its service, the action specifications of this repository, and the
 * actions with the moves a sync one takes. `execute` reserves the run and hands it to `deliver`.
 */
function startServiceApi(services: Map<string, Service>, deliver: (context: Json) => Promise<unknown>) {
  const specifications = readdirSync(SPECS).map((file) => {
    const { slug, name, type, annotations, parameters, results } = JSON.parse(readFileSync(resolve(SPECS, file), "utf8")) as Json;
    return { id: `as-${slug as string}`, slug: slug as string, name, type, annotations: annotations as Json, parameters, results };
  });
  const actions = new Map<string, Action>();
  const state = { grants: (_user: string, _action: string) => true, needsApproval: false };
  const linkOf = (id: string) => ({ id, slug: `link-${id}`, name: `link-${id}`, status: "active", service_id: services.get(id)?.id, specification_id: "ls-1", entity_nrn: NRN, attributes: { access_key_id: "AKIATEST", secret_access_key: null } });
  const serviceOf = (id: string) => {
    const service = [...services.values()].find((item) => item.id === id);
    return service && { ...service, slug: service.id, name: service.id, status: "active", specification_id: "ss-1", entity_nrn: NRN };
  };
  const answer = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });
  const refuse = (status: number, message: string) => answer({ statusCode: status, code: "TEST", message }, status);

  async function execute(action: Action, body: Json): Promise<Response> {
    if (action.status !== "pending") return refuse(409, `the action is ${action.status}`);
    if (Date.parse(String(action.results.execution_expires_at)) > Date.now()) return refuse(409, "the action is being executed");
    const specification = specifications.find(({ id }) => id === action.specification_id)!;
    const expires = new Date(Date.now() + (specification.annotations.timeout_ms as number)).toISOString();
    action.results = { ...(body.execution_input ? { execution_input: body.execution_input } : {}), execution_expires_at: expires };
    const service = services.get(action.link_id)!;
    const results = await deliver({ action: "service:action:execute", id: action.id, type: "custom", entity_nrn: NRN, created_by: action.created_by, requested_by: USER, specification: { id: specification.id, slug: specification.slug }, link: { id: action.link_id, entity_nrn: NRN, specification: { id: "ls-1", slug: "create-aws-sqs-link" } }, service: { id: service.id, specification: { id: "ss-1", slug: "aws-sqs" } }, execution_expires_at: expires });
    if (action.status === "pending" && action.results.execution_expires_at === expires) action.results = {};
    return answer({ ...action, results });
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: portOf(2),
    idleTimeout: 60,
    async fetch(request) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      const { pathname, searchParams } = new URL(request.url);
      const [, kind, id = "", child, childId, verb] = pathname.split("/");
      const body = request.method === "GET" ? {} : ((await request.json().catch(() => ({}))) as Json);
      if (kind === "token") return answer({ access_token: "test-token", expires_in: 3600 });
      if (kind === "authz") return answer({ granted: state.grants(searchParams.get("user_id")!, searchParams.get("action")!) });
      if (kind === "application") return answer({ id, name: "Orders" });
      if (kind === "approval") {
        const waiting = actions.get(searchParams.get("entity_id") ?? "");
        const found = id === "action" ? (state.needsApproval ? [{ id: "rule-1", dimensions: {} }] : []) : waiting?.held ? [{ id: `apr-${waiting.id}` }] : [];
        return answer({ paging: { offset: 0, limit: 100 }, results: found });
      }
      if (kind === "service_specification") return answer({ id, slug: "aws-sqs", name: "AWS SQS" });
      if (kind === "link_specification") return child ? answer({ paging: { offset: 0, limit: 100 }, results: specifications }) : answer({ id, slug: "create-aws-sqs-link" });
      if (kind === "service" && serviceOf(id)) return answer(serviceOf(id));
      if (kind === "link" && !id) return answer({ paging: { offset: 0, limit: 100 }, results: [...services.keys()].map(linkOf) });
      if (kind !== "link" || !services.has(id)) return refuse(404, "not found");
      if (!child) return answer(linkOf(id));
      if (request.method === "POST" && !childId) {
        const action: Action = { id: crypto.randomUUID(), link_id: id, status: state.needsApproval ? "pending_create" : "pending", specification_id: String(body.specification_id), parameters: (body.parameters ?? {}) as Json, results: {}, created_by: USER, held: state.needsApproval, created_at: new Date().toISOString() };
        actions.set(action.id, action);
        return answer(action, 201);
      }
      const action = actions.get(childId ?? "");
      if (!action) return child === "action" && !childId ? answer({ paging: { offset: 0, limit: 100 }, results: [...actions.values()].filter((item) => item.link_id === id && ["created_by", "status", "specification_id"].every((name) => (searchParams.get(name) ?? item[name]) === item[name])).reverse().slice(Number(searchParams.get("offset") ?? 0)).slice(0, Number(searchParams.get("limit") ?? 30)) }) : refuse(404, "not found");
      if (request.method === "POST" && verb === "execute") return execute(action, body);
      if (request.method === "PATCH") {
        const claim = body.status === "in_progress";
        if (action.status !== (claim ? "pending" : "in_progress") || (claim && !(Date.parse(String(action.results.execution_expires_at)) > Date.now()))) return refuse(409, "conflict");
        Object.assign(action, { status: body.status }, claim ? {} : { results: body.results ?? {} });
      }
      return answer(action);
    },
  });
  /** Grants every action that waits for its approval. */
  const approve = () => actions.forEach((action) => action.status === "pending_create" && (action.status = "pending"));
  return { url: server.url.origin, actions, state, approve, stop: () => server.stop(true) };
}

export interface Stack {
  queues: Queues;
  api: ReturnType<typeof startServiceApi>;
  worker: PluginTestClient;
  /** What the worker wrote, on stdout and stderr. */
  log: string[];
  /** Creates a queue and its dead-letter queue, tagged and naming each other, and a link to them. */
  addQueue(name: string, options?: { fifo?: boolean; dlq?: string; allow?: string[] | null }): Promise<{ linkId: string; main: string; dlq: string }>;
  send(queue: string, body: string, more?: Partial<SendMessageCommandInput>): Promise<void>;
  /** Moves what is in a queue to its dead-letter queue, as a consumer that fails does. */
  failAll(queue: string): Promise<void>;
  /** The messages a queue holds, read without hiding them. */
  peek(queue: string): Promise<Array<{ id: string; body: string; attributes: Json; system: Json }>>;
  /** How many messages of a queue are hidden now. */
  hidden(queue: string): Promise<number>;
  stop(): Promise<void>;
}

/** Starts it all. `command`: the compiled worker; its source, run by bun, without one. */
export async function startStack({ command, env = {} }: { command?: string; env?: Record<string, string> } = {}): Promise<Stack> {
  const elastic = await startElasticMq();
  const aws = startAws(elastic.url);
  const services = new Map<string, Service>();
  const log: string[] = [];
  /** The worker needs service-api's address to start, and service-api delivers to the worker. */
  const agent: { worker?: PluginTestClient } = {};
  const api = startServiceApi(services, async (context) => {
    const { result } = await agent.worker!.execute({ notification: context });
    if (!result?.success) return { error: { code: "dispatch_error" } };
    return JSON.parse((result.data as { stdout: string }).stdout) as unknown;
  });
  const { client } = aws.queues;
  const url = (name: string) => `${elastic.url}/${ACCOUNT}/${name}`;

  /** Bun runs the source; the compiled worker is run as it is. */
  const spawn = (args: string[], options: { cwd?: string; env?: Record<string, string | undefined> }) => {
    const child = Bun.spawn(command ? [command] : args, { ...options, stdout: "pipe", stderr: "pipe" });
    const [seen, stderr] = child.stderr.tee();
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of seen) log.push(decoder.decode(chunk));
    })();
    return { ...child, stdout: child.stdout, stderr, exited: child.exited, kill: () => child.kill() };
  };
  const worker = await startPluginProcess(
    resolve(import.meta.dir, "../src/index.ts"),
    {
      env: {
        NP_PACKAGE_NAME: "sqs",
        NP_API_KEY: "test",
        NP_API_URL: api.url,
        SQS_CONSOLE_ROLE_ARN: ROLE_ARN,
        SQS_CONSOLE_ALLOW_WRITES: "1",
        SQS_CONSOLE_SHOW_BODIES: "1",
        SQS_CONSOLE_TEST_SQS_ENDPOINT: aws.sqsUrl,
        SQS_CONSOLE_TEST_STS_ENDPOINT: aws.stsUrl,
        AWS_ACCESS_KEY_ID: "worker",
        AWS_SECRET_ACCESS_KEY: "worker",
        AWS_CONFIG_FILE: "/dev/null",
        AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
        ...env,
      },
    },
    spawn as never,
  );

  agent.worker = worker;

  const receive = async (queue: string, VisibilityTimeout: number) => (await client.send(new ReceiveMessageCommand({ QueueUrl: url(queue), MaxNumberOfMessages: 10, VisibilityTimeout, MessageAttributeNames: ["All"], MessageSystemAttributeNames: ["All"] }))).Messages ?? [];
  const count = async (queue: string, name: "ApproximateNumberOfMessages" | "ApproximateNumberOfMessagesNotVisible") => Number((await client.send(new GetQueueAttributesCommand({ QueueUrl: url(queue), AttributeNames: [name] }))).Attributes?.[name]);
  return {
    queues: aws.queues,
    api,
    worker,
    log,
    async addQueue(name, { fifo = false, dlq = `${name}-dlq`, allow } = {}) {
      const suffix = fifo ? ".fifo" : "";
      const [main, dead] = [`${name}${suffix}`, `${dlq}${suffix}`];
      const attributes = fifo ? { FifoQueue: "true", ContentBasedDeduplication: "true" } : {};
      await client.send(new CreateQueueCommand({ QueueName: dead, Attributes: attributes }));
      const linkId = `lnk-${name}`;
      const service = { id: `svc-${name}`, attributes: { queue_arn: arnOf(main), queue_url: "http://127.0.0.1:1/never-used", queue_name: main, dlq_enabled: "enabled", dlq_arn: arnOf(dead), aws_region: "us-east-1" } };
      await client.send(new CreateQueueCommand({ QueueName: main, Attributes: { ...attributes, RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arnOf(dead), maxReceiveCount: 1 }) }, tags: { "service-id": service.id } }));
      if (allow !== null) aws.queues.allow.set(dead, { redrivePermission: "byQueue", sourceQueueArns: allow ?? [arnOf(main)] });
      services.set(linkId, service);
      return { linkId, main, dlq: dead };
    },
    send: async (queue, body, more) => void (await client.send(new SendMessageCommand({ QueueUrl: url(queue), MessageBody: body, ...more }))),
    async failAll(queue) {
      // Received once and shown again at once: the next receive sends them to the dead-letter queue.
      for (let quiet = 0; quiet < 2; ) quiet = (await receive(queue, 0)).length ? 0 : quiet + 1;
    },
    peek: async (queue) => (await receive(queue, 0)).map((message) => ({ id: message.MessageId!, body: message.Body!, attributes: (message.MessageAttributes ?? {}) as Json, system: (message.Attributes ?? {}) as Json })),
    hidden: (queue) => count(queue, "ApproximateNumberOfMessagesNotVisible"),
    async stop() {
      worker.stop();
      for (const address of (await client.send(new ListQueuesCommand({}))).QueueUrls ?? []) if (process.env.ELASTICMQ_URL) await client.send(new DeleteQueueCommand({ QueueUrl: url(nameOf(address)) }));
      api.stop();
      aws.stop();
      elastic.stop();
    },
  };
}
