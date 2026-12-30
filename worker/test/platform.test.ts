import { describe, expect, test } from "bun:test";
import { createPlatform, matchesSpecification } from "../src/platform";

function platformOf(answer: (path: string, init?: RequestInit) => { status?: number; body?: unknown } | undefined) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace("https://api.test", "");
    if (path === "/token") return Response.json({ access_token: "t", expires_in: 3600 });
    calls.push(`${init?.method ?? "GET"} ${path}`);
    const { status = 200, body = {} } = answer(path, init) ?? {};
    return Response.json(body, { status });
  }) as typeof fetch;
  return { calls, platform: createPlatform({ apiUrl: "https://api.test/", apiKey: "k", fetchImpl }) };
}

describe("service-api as the worker reads it", () => {
  test("the action, the link and the service are never cached; a specification is", async () => {
    const { platform, calls } = platformOf(() => ({ body: { id: "x", results: [] } }));
    for (let index = 0; index < 2; index += 1) {
      await platform.getService("s");
      await platform.getLink("l");
      await platform.getLinkAction("l", "a");
      await platform.getSpecification("ss");
      await platform.listLinkActionSpecifications("ls");
    }
    expect(calls.filter((call) => call.includes("specification"))).toHaveLength(2);
    expect(calls.filter((call) => !call.includes("specification"))).toHaveLength(6);
    // The application's key is never asked for.
    expect(calls.join()).not.toContain("secret");
  });

  test("a page of a link's actions, by whoever created them", async () => {
    const { platform, calls } = platformOf(() => ({ body: { results: [{ id: "a" }] } }));
    expect(await platform.listLinkActions("l", "as-1", { limit: 100, offset: 200 })).toEqual([{ id: "a" }]);
    expect(calls).toEqual(["GET /link/l/action?specification_id=as-1&sort=created_at:desc&limit=100&offset=200"]);
  });

  test("only an explicit yes is a permission", async () => {
    for (const [body, granted] of [[{ granted: true }, true], [{ granted: "true" }, false], [{}, false]] as const) expect(await platformOf(() => ({ body })).platform.isActionGranted("u", "service:link:read", "organization=1")).toBe(granted);
  });

  test("a refusal keeps its status; an error never quotes the answer", async () => {
    const error = async (status: number) => platformOf(() => ({ status, body: { message: "hunter2" } })).platform.claimSyncAction("l", "a").catch((caught: Error & { status: number }) => caught);
    expect(await error(409)).toMatchObject({ status: 409 });
    expect(await error(503)).toMatchObject({ status: 502 });
    expect(String(await error(400))).not.toContain("hunter2");
  });

  test("a specification matches exactly, or by its beginning when asked", () => {
    expect([matchesSpecification("aws-sqs", ["aws-sqs"]), matchesSpecification("aws-sqs-x", ["aws-sqs"]), matchesSpecification("aws-sqs-x", ["aws-sqs*"]), matchesSpecification(undefined, ["aws-sqs"])]).toEqual([true, false, true, false]);
  });
});
