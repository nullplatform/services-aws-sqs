/**
 * The queue console's settings, read from the environment once at startup. Unset or blank is the
 * default; a value that is not valid stops the worker, which would otherwise run without the limit
 * the setting is for. Every limit has a maximum: a setting can lower what the console costs the AWS
 * account, never raise it past the default.
 */
export class SettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingError";
  }
}

type Env = Record<string, string | undefined>;

/** The most messages one dead-letter queue sends back in 24 hours through start-redrive. */
export const REDRIVE_MAX_MESSAGES = 10_000;
/** The most SQS requests one queue's console makes a day, each 64 KB of messages counted as one. */
export const DAILY_REQUESTS = 20_000;
export const CONCURRENT_REQUESTS = 8;
export const MAX_CONCURRENT_REQUESTS = 16;
/** One place for what reads, one for a change and one for stopping a redrive. */
export const MIN_CONCURRENT_REQUESTS = 3;

/** The IAM role the console assumes, and what its ARN says: the only account and partition its queues may be in. */
export interface ConsoleRole {
  arn: string;
  partition: string;
  accountId: string;
}

/** Where the tests' stand-ins of SQS and STS answer; never set in an installation. */
export interface TestEndpoints {
  sqs?: string;
  sts?: string;
}

export interface ConsoleSettings {
  /** Undefined: this worker is not the console's, and answers its actions without a call. */
  role?: ConsoleRole;
  specifications: string[];
  allowWrites: boolean;
  showBodies: boolean;
  /** Field names masked besides the worker's own list, which no setting shortens. */
  maskFields: string[];
  maxConcurrentRequests: number;
  redriveMaxMessages: number;
  dailyRequests: number;
  testEndpoints: TestEndpoints;
}

/** The service specification of this repository, and the one the published package registers. */
export const DEFAULT_SPECIFICATIONS: readonly string[] = ["aws-sqs", "np-aws-sqs"];

const ROLE_ARN = /^arn:(aws|aws-cn|aws-us-gov):iam::(\d{12}):role\/[\w+=,.@/-]{1,512}$/;

/** A positive whole number from `env[name]`, from `min` to `max`, or `fallback` when it is unset or blank. */
export function positiveInteger(env: Env, name: string, unit: string, fallback: number, max: number, min = 1): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value <= 0) throw new SettingError(`${name} must be a positive whole number of ${unit}, not ${JSON.stringify(env[name])}`);
  if (value < min) throw new SettingError(`${name} must be at least ${min} ${unit}, not ${value}`);
  if (value > max) throw new SettingError(`${name} must be at most ${max} ${unit}, not ${value}`);
  return value;
}

/** A switch: on only when it is exactly `1`; anything but `1`, `0` or blank stops the worker, so that a typo is never read as an answer. */
function onOff(env: Env, name: string): boolean {
  const raw = env[name]?.trim() ?? "";
  if (!["", "0", "1"].includes(raw)) throw new SettingError(`${name} must be 1 or 0, not ${JSON.stringify(env[name])}`);
  return raw === "1";
}

const list = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** A stand-in's address: this machine's only, so that the setting can never send a signed request, or a message, anywhere else. */
function loopback(env: Env, name: string): string | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  if (!url || url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) throw new SettingError(`${name} is for local tests: it must be an http address of this machine`);
  return url.origin;
}

function roleOf(env: Env): ConsoleRole | undefined {
  const arn = env.SQS_CONSOLE_ROLE_ARN?.trim();
  if (!arn) return undefined;
  const [, partition, accountId] = ROLE_ARN.exec(arn) ?? [];
  if (!partition || !accountId) throw new SettingError("SQS_CONSOLE_ROLE_ARN must be the ARN of an IAM role");
  return { arn, partition, accountId };
}

/** Every SQS_CONSOLE_* setting, or a SettingError naming the first one that is not valid. */
export function consoleSettingsOf(env: Env): ConsoleSettings {
  const specifications = list(env.SQS_CONSOLE_SPECIFICATIONS);
  return {
    role: roleOf(env),
    specifications: specifications.length ? specifications : [...DEFAULT_SPECIFICATIONS],
    allowWrites: onOff(env, "SQS_CONSOLE_ALLOW_WRITES"),
    showBodies: onOff(env, "SQS_CONSOLE_SHOW_BODIES"),
    maskFields: list(env.SQS_CONSOLE_MASK_FIELDS),
    maxConcurrentRequests: positiveInteger(env, "SQS_CONSOLE_MAX_CONCURRENT_REQUESTS", "requests", CONCURRENT_REQUESTS, MAX_CONCURRENT_REQUESTS, MIN_CONCURRENT_REQUESTS),
    redriveMaxMessages: positiveInteger(env, "SQS_CONSOLE_REDRIVE_MAX_MESSAGES", "messages", REDRIVE_MAX_MESSAGES, REDRIVE_MAX_MESSAGES),
    dailyRequests: positiveInteger(env, "SQS_CONSOLE_DAILY_REQUESTS", "requests", DAILY_REQUESTS, DAILY_REQUESTS),
    testEndpoints: { sqs: loopback(env, "SQS_CONSOLE_TEST_SQS_ENDPOINT"), sts: loopback(env, "SQS_CONSOLE_TEST_STS_ENDPOINT") },
  };
}
