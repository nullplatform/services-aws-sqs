/**
 * A queue as the worker knows it: from its ARN, checked, and from nothing else. The address requests
 * go to and the queue's URL are built here from the ARN's parts. The service's `queue_url` attribute
 * is never used: a URL is where the SDK sends signed requests, and whoever edits it would choose where.
 */
export interface QueueRef {
  arn: string;
  partition: string;
  region: string;
  accountId: string;
  name: string;
  fifo: boolean;
  url: string;
}

const QUEUE_ARN = /^arn:(aws|aws-cn|aws-us-gov):sqs:([a-z]{2}(?:-[a-z]+){1,3}-\d{1,2}):(\d{12}):([A-Za-z0-9_-]{1,80}|[A-Za-z0-9_-]{1,75}\.fifo)$/;

/** The domain of a partition's services. */
export const awsDomain = (partition: string): string => (partition === "aws-cn" ? "amazonaws.com.cn" : "amazonaws.com");

/** SQS's own address in a queue's region. */
export const sqsEndpoint = ({ region, partition }: Pick<QueueRef, "region" | "partition">): string => `https://sqs.${region}.${awsDomain(partition)}`;

/** The queue an ARN names; undefined when it is not the ARN of a queue. */
export function parseQueueArn(value: unknown): QueueRef | undefined {
  const parts = typeof value === "string" ? QUEUE_ARN.exec(value) : null;
  if (!parts) return undefined;
  const [arn, partition, region, accountId, name] = parts as unknown as [string, string, string, string, string];
  return { arn, partition, region, accountId, name, fifo: name.endsWith(".fifo"), url: `${sqsEndpoint({ region, partition })}/${accountId}/${name}` };
}
