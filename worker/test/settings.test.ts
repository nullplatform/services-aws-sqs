import { describe, expect, test } from "bun:test";
import { SettingError, consoleSettingsOf } from "../src/settings";

const ROLE = "arn:aws:iam::123456789012:role/path/console";

describe("the console's settings", () => {
  test("unset or blank: no role, nothing that changes or shows a message, the default limits", () => {
    for (const blank of [undefined, "", "  "]) {
      const env = Object.fromEntries(["ROLE_ARN", "SPECIFICATIONS", "ALLOW_WRITES", "SHOW_BODIES", "MASK_FIELDS", "MAX_CONCURRENT_REQUESTS", "REDRIVE_MAX_MESSAGES", "DAILY_REQUESTS", "TEST_SQS_ENDPOINT", "TEST_STS_ENDPOINT"].map((name) => [`SQS_CONSOLE_${name}`, blank]));
      expect(consoleSettingsOf(env)).toEqual({ role: undefined, specifications: ["aws-sqs", "np-aws-sqs"], allowWrites: false, showBodies: false, maskFields: [], maxConcurrentRequests: 8, redriveMaxMessages: 10_000, dailyRequests: 20_000, testEndpoints: { sqs: undefined, sts: undefined } });
    }
  });

  test("taken as given", () => {
    expect(consoleSettingsOf({ SQS_CONSOLE_ROLE_ARN: ` ${ROLE} `, SQS_CONSOLE_SPECIFICATIONS: "my-sqs, other", SQS_CONSOLE_ALLOW_WRITES: "1", SQS_CONSOLE_SHOW_BODIES: "1", SQS_CONSOLE_MASK_FIELDS: "customer_name,address", SQS_CONSOLE_MAX_CONCURRENT_REQUESTS: "16", SQS_CONSOLE_REDRIVE_MAX_MESSAGES: "500", SQS_CONSOLE_DAILY_REQUESTS: "100" })).toMatchObject({
      role: { arn: ROLE, partition: "aws", accountId: "123456789012" },
      specifications: ["my-sqs", "other"],
      allowWrites: true,
      showBodies: true,
      maskFields: ["customer_name", "address"],
      maxConcurrentRequests: 16,
      redriveMaxMessages: 500,
      dailyRequests: 100,
    });
  });

  const refused = (name: string, value: string) => {
    expect(() => consoleSettingsOf({ [name]: value })).toThrow(SettingError);
    expect(() => consoleSettingsOf({ [name]: value })).toThrow(name);
  };

  test("a limit can be lowered, never raised, nor turned off", () => {
    for (const [name, max] of [["SQS_CONSOLE_MAX_CONCURRENT_REQUESTS", 16], ["SQS_CONSOLE_REDRIVE_MAX_MESSAGES", 10_000], ["SQS_CONSOLE_DAILY_REQUESTS", 20_000]] as const) {
      expect(() => consoleSettingsOf({ [name]: String(max) })).not.toThrow();
      for (const value of [String(max + 1), "0", "-1", "1.5", "1e3", "ten", "Infinity", "99999999999999999999"]) refused(name, value);
    }
  });

  test("there is always a place for a read, one for a change and one for stopping a redrive", () => {
    for (const value of ["1", "2"]) {
      refused("SQS_CONSOLE_MAX_CONCURRENT_REQUESTS", value);
      expect(() => consoleSettingsOf({ SQS_CONSOLE_MAX_CONCURRENT_REQUESTS: value })).toThrow("must be at least 3 requests");
    }
    expect(consoleSettingsOf({ SQS_CONSOLE_MAX_CONCURRENT_REQUESTS: "3" }).maxConcurrentRequests).toBe(3);
  });

  test("a switch is 1 or 0: a typo stops the worker", () => {
    for (const name of ["SQS_CONSOLE_ALLOW_WRITES", "SQS_CONSOLE_SHOW_BODIES"]) for (const value of ["true", "yes", "on", "2", "false"]) refused(name, value);
  });

  test("the role must be the ARN of a role", () => {
    for (const value of ["console", "arn:aws:iam::123:role/x", "arn:aws:iam::123456789012:user/x", "arn:aws:iam::123456789012:role/"]) refused("SQS_CONSOLE_ROLE_ARN", value);
  });

  test("a test endpoint is this machine or nothing", () => {
    for (const name of ["SQS_CONSOLE_TEST_SQS_ENDPOINT", "SQS_CONSOLE_TEST_STS_ENDPOINT"]) {
      expect(() => consoleSettingsOf({ [name]: "http://127.0.0.1:15500" })).not.toThrow();
      for (const value of ["https://example.com", "http://example.com", "http://127.0.0.1.example.com", "http://localhost@example.com", "file:///x", "x"]) refused(name, value);
    }
  });
});
