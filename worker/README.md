# worker

The image's process, on [`@nullplatform/plugin`](https://www.npmjs.com/package/@nullplatform/plugin). The controlplane agent starts it and talks to it over gRPC. It takes three kinds of command:

| Route, in order | Takes | Does |
|---|---|---|
| `sync-action` | every `service:action:execute` | Runs one of the queue console's six actions and answers on stdout |
| `console-action` | any other notification of those six slugs | Nothing: answers `ignored`. They run only when they are executed |
| `execute` | everything else | Runs the service's bash entrypoint, as [worker-bridge](https://github.com/nullplatform/worker-bridge) does |

```
src/index.ts       environment → worker → serve, or --describe
src/plugin.ts      the three routes
src/syncAction.ts  one execution: verify, prepare, claim, run, close, answer
src/actions.ts     the six actions
src/queue.ts       which queue an action may touch
src/role.ts        the console's role and the session policy of each action
src/sqs.ts         the calls to SQS
src/sample.ts      reading a sample, and finding one message
src/masking.ts     what is hidden from a body
src/history.ts     which messages an earlier redrive sent
src/fit.ts         cutting an answer to what fits
src/budget.ts      what each queue spent today
src/settings.ts    the settings and their limits
src/protocol.ts    the actions' parameters
src/arn.ts         queue ARNs and URLs
src/seal.ts        sealed answers (X25519, HKDF-SHA256, AES-256-GCM)
src/platform.ts    the nullplatform API
src/bridge.ts      the bash entrypoint
```

## How an execution runs

The delivery names the action, the link and the user. Everything else is read again from the API.

1. **Verify.** The action is this link's, `pending`, created by who executes it, and reserved for this delivery. Its specification is one of the six. The link is active.
2. **Permission.** The user holds `service:link:read` on the link, or `service:link:write` for a change.
3. **The queue.** It comes from the service's `queue_arn`. Its URL is built from that ARN: `queue_url` is never used.
4. **The session.** The worker assumes the console's role for 15 minutes, with a policy for this action on this queue and its dead-letter queue.
5. **AWS confirms.** The queue has the tag `service-id` of this service, and its redrive policy names the dead-letter queue the service declares. That one names this queue in its redrive allow policy, and has no dead-letter queue of its own.
6. **Prepare.** For a change, check that it was created in the last 7 days. For one message, find it by its ID. For a redrive, check that none is running and the limit.
7. **Claim.** The action goes to `in_progress`. Up to here nothing ran, and the action can be executed again.
8. **Run**, **close** the action, and answer.

Nothing is remembered between actions. A read shows again every message it hid before it answers.

- **Sending one message back** is a send and then a delete: SQS has no single call for it. If the send has no clear answer the worker neither sends again nor deletes, and answers `SEND_UNKNOWN`. If only the delete fails, it answers `deleted: false`: the message is in both queues.
- **Not twice.** Before it sends one message, the worker reads this link's earlier `redrive-message` actions, of any user. If one sent the message, or may have, it refuses with `ALREADY_SENT`. A sample marks those messages in `sent_before`, or answers `history_checked: false` when it could not look. The API key needs `service:action:list` on the link: without it no message is sent back one by one (`FORBIDDEN`). This does not know what was sent from another link of the same service, by an action that was deleted, or outside the console. `start-redrive` sends every message, these ones too.
- **Sending all of them back** is SQS's own message move task. It goes on in AWS after the action ends, and `queue-overview` says how it goes. A message that fails again comes back to the dead-letter queue and is moved again, round and round, until someone stops the redrive or its 36 hours end. `cancel-redrive` works on the dead-letter queue AWS has now, even when the service already names another.
- **What is there when it runs.** `start-redrive` moves everything the dead-letter queue holds when it runs. Its only parameter is the rate.
- **Every receive counts.** Reading a message adds one to its receive count.

## Settings

A value that is not valid stops the worker when it starts. No setting raises a limit over its maximum.

| Variable | Default | Maximum | |
|---|---|---|---|
| `SQS_CONSOLE_ROLE_ARN` | none | | The role to assume. Without it the console is off |
| `SQS_CONSOLE_ALLOW_WRITES` | `0` | | `1` allows the four changes |
| `SQS_CONSOLE_SHOW_BODIES` | `0` | | `1` shows bodies and attribute values, masked |
| `SQS_CONSOLE_MASK_FIELDS` | none | | More sensitive words, separated by commas |
| `SQS_CONSOLE_SPECIFICATIONS` | `aws-sqs,np-aws-sqs` | | The slugs of the services it opens |
| `SQS_CONSOLE_REDRIVE_MAX_MESSAGES` | 10,000 | 10,000 | What `start-redrive` may send back in any 24 hours, per dead-letter queue: see the limits below |
| `SQS_CONSOLE_DAILY_REQUESTS` | 20,000 | 20,000 | SQS requests per queue and UTC day. Stopping a redrive has a limit of its own, which this does not change |
| `SQS_CONSOLE_MAX_CONCURRENT_REQUESTS` | 8 | 16 | Actions at once, 3 at least: see the limits below |
| `SQS_CONSOLE_ALLOW_IMDS` | `0` | | `1` lets the worker take its AWS identity from the instance's metadata, for one whose identity comes from there |

`SQS_CONSOLE_TEST_SQS_ENDPOINT` and `SQS_CONSOLE_TEST_STS_ENDPOINT` are for the tests, and take an address of this machine only.

## Limits

| What | Limit |
|---|---|
| A sample | 50 messages, 16 MiB, 6 seconds |
| Looking for one message | 1,000 messages, 64 MiB, 8 seconds |
| A body in the answer | 16 KiB, less when the answer is full |
| Masking | 200 ms a message and 2 seconds a sample. A body not masked in time is left out |
| `start-redrive` | 1 to 50 messages a second, 10 when none is asked for. A faster one is refused with `RATE_TOO_HIGH`, also when it was stored before. What the dead-letter queue holds, plus what may have moved in the last 24 hours, must fit in the limit. SQS does not say when a redrive ended, so one counts whole until 24 hours after the next one started, or 60 hours after its own start (one runs for 36 hours at most). After 10 redrives in 24 hours it refuses: SQS lists only the last 10. Messages that reach the dead-letter queue while a redrive runs, or that fail again, may be moved too, and are over the limit |
| The age of a change | 7 days from the creation of its action, as nullplatform has it, approval included. An older one, or one whose date cannot be read, ends with `ACTION_TOO_OLD` |
| Earlier redrives of one message | The last 1,000 `redrive-message` actions of the link, whatever came of them. With more since the message was sent, it refuses with `HISTORY_TOO_LONG` |
| Requests in a day | Counted in memory: each replica has its own count, and a restart sets it to zero. A receive or a send counts one per 64 KB. A sample starts until 75 % of the day is spent, `queue-overview` until 85 %, and a change until 95 %: what only reads leaves room for the changes |
| Stopping a redrive | `cancel-redrive` takes nothing of the day. For each queue, 10 tries may see no redrive running, because there is none or because AWS failed first, and one more every minute. A try that sees one running is not counted, whatever comes of its cancel. Past the limit it answers `STOP_LIMIT_REACHED` before it calls AWS; the next try is at most a minute away. Tries that see none make at most 14,500 requests a day (1,450 tries, five calls each, each call made twice), under USD 0.01 at USD 0.40 or 0.50 per million. Without retries it is half. One that sees a redrive makes up to 14, outside that number. A restart gives the first 10 tries back, up to 100 requests |
| Actions at once | 8. Reads take up to 6 and reads and changes together up to 7, so that one place is left for stopping a redrive. A change that waits for the dead-letter queue goes before a new sample |

### Masking

Only whole JSON is read field by field. Any other text is shown when it mentions no sensitive word, and not at all when it does.

There are two lists of words, in `src/masking.ts`. Those of the first count anywhere: `password`, `token`, `email`. Those of the second are ordinary words too (`card`, `pass`, `license`), so they count in the name of a field, and in a text only where they name what follows: `pass=…`, `pass: …`, `pass -> …`, `--pass …`, `<pass>…`, `<db:pass>…`, `<field name="pass">…`. Quotes around the name may be escaped, as in JSON inside a log line. `"payment_method":"card"` and `"result":"pass"` show, and so do names that are about something else: `card_id`, `license_plate`.

- **JSON.** The value of a sensitive field is masked, with everything inside it. A string that mentions a sensitive word is not shown. If it mentions one of the first list and has six words or fewer, what is beside it is masked too, because it may be its value: `{"name":"password","value":"…"}`.
- **Anything else**: a form, XML, YAML, a log line, or JSON that is cut. If it mentions a sensitive word, also URL-encoded or escaped, the answer has no body, with `body_omitted: "sensitive_text"`.
- **By form, everywhere.** Cards of 15 and 16 digits, tokens, emails, credentials in a URL, and long encoded content.

The lists have names of credentials (`pass`, `bearer`, `connectionString`), of personal data (`email`, `passport`, `birthDate`) and of cards and accounts (`card`, `accountNumber`). `SQS_CONSOLE_MASK_FIELDS` adds to the first. This hides more than it needs to: an XML order with an `<email>` shows no body, and an event `{"type":"email.sent"}` shows its fields and none of their values.

It is best effort. It does not know a person's name or address when it sees one, a secret under a name that is not in the lists, one beside a string that names it with a word of the second list (`{"name":"db_pass","value":"…"}`, `<name>pass</name><value>…</value>`), or a short value in base64.

## Error codes

`error.code` is in clear. For a read, the message goes sealed.

| The action | Codes |
|---|---|
| Stays `pending`, and can be executed again | `CONSOLE_NOT_CONFIGURED`, `WORKER_BUSY`, `ACTION_NOT_PENDING`, `NOT_ACTION_CREATOR`, `NOT_A_CONSOLE_ACTION`, `ACTION_NOT_SYNC`, `EXECUTION_EXPIRED`, `CLAIM_LOST`, `LINK_NOT_READY`, `PLATFORM`, `FORBIDDEN`, `PERMISSION_CHECK_FAILED`, `NO_CREDENTIALS`, `NO_QUEUE`, `NOT_A_QUEUE`, `QUEUE_IN_OTHER_ACCOUNT`, `QUEUE_NOT_OF_SERVICE`, `NO_DLQ`, `DLQ_CHANGED`, `DLQ_NOT_SHARED_WITH_QUEUE`, `DLQ_HAS_REDRIVE`, `MESSAGE_NOT_FOUND`, `MOVE_TASK_RUNNING`, `REDRIVE_TOO_LARGE`, `HISTORY_TOO_LONG`, `DAILY_LIMIT_REACHED`, `STOP_LIMIT_REACHED`, and any failure of AWS before the claim |
| Ends `failed`: no retry changes it | `LINK_ACCESS_DENIED`, `BAD_REQUEST` (the parameters), `RATE_TOO_HIGH`, `ACTION_TOO_OLD`, `NO_MOVE_TASK`, `WRITES_DISABLED`, `FIFO_NOT_SUPPORTED`, `DLQ_SHARED`, `MESSAGE_OF_OTHER_QUEUE`, `MESSAGE_TOO_LARGE`, `ALREADY_SENT` |
| Ends `failed`, and AWS may have done it | `SEND_UNKNOWN`, `DELETE_UNKNOWN`, `START_UNKNOWN` |

AWS's own: `CONSOLE_ROLE_DENIED`, `ACCESS_DENIED`, `KMS_ACCESS_DENIED`, `QUEUE_DOES_NOT_EXIST`, `REQUEST_THROTTLED`, `SQS_UNREACHABLE`, `SQS_REFUSED`. `WORKER` is a fault of the worker.

The log has action IDs, slugs, codes, counts and AWS request IDs. It never has a parameter, a body, an answer or a credential.

## Develop

With [Bun](https://bun.sh) 1.4.2 and Docker:

```bash
bun install
bun run test               # unit tests, no network
bun run test:integration   # against ElasticMQ, which it starts in a container
bun run typecheck && bun run lint
bun run build              # dist/worker
WORKER_BINARY=dist/worker bun run test:integration   # the same, with the compiled worker
```

`integration/stack.ts` stands in for STS and for the nullplatform API, and holds every call to SQS to the session policy the worker asked for. It does not prove IAM or KMS: only an AWS account does.

### Run the console on your machine

```bash
TEST_PORT=15500 bun run local   # APPROVALS=1: each action waits up to ten seconds for its approval
```

It starts ElasticMQ, the stand-ins and the worker, with a queue that has 30 dead letters, and prints the API's address, the service, the link and the user. Point the console's page or a script at that address. Ctrl-C stops everything.

Settings: `TEST_PORT` (it takes that port and the next two), `WORKER_BINARY` (a compiled worker), `ELASTICMQ_URL` (an ElasticMQ that is already running), `TEST_CONTAINER` (the container's name).
