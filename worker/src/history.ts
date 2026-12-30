/**
 * What the link's earlier actions say of a message of the dead-letter queue. SQS has no place to mark a
 * message as already sent, and one whose send worked and whose delete did not looks like any other. The
 * result nullplatform keeps of each redrive-message does say it, to every person and after any reload.
 *
 * It knows of this link's actions alone: not of another link's, of one that was deleted, or of what was sent
 * without this action (a redrive of the whole queue gives its messages a new id, so it leaves no doubt here).
 */
import type { LinkAction, Platform } from "./platform";
import { CommandError } from "./protocol";

/** Whether an earlier redrive sent the message, or may have. */
export type Sent = "sent" | "unknown";

const PAGE = 100;
/** How many of the link's redrives are looked at. */
export const MAX_REDRIVES = 1_000;
/** What the clocks of SQS and nullplatform may differ in. */
const CLOCKS_MS = 5 * 60_000;

/** What a redrive that did not end with its message deleted says: nothing, when it did not send it. */
function sentBy({ status, results }: LinkAction): Sent | undefined {
  if (status === "success") return results?.deleted === false ? "sent" : undefined;
  // Claimed and never closed: the run stopped, and it may have been after the send.
  if (status === "in_progress") return "unknown";
  return status === "failed" && (results?.error as { code?: unknown } | undefined)?.code === "SEND_UNKNOWN" ? "unknown" : undefined;
}

/** By message id, what the link's redrives since `since` say; an action was created after its message was sent. */
export async function earlierSends(platform: Pick<Platform, "listLinkActions">, linkId: string, specificationId: string, since: number): Promise<Map<string, Sent>> {
  const sends = new Map<string, Sent>();
  for (let offset = 0; offset < MAX_REDRIVES; offset += PAGE) {
    const page = await platform.listLinkActions(linkId, specificationId, { limit: PAGE, offset });
    for (const action of page) {
      const sent = sentBy(action);
      const id = action.parameters?.message_id;
      if (sent && typeof id === "string" && sends.get(id) !== "sent") sends.set(id, sent);
    }
    const last = page.at(-1);
    if (page.length < PAGE || Date.parse(String(last?.created_at)) < since - CLOCKS_MS) return sends;
  }
  throw new CommandError(`this link has more than ${MAX_REDRIVES} requests to send one message back since this one arrived: whether one of them sent it cannot be told, and nothing was sent now`, 409, "HISTORY_TOO_LONG");
}
