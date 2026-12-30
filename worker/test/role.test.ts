import { describe, expect, test } from "bun:test";
import { parseQueueArn, sqsEndpoint } from "../src/arn";
import { CONSOLE_ACTIONS } from "../src/protocol";
import { SESSION_POLICY_MAX, roleSessionName, sessionPolicy } from "../src/role";
import { DLQ, MAIN } from "./support";

const READS = ["sqs:GetQueueAttributes", "sqs:ListQueueTags", "sqs:ListDeadLetterSourceQueues", "sqs:ListMessageMoveTasks"];
const statements = (...args: Parameters<typeof sessionPolicy>) => (JSON.parse(sessionPolicy(...args)) as { Statement: Array<{ Effect: string; Action: string[]; Resource: unknown; Condition?: unknown }> }).Statement;

describe("the session of each action", () => {
  test("its own calls, on its own queue and dead-letter queue, and nothing else", () => {
    const dlqActions: Record<string, string[]> = {
      "read-dead-letters": ["sqs:ReceiveMessage", "sqs:ChangeMessageVisibility"],
      "redrive-message": ["sqs:ReceiveMessage", "sqs:ChangeMessageVisibility", "sqs:DeleteMessage"],
      "delete-message": ["sqs:ReceiveMessage", "sqs:ChangeMessageVisibility", "sqs:DeleteMessage"],
      "start-redrive": ["sqs:StartMessageMoveTask", "sqs:ReceiveMessage", "sqs:DeleteMessage"],
      "cancel-redrive": ["sqs:CancelMessageMoveTask", "sqs:ReceiveMessage", "sqs:DeleteMessage"],
    };
    for (const action of CONSOLE_ACTIONS) {
      const [checks, ...rest] = statements(action, MAIN, DLQ);
      expect([action, checks]).toEqual([action, { Effect: "Allow", Action: READS, Resource: [MAIN.arn, DLQ.arn] }]);
      const sqs = rest.filter(({ Condition }) => !Condition);
      expect([action, sqs]).toEqual([
        action,
        [...(dlqActions[action] ? [{ Effect: "Allow", Action: dlqActions[action]!, Resource: DLQ.arn }] : []), ...(["redrive-message", "start-redrive"].includes(action) ? [{ Effect: "Allow", Action: ["sqs:SendMessage"], Resource: MAIN.arn }] : [])],
      ]);
      const kms = rest.filter(({ Condition }) => Condition);
      expect([action, kms.length]).toEqual([action, ["queue-overview", "cancel-redrive"].includes(action) ? 0 : 1]);
      for (const statement of kms) expect(statement).toMatchObject({ Action: ["kms:Decrypt", "kms:GenerateDataKey"], Condition: { StringEquals: { "kms:ViaService": "sqs.us-east-1.amazonaws.com" } } });
      // Never what changes a queue, nor messages of the queue itself.
      expect(JSON.stringify(rest)).not.toMatch(/Purge|DeleteQueue|SetQueue|AddPermission|\*"\]|iam:|s3:/);
      expect(sqs.filter(({ Resource, Action }) => Resource === MAIN.arn && Action.some((name) => name !== "sqs:SendMessage"))).toEqual([]);
    }
  });

  test("without a dead-letter queue, reads of the queue alone", () => {
    for (const action of CONSOLE_ACTIONS) expect(statements(action, MAIN)).toEqual([{ Effect: "Allow", Action: READS, Resource: MAIN.arn }]);
  });

  test("the longest names fit what STS takes", () => {
    const long = parseQueueArn(`arn:aws-us-gov:sqs:us-gov-east-1:123456789012:${"n".repeat(80)}`)!;
    const dlq = parseQueueArn(`arn:aws-us-gov:sqs:us-gov-east-1:123456789012:${"d".repeat(80)}`)!;
    for (const action of CONSOLE_ACTIONS) expect(sessionPolicy(action, long, dlq).length).toBeLessThanOrEqual(SESSION_POLICY_MAX);
  });

  test("the session is named after the action, in what STS takes", () => {
    expect(roleSessionName("7c1f0b2e-1111-4222-8333-444455556666")).toBe("queue-console-7c1f0b2e-1111-4222-8333-444455556666");
    expect(roleSessionName(`${"a".repeat(80)}/x`)).toMatch(/^[\w+=,.@-]{2,64}$/);
  });
});

describe("a queue's ARN", () => {
  test("gives its address, whatever the partition", () => {
    expect(MAIN).toMatchObject({ partition: "aws", region: "us-east-1", accountId: "123456789012", name: "np-orders", fifo: false, url: "https://sqs.us-east-1.amazonaws.com/123456789012/np-orders" });
    expect(parseQueueArn("arn:aws-cn:sqs:cn-north-1:123456789012:np-a.fifo")).toMatchObject({ fifo: true, url: "https://sqs.cn-north-1.amazonaws.com.cn/123456789012/np-a.fifo" });
    expect(sqsEndpoint({ region: "us-gov-west-1", partition: "aws-us-gov" })).toBe("https://sqs.us-gov-west-1.amazonaws.com");
  });

  test("anything else is not one", () => {
    for (const value of [undefined, null, 7, "", "np-orders", "https://sqs.us-east-1.amazonaws.com/123456789012/np-orders", "arn:aws:sqs:us-east-1:123456789012:", "arn:aws:sqs:us-east-1:123456789012:a/b", "arn:aws:sqs:evil.example.com/:123456789012:a", "arn:aws:sqs:us-east-1:12345678901:a", "arn:aws:sqs:us-east-1:123456789012:a\n", "arn:aws:sqs:us-east-1:123456789012:a.fifo.x", `arn:aws:sqs:us-east-1:123456789012:${"a".repeat(81)}`, "arn:aws:sns:us-east-1:123456789012:a", "arn:aws:sqs:*:123456789012:a"]) expect([value, parseQueueArn(value)]).toEqual([value, undefined]);
  });
});
