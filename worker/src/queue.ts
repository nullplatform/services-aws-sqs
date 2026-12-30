/**
 * Which queue an action may touch, decided before the first message is. The service says which queue
 * it is (`queue_arn`) and names its dead-letter queue (`dlq_arn`); both are plain data that whoever
 * edits the service can write, so AWS confirms them: the queue carries this service's tag, its live
 * redrive policy names that dead-letter queue, and the dead-letter queue names the queue back in its
 * own redrive allow policy. A dead-letter queue that does not is never opened.
 */
import { type QueueRef, parseQueueArn } from "./arn";
import { type Link, type Platform, matchesSpecification } from "./platform";
import { CommandError } from "./protocol";
import type { ConsoleRole } from "./settings";
import type { Sqs } from "./sqs";

/** What the service says, checked as far as it can be without AWS. */
export interface Place {
  serviceId: string;
  main: QueueRef;
  /** The dead-letter queue the service declares; the session's policy is written with it. */
  declared?: QueueRef;
}

/** The queue the link's service is, in the console role's account. */
export async function locate(platform: Platform, link: Link, linkId: string, specifications: readonly string[], role: ConsoleRole): Promise<Place> {
  if (link.service_id === undefined || link.service_id === null || link.service_id === "") throw new CommandError(`link ${linkId} has no service`, 409, "LINK_NOT_READY");
  const service = await platform.getService(String(link.service_id));
  const specification = service.specification_id ? await platform.getSpecification(service.specification_id) : undefined;
  if (!matchesSpecification(specification?.slug, specifications)) throw new CommandError(`service ${service.id} is not an SQS queue`, 409, "NOT_A_QUEUE");
  const { queue_arn: arn, dlq_arn: dlqArn } = service.attributes ?? {};
  if (arn === undefined || arn === null || arn === "") throw new CommandError(`service ${service.id} has no queue yet`, 409, "NO_QUEUE");
  const main = parseQueueArn(arn);
  if (!main) throw new CommandError(`queue_arn of service ${service.id} is not the ARN of a queue`, 409, "NOT_A_QUEUE");
  if (main.accountId !== role.accountId || main.partition !== role.partition) throw new CommandError("the queue is in another AWS account than the console's role", 409, "QUEUE_IN_OTHER_ACCOUNT");
  const dlq = parseQueueArn(dlqArn);
  // SQS takes a dead-letter queue of the same account and region only: any other is not one.
  const near = dlq && dlq.accountId === main.accountId && dlq.region === main.region && dlq.partition === main.partition && dlq.arn !== main.arn;
  return { serviceId: String(service.id), main, ...(near ? { declared: dlq } : {}) };
}

export type Attributes = Record<string, string>;

const json = (text: string | undefined): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** An attribute that counts something. */
export const numberOf = (value: unknown): number => {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
};

/** The main queue as SQS has it, once its tag says that it is this service's. */
export async function openMain(sqs: Sqs, { main, serviceId }: Place): Promise<Attributes> {
  const [tags, attributes] = await Promise.all([sqs.tags(main), sqs.attributes(main)]);
  if (tags["service-id"] !== serviceId) throw new CommandError("the queue does not carry this service's tag (service-id): it was not created by this service", 409, "QUEUE_NOT_OF_SERVICE");
  return attributes;
}

export interface Dlq {
  queue: QueueRef;
  attributes: Attributes;
  /** The names of the queues that send their failures here. */
  sources: string[];
  /** Whether a queue other than the action's is one of them. */
  shared: boolean;
}

/** The live redrive policy of a queue: its dead-letter queue's ARN, when it has one, and the receives it takes to get there. */
export function redriveOf(attributes: Attributes): { target?: string; maxReceives: number } {
  const policy = json(attributes.RedrivePolicy);
  return { target: typeof policy.deadLetterTargetArn === "string" ? policy.deadLetterTargetArn : undefined, maxReceives: numberOf(policy.maxReceiveCount) };
}

/** Everything in a dead-letter queue: a read moves messages from visible to in flight, and the depth must not drop because of it. */
export const depthOf = (attributes: Attributes): number => numberOf(attributes.ApproximateNumberOfMessages) + numberOf(attributes.ApproximateNumberOfMessagesNotVisible) + numberOf(attributes.ApproximateNumberOfMessagesDelayed);

/** The dead-letter queue, once the main queue and it name each other. Nothing is received from it here. */
export async function openDlq(sqs: Sqs, { main, declared }: Place, attributes: Attributes): Promise<Dlq> {
  const { target } = redriveOf(attributes);
  if (!target) throw new CommandError("the queue has no dead-letter queue", 409, "NO_DLQ");
  if (!declared || target !== declared.arn) throw new CommandError("the queue's dead-letter queue is not the one its service declares; update the service to apply it", 409, "DLQ_CHANGED");
  const own = await sqs.attributes(declared);
  const allow = json(own.RedriveAllowPolicy);
  const allowed = allow.redrivePermission === "byQueue" && Array.isArray(allow.sourceQueueArns) && allow.sourceQueueArns.includes(main.arn);
  if (!allowed) throw new CommandError("the dead-letter queue does not name this queue: set its redrive allow policy to 'By queue' and add this queue's ARN to its source queues", 403, "DLQ_NOT_SHARED_WITH_QUEUE");
  // Receives add up across queues: reading it could push its messages on to a third one.
  if (redriveOf(own).target) throw new CommandError("the dead-letter queue has a dead-letter queue of its own: reading it could move its messages there", 409, "DLQ_HAS_REDRIVE");
  const { names, more } = await sqs.sources(declared);
  return { queue: declared, attributes: own, sources: names, shared: more || names.some((name) => name !== main.name) };
}
