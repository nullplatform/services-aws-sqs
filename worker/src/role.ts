/**
 * The console's AWS identity: one IAM role per AWS account (sqs/specs/requirements/aws/console.tf),
 * assumed with the worker's own identity for one short session per action, never reused. The role
 * reaches every queue the service manages; the session's policy narrows it to the action's queue and
 * its dead-letter queue, and to what that action does with them. The application's key is never read.
 *
 * Adapted from nullplatform/services-s-3 worker/src/role.ts (a4106b3), which assumes a role per link.
 */
import { fromNodeProviderChain, fromTemporaryCredentials } from "@aws-sdk/credential-providers";
import type { Action } from "./protocol";
import { type QueueRef, awsDomain } from "./arn";

/** A role session's credentials; never logged, never returned. */
export interface SessionCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface AssumeRoleRequest {
  roleArn: string;
  sessionName: string;
  durationSeconds: number;
  region: string;
  /** The session policy, JSON: the session holds what the role and this both allow. */
  policy: string;
}

/** One STS AssumeRole: the session's credentials, never cached. */
export type AssumeRole = (request: AssumeRoleRequest) => Promise<SessionCredentials>;

/** STS's minimum, and more than any action needs. */
export const ROLE_SESSION_SECONDS = 900;

/** The most characters STS takes in a session policy. */
export const SESSION_POLICY_MAX = 2_048;

/** `queue-console-<action id>` in the characters and length STS accepts: what CloudTrail shows. */
export function roleSessionName(actionId: string): string {
  return `queue-console-${actionId}`.replace(/[^\w+=,.@-]/g, "-").slice(0, 64);
}

/** What every action reads before it does anything. */
const CHECKS = ["GetQueueAttributes", "ListQueueTags", "ListDeadLetterSourceQueues", "ListMessageMoveTasks"];

/** What each action does besides: on the dead-letter queue, and on the queue its messages go back to. */
const SESSION: Record<Action, { dlq: string[]; main: string[]; kms: boolean }> = {
  "queue-overview": { dlq: [], main: [], kms: false },
  "read-dead-letters": { dlq: ["ReceiveMessage", "ChangeMessageVisibility"], main: [], kms: true },
  "redrive-message": { dlq: ["ReceiveMessage", "ChangeMessageVisibility", "DeleteMessage"], main: ["SendMessage"], kms: true },
  "delete-message": { dlq: ["ReceiveMessage", "ChangeMessageVisibility", "DeleteMessage"], main: [], kms: true },
  // SQS moves the messages with the caller's permissions: these are the ones AWS lists as the minimum.
  "start-redrive": { dlq: ["StartMessageMoveTask", "ReceiveMessage", "DeleteMessage"], main: ["SendMessage"], kms: true },
  "cancel-redrive": { dlq: ["CancelMessageMoveTask", "ReceiveMessage", "DeleteMessage"], main: [], kms: false },
};

/** The session policy of one action on one queue and, when it declares one, its dead-letter queue: nothing else is reachable. */
export function sessionPolicy(action: Action, main: QueueRef, dlq?: QueueRef): string {
  const { dlq: onDlq, main: onMain, kms } = SESSION[action];
  const allow = (actions: string[], resource: string | string[]) => ({ Effect: "Allow", Action: actions.map((name) => `sqs:${name}`), Resource: resource });
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      allow(CHECKS, dlq ? [main.arn, dlq.arn] : main.arn),
      ...(dlq && onDlq.length ? [allow(onDlq, dlq.arn)] : []),
      ...(dlq && onMain.length ? [allow(onMain, main.arn)] : []),
      // The keys the role itself may use, and only through SQS.
      ...(dlq && kms ? [{ Effect: "Allow", Action: ["kms:Decrypt", "kms:GenerateDataKey"], Resource: "*", Condition: { StringEquals: { "kms:ViaService": `sqs.${main.region}.${awsDomain(main.partition)}` } } }] : []),
    ],
  });
}

/** How long one try of STS may take to connect or answer. */
const STS_TIMEOUT_MS = 3_000;

/**
 * AssumeRole with the worker's own identity as the source, through a bounded default chain.
 * `endpoint` is the tests' stand-in; without it, STS's own regional address, whatever the environment says.
 */
export function createAssumeRole({ endpoint }: { endpoint?: string } = {}): AssumeRole {
  // Built once: the chain caches the worker's credentials and refreshes them when they expire.
  const source = fromNodeProviderChain({ timeout: 1500, maxRetries: 0 });
  return async ({ roleArn, sessionName, durationSeconds, region, policy }) => {
    const provider = fromTemporaryCredentials({
      params: { RoleArn: roleArn, RoleSessionName: sessionName, DurationSeconds: durationSeconds, Policy: policy },
      masterCredentials: source,
      clientConfig: {
        region,
        endpoint: endpoint ?? `https://sts.${region}.${awsDomain(roleArn.split(":")[1]!)}`,
        useFipsEndpoint: false,
        useDualstackEndpoint: false,
        maxAttempts: 2,
        requestHandler: { connectionTimeout: STS_TIMEOUT_MS, requestTimeout: STS_TIMEOUT_MS, throwOnRequestTimeout: true },
      },
    });
    const { accessKeyId, secretAccessKey, sessionToken } = await provider();
    return { accessKeyId, secretAccessKey, sessionToken };
  };
}
