import { describe, expect, test } from "bun:test";
import { ATTRIBUTES_BYTES, BODY_BYTES, type ShownMessage, cut, fit } from "../src/fit";

const message = (body: string | null, attributes: ShownMessage["attributes"] = []): ShownMessage => ({ id: "m-1", body, body_omitted: null, bytes: Buffer.byteLength(body ?? ""), truncated: false, masked: 0, attributes, attributes_omitted: 0, trace_header: null, sent_at: null, first_received_at: null, receive_count: 1, source: null, group_id: null, deduplication_id: null, sequence_number: null, sent_before: null });
const attribute = (value: string | null) => ({ name: "tenant", type: "String", value, bytes: Buffer.byteLength(value ?? ""), truncated: false });
const one = (input: ShownMessage, max = 1_000_000) => fit([input], max, (messages) => messages)[0]!;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

describe("cutting a text", () => {
  test("at a number of bytes, never inside a character", () => {
    expect(cut("abcdef", 3)).toBe("abc");
    expect(cut("abc", 3)).toBe("abc");
    expect(cut("ñandú", 3)).toBe("ña");
    expect(cut("ñandú", 1)).toBe("");
    expect(cut("a😀b", 4)).toBe("a");
    expect(cut("a😀b", 5)).toBe("a😀");
    expect(cut("a😀", 2)).toBe("a");
    for (const text of ["ñandú😀x".repeat(50), '"\\\u0001'.repeat(80)])
      for (let max = 0; max < 200; max += 1) {
        const piece = cut(text, max);
        expect(Buffer.byteLength(piece) <= max && text.startsWith(piece) && piece.isWellFormed()).toBe(true);
      }
  });
});

describe("fitting an answer", () => {
  test("a body and its attributes have their own limit each, and say when they are cut", () => {
    expect(one(message("a".repeat(BODY_BYTES)))).toMatchObject({ truncated: false, body_omitted: null });
    const long = one(message("a".repeat(BODY_BYTES + 1), [attribute("b".repeat(ATTRIBUTES_BYTES)), attribute("c")]));
    expect(long).toMatchObject({ truncated: true, bytes: BODY_BYTES + 1, attributes: [{ truncated: true, bytes: ATTRIBUTES_BYTES }], attributes_omitted: 1 });
    expect(long.body).toHaveLength(BODY_BYTES);
  });

  test("the whole answer is measured as it is sealed: 50 messages of any text fit, each with its place", () => {
    for (const unit of ['"', "\u0001", "ñ", "😀", "a"]) {
      const messages = Array.from({ length: 50 }, () => message(unit.repeat(40_000), [attribute(unit.repeat(4_000))]));
      const answer = fit(messages, 524_224, (shown) => ({ requested: 50, messages: shown }));
      expect([unit, answer.messages.length, size(answer) <= 524_224, answer.messages.every(({ body, truncated }) => body && truncated)]).toEqual([unit, 50, true, true]);
      // As much as fits, not as little.
      expect(size(answer)).toBeGreaterThan(524_224 / 4);
    }
  });

  test("a body that is left out says so, and an empty one stays", () => {
    expect(one(message("a".repeat(5_000)), 300)).toMatchObject({ body: null, body_omitted: "answer_full" });
    expect(one(message(""))).toMatchObject({ body: "", body_omitted: null, truncated: false });
    expect(one({ ...message(null), body_omitted: "bodies_disabled" }, 10)).toMatchObject({ body: null, body_omitted: "bodies_disabled" });
  });
});
