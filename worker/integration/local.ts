/**
 * The console's worker with everything it talks to, up until Ctrl-C, for the console's page or a
 * script to use: `bun run local`. Settings: TEST_PORT (the stand-ins take it and the next two
 * ports), WORKER_BINARY (the compiled worker), and APPROVALS=1 (every action waits ten seconds for
 * its approval).
 */
import { resolve } from "node:path";
import { USER, startStack } from "./stack";

const MESSAGES = 30;
const APPROVED_AFTER_MS = 10_000;

const stack = await startStack({ command: process.env.WORKER_BINARY && resolve(process.env.WORKER_BINARY) });
const { linkId, main, dlq } = await stack.addQueue("np-orders");
for (let order = 0; order < MESSAGES; order += 1) {
  await stack.send(main, JSON.stringify({ order, email: "someone@example.com", password: "not-a-real-one" }), { MessageAttributes: { event: { DataType: "String", StringValue: order % 3 ? "order.paid" : "order.created" } } });
}
await stack.failAll(main);

if (process.env.APPROVALS === "1") {
  stack.api.state.needsApproval = true;
  setInterval(stack.api.approve, APPROVED_AFTER_MS);
}
console.log(`service-api  ${stack.api.url}\nservice      svc-np-orders\nlink         ${linkId}\nuser         ${USER}\nqueues       ${main}, ${dlq} (${MESSAGES} messages)`);

const stop = () => void stack.stop().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
