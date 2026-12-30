/**
 * Copied from nullplatform/services-s-3 worker/src/platform.ts (a4106b3), without its bucket lookup;
 * the service is never cached here, since its dead-letter queue decides what may be opened.
 *
 * The little the queue console reads from nullplatform, and the one thing it writes: the link action
 * it runs (read back, then reported on), the link and its action specifications, the link's
 * service and that service's specification, and whether the user who created the action holds a
 * permission on the link. Calls use the agent's API key (NP_API_KEY, injected at spawn), so the
 * worker can only ever see its own organization: that is the tenancy check.
 */
export class PlatformError extends Error {
  constructor(message: string, readonly status = 502, readonly code = "PLATFORM") {
    super(message);
    this.name = "PlatformError";
  }
}

export interface Service {
  id: string;
  slug?: string;
  status?: string;
  specification_id?: string;
  entity_nrn?: string;
  attributes?: Record<string, unknown>;
}

/** A service link: which service, and so which queue, it reaches. Its attributes (the application's key among them) are never used. */
export interface Link {
  id: string | number;
  status?: string;
  service_id?: string | number;
  /** The link specification, whose action specifications the action must be one of. */
  specification_id?: string;
  entity_nrn?: string;
  attributes?: Record<string, unknown>;
}

export interface Specification {
  id: string;
  slug?: string;
  name?: string;
}

/** A link action specification: its `annotations` say whether it runs as a sync action (protocol.ts). */
export interface ActionSpecification extends Specification {
  annotations?: Record<string, unknown> | null;
}

/** A link's custom action as service-api serializes it (`GET /link/{id}/action/{id}`). */
export interface LinkAction {
  id: string;
  link_id?: string;
  status?: string;
  specification_id?: string;
  parameters?: Record<string, unknown> | null;
  results?: Record<string, unknown> | null;
  /** The user service-api recorded as the action's creator. */
  created_by?: string | null;
  created_at?: string;
}

/** What the worker reports on a link action (`PATCH /link/{id}/action/{id}`); `results` replaces what is stored. */
export interface LinkActionReport {
  status?: "in_progress" | "success" | "failed";
  results?: Record<string, unknown>;
}

export interface Platform {
  /** The service whose queue the link reaches. Never cached. */
  getService(id: string): Promise<Service>;
  getSpecification(id: string): Promise<Specification>;
  /** Reads a link as the services API returns it by default (secret attributes masked). Never cached. */
  getLink(id: string): Promise<Link>;
  /** A link action, never cached: it decides whether the request is genuine. */
  getLinkAction(linkId: string, actionId: string): Promise<LinkAction>;
  /** The action specifications of a link specification: cached like a specification, unless `fresh`. */
  listLinkActionSpecifications(linkSpecificationId: string, options?: { fresh?: boolean }): Promise<ActionSpecification[]>;
  /** A page of a link's actions of one specification, whoever created them, newest first. Never cached. */
  listLinkActions(linkId: string, specificationId: string, page: { limit: number; offset: number }): Promise<LinkAction[]>;
  /** Reports how a link action ended. */
  updateLinkAction(linkId: string, actionId: string, report: LinkActionReport): Promise<void>;
  /**
   * Takes a sync action for this run, `pending` to `in_progress`, and returns it as claimed, with the
   * parameters and the execution input to run with. service-api lets one caller through, and only while
   * the execute call that reserved the run still waits: a 409 otherwise. Any failure but a 4xx may come after the claim was stored.
   */
  claimSyncAction(linkId: string, actionId: string): Promise<LinkAction>;
  /** Whether a user holds a platform action at an NRN (`GET /authz?nrn=&action=&user_id=`). Never cached. */
  isActionGranted(userId: string, action: string, nrn: string): Promise<boolean>;
}

interface Options {
  apiUrl?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  specificationTtlMs?: number;
  now?: () => number;
}

export function createPlatform({ apiUrl = "https://api.nullplatform.com", apiKey, fetchImpl = fetch, specificationTtlMs = 3_600_000, now = Date.now }: Options): Platform {
  const base = apiUrl.replace(/\/$/, "");
  let session: { token: string; expiresAt: number } | null = null;
  const cache = new Map<string, { value: unknown; expiresAt: number }>();

  async function token(): Promise<string> {
    if (!apiKey) throw new PlatformError("NP_API_KEY is not set on this worker; the agent injects it at spawn", 500, "NO_CREDENTIALS");
    if (session && session.expiresAt > now() + 60_000) return session.token;
    const response = await fetchImpl(`${base}/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apikey: apiKey }) });
    if (!response.ok) throw new PlatformError(`token exchange failed: HTTP ${response.status}`);
    const body = (await response.json()) as { access_token?: string; token?: string; expires_in?: number };
    const value = body.access_token ?? body.token;
    if (!value) throw new PlatformError("token exchange returned no access token");
    session = { token: value, expiresAt: now() + Number(body.expires_in ?? 3600) * 1000 };
    return value;
  }

  async function get<T>(path: string, ttlMs: number): Promise<T> {
    const cached = cache.get(path);
    if (cached && cached.expiresAt > now()) return cached.value as T;
    const response = await fetchImpl(`${base}${path}`, { headers: { authorization: `Bearer ${await token()}`, accept: "application/json" } });
    if (response.status === 404) throw new PlatformError(`${path} not found`, 404, "NOT_FOUND");
    if (response.status === 403) throw new PlatformError(`${path} is not visible to this worker`, 403, "FORBIDDEN");
    if (!response.ok) throw new PlatformError(`${path} answered HTTP ${response.status}`);
    const value = (await response.json()) as T;
    cache.set(path, { value, expiresAt: now() + ttlMs });
    return value;
  }

  /** A read that is never cached: it decides whether this request is genuine. */
  async function fresh<T>(path: string): Promise<T> {
    const response = await fetchImpl(`${base}${path}`, { headers: { authorization: `Bearer ${await token()}`, accept: "application/json" } });
    if (response.status === 404) throw new PlatformError(`${path} not found`, 404, "NOT_FOUND");
    if (response.status === 403) throw new PlatformError(`${path} is not visible to this worker`, 403, "FORBIDDEN");
    if (!response.ok) throw new PlatformError(`${path} answered HTTP ${response.status}`);
    return (await response.json()) as T;
  }

  /** A link read: never cached, 404 is LINK_NOT_FOUND. No secrets query: the application's keys are never read. */
  async function getLink(id: string): Promise<Link> {
    const path = `/link/${encodeURIComponent(id)}`;
    const response = await fetchImpl(`${base}${path}`, { headers: { authorization: `Bearer ${await token()}`, accept: "application/json" } });
    if (response.status === 404) throw new PlatformError(`link ${id} not found`, 404, "LINK_NOT_FOUND");
    if (response.status === 403) throw new PlatformError(`link ${id} is not visible to this worker`, 403, "FORBIDDEN");
    if (!response.ok) throw new PlatformError(`${path} answered HTTP ${response.status}`);
    return (await response.json()) as Link;
  }

  /**
   * A PATCH of a link action. The answer's body is not quoted in the error: service-api's
   * validation errors can echo the results, and the worker's log never holds them.
   */
  async function patch(path: string, body: unknown): Promise<Response> {
    const response = await fetchImpl(`${base}${path}`, { method: "PATCH", headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
    if (response.status === 404) throw new PlatformError(`${path} not found`, 404, "NOT_FOUND");
    if (response.status === 403) throw new PlatformError(`${path} may not be updated by this worker`, 403, "FORBIDDEN");
    if (!response.ok) throw new PlatformError(`PATCH ${path} answered HTTP ${response.status}`, response.status < 500 ? response.status : 502);
    return response;
  }

  const linkActionPath = (linkId: string, actionId: string) => `/link/${encodeURIComponent(linkId)}/action/${encodeURIComponent(actionId)}`;
  const actionSpecificationsPath = (id: string) => `/link_specification/${encodeURIComponent(id)}/action_specification?limit=100`;

  return {
    getService: (id) => fresh<Service>(`/service/${encodeURIComponent(id)}`),
    getSpecification: (id) => get<Specification>(`/service_specification/${encodeURIComponent(id)}`, specificationTtlMs),
    getLink,
    getLinkAction: (linkId, actionId) => fresh<LinkAction>(linkActionPath(linkId, actionId)),
    listLinkActionSpecifications: async (id, { fresh: uncached = false } = {}) => {
      const path = actionSpecificationsPath(id);
      const page = uncached ? await fresh<{ results?: ActionSpecification[] }>(path) : await get<{ results?: ActionSpecification[] }>(path, specificationTtlMs);
      if (uncached) cache.set(path, { value: page, expiresAt: now() + specificationTtlMs });
      return page.results ?? [];
    },
    listLinkActions: async (linkId, specificationId, { limit, offset }) =>
      (await fresh<{ results?: LinkAction[] }>(`/link/${encodeURIComponent(linkId)}/action?specification_id=${encodeURIComponent(specificationId)}&sort=created_at:desc&limit=${limit}&offset=${offset}`)).results ?? [],
    updateLinkAction: async (linkId, actionId, report) => void (await patch(linkActionPath(linkId, actionId), report)),
    claimSyncAction: async (linkId, actionId) => (await (await patch(linkActionPath(linkId, actionId), { status: "in_progress" })).json()) as LinkAction,
    // authz answers `{ granted }` with a 200 either way; only an explicit true is a yes.
    isActionGranted: async (userId, action, nrn) =>
      (await fresh<{ granted?: unknown }>(`/authz?nrn=${encodeURIComponent(nrn)}&action=${encodeURIComponent(action)}&user_id=${encodeURIComponent(userId)}`)).granted === true,
  };
}

/** `aws-sqs*` accepts every specification that starts so; a bare slug must match exactly. */
export function matchesSpecification(slug: string | undefined, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => (pattern.endsWith("*") ? String(slug ?? "").startsWith(pattern.slice(0, -1)) : slug === pattern));
}
