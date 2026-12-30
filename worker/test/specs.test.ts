import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import Ajv from "ajv";
import { ACTION_FIELDS, CONSOLE_ACTIONS, DEFAULT_RATE, MAX_RATE, MESSAGE_ID, READ_ACTIONS, SAMPLE_SIZES, isSyncSpecificationOf, parseParameters } from "../src/protocol";
import { EXECUTION_TIMEOUT_MAX_MS } from "../src/syncAction";
import { PARAMETERS, SPECS_DIR, setup, specOf } from "./support";

// The specifications this repository declares and what the worker takes and answers must agree.
const ajv = new Ajv({ strict: false });
type Schema = { properties: Record<string, Record<string, unknown>>; required: string[]; additionalProperties: boolean; uiSchema?: { elements: Array<{ scope: string }> } };

describe("the action specifications", () => {
  test("one per action, and no other", () => {
    expect(readdirSync(SPECS_DIR).sort()).toEqual(CONSOLE_ACTIONS.map((slug) => `${slug}.json.tpl`).sort());
    for (const slug of CONSOLE_ACTIONS) {
      const spec = specOf(slug);
      // service-api derives the slug from the name.
      expect(spec.name.toLowerCase().replaceAll(" ", "-")).toBe(slug);
      expect([slug, spec.slug, spec.type, spec.parallelize, spec.retryable]).toEqual([slug, slug, "custom", true, false]);
      expect([slug, isSyncSpecificationOf(slug, spec)]).toEqual([slug, true]);
      expect(spec.annotations.timeout_ms).toBeLessThanOrEqual(EXECUTION_TIMEOUT_MAX_MS);
    }
  });

  test("the parameters the worker takes, with its limits", () => {
    for (const slug of CONSOLE_ACTIONS) {
      const schema = specOf(slug).parameters.schema as unknown as Schema;
      expect([slug, Object.keys(schema.properties)]).toEqual([slug, [...ACTION_FIELDS[slug]]]);
      expect(schema.additionalProperties).toBe(false);
      expect(schema.uiSchema!.elements.map(({ scope }) => scope)).toEqual(ACTION_FIELDS[slug].map((field) => `#/properties/${field}`));
    }
    const property = (slug: string, name: string) => (specOf(slug).parameters.schema as unknown as Schema).properties[name];
    expect(property("read-dead-letters", "limit")!.enum).toEqual([...SAMPLE_SIZES]);
    expect(property("start-redrive", "max_per_second")).toMatchObject({ minimum: 1, maximum: MAX_RATE, default: DEFAULT_RATE });
    for (const slug of ["redrive-message", "delete-message"]) expect(property(slug, "message_id")!.pattern).toBe(MESSAGE_ID.source);
  });

  test("what the schema takes, the worker takes; what it refuses, the worker refuses", () => {
    const more: Record<string, Array<Record<string, unknown>>> = {
      "queue-overview": [{ a: 1 }],
      "read-dead-letters": [{}, { limit: 25 }, { limit: 11 }, { limit: "10" }, { limit: 10, reply_key: "x" }],
      "redrive-message": [{}, { message_id: "" }, { message_id: "a/b" }, { message_id: "7c1f0b2e-1111-4222-8333-444455556666" }],
      "delete-message": [{}, { message_id: "x".repeat(101) }, { message_id: 7 }],
      "start-redrive": [{ max_per_second: 1 }, { max_per_second: 50 }, { max_per_second: 51 }, { max_per_second: 500 }, { max_per_second: 0 }, { max_per_second: 2.5 }, { max_per_second: null }, { messages: 3 }, { note: "about 3 messages" }],
      "cancel-redrive": [{ task_handle: "x" }],
    };
    for (const slug of CONSOLE_ACTIONS) {
      const validate = ajv.compile(specOf(slug).parameters.schema);
      for (const parameters of [PARAMETERS[slug]!, ...more[slug]!]) {
        let takes = true;
        try {
          parseParameters(slug, parameters);
        } catch {
          takes = false;
        }
        expect([slug, parameters, validate(parameters)]).toEqual([slug, parameters, takes]);
      }
    }
  });

  test("a read answers a seal and nothing else", async () => {
    for (const slug of READ_ACTIONS) {
      const env = setup();
      env.add();
      const { answer } = await env.run(slug);
      const validate = ajv.compile(specOf(slug).results.schema);
      expect([slug, validate(answer), validate({}), validate({ ...answer, messages: [] })]).toEqual([slug, true, false, false]);
    }
  });
});
