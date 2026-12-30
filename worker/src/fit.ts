/**
 * Cuts a sample until its answer fits what one sealed answer holds. A message never disappears
 * without notice: its body is cut, then dropped, and says so.
 */
import type { Sent } from "./history";

export const BODY_BYTES = 16_384;
export const ATTRIBUTES_BYTES = 4_096;

export interface ShownAttribute {
  name: string;
  type: string;
  /** Null: binary, or an installation that shows no values. */
  value: string | null;
  bytes: number;
  truncated: boolean;
}

export type BodyOmitted = "bodies_disabled" | "not_masked_in_time" | "sensitive_text" | "answer_full";

export interface ShownMessage {
  id: string;
  body: string | null;
  body_omitted: BodyOmitted | null;
  /** The size of the original body. */
  bytes: number;
  truncated: boolean;
  masked: number;
  attributes: ShownAttribute[];
  attributes_omitted: number;
  trace_header: string | null;
  sent_at: string | null;
  first_received_at: string | null;
  receive_count: number;
  source: string | null;
  group_id: string | null;
  deduplication_id: string | null;
  sequence_number: string | null;
  /** Whether an earlier redrive of this link sent it, or may have; null when none did, or the sample could not check. */
  sent_before: Sent | null;
}

const utf8 = (text: string) => Buffer.byteLength(text, "utf8");

/** The longest beginning of `text` that takes at most `max` bytes, never half a character. */
export function cut(text: string, max: number): string {
  // A UTF-16 unit takes at least one byte: nothing after `max` units can fit.
  const bytes = Buffer.from(text.slice(0, max), "utf8");
  if (bytes.length <= max) return dropHalf(text.slice(0, max));
  let end = max;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

/** Without the first half of a pair the cut left alone. */
const dropHalf = (text: string): string => {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
};

/** A message with at most so many bytes of body and of attributes. */
export function cutMessage(message: ShownMessage, bodyBytes: number, attributeBytes: number): ShownMessage {
  const attributes: ShownAttribute[] = [];
  let left = attributeBytes;
  for (const attribute of message.attributes) {
    const own = utf8(attribute.name) + utf8(attribute.type);
    if (own > left) break;
    left -= own;
    const { value } = attribute;
    const shown = value === null ? null : cut(value, left);
    left -= shown === null ? 0 : utf8(shown);
    attributes.push(shown === value ? attribute : { ...attribute, value: shown, truncated: true });
  }
  const body = message.body === null ? null : bodyBytes === 0 && message.body ? null : cut(message.body, bodyBytes);
  return {
    ...message,
    body,
    body_omitted: body === null && message.body !== null ? "answer_full" : message.body_omitted,
    truncated: message.truncated || (body !== null && body !== message.body),
    attributes,
    attributes_omitted: message.attributes_omitted + message.attributes.length - attributes.length,
  };
}

const half = (bytes: number): number => (bytes > 64 ? Math.floor(bytes / 2) : 0);

/** `build(messages)` with the messages cut as little as it takes for the whole answer, serialized, to hold in `maxBytes`. */
export function fit<T>(messages: ShownMessage[], maxBytes: number, build: (messages: ShownMessage[]) => T): T {
  let answer = build([]);
  for (let body = BODY_BYTES, attributes = ATTRIBUTES_BYTES; ; ) {
    answer = build(messages.map((message) => cutMessage(message, body, attributes)));
    if (utf8(JSON.stringify(answer)) <= maxBytes || (body === 0 && attributes === 0)) return answer;
    // The larger of the two, so that attributes never leave a message without its body.
    if (body >= attributes) body = half(body);
    else attributes = half(attributes);
  }
}
