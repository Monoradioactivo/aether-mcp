import type { McpConfig } from "./config";

export const CLIENT_LIMITS = {
  callsPerToolInvocation: 3,
  callsPerMinute: 20,
  tenantRemainingFloor: 10,
  maxPauseMs: 60_000,
  unauthorizedLockMs: 60_000,
  requestTimeoutMs: 15_000,
};

export const CLIENT_NAME_HEADER = "Aether-Client-Name";
const CLIENT_NAME_MAX_LENGTH = 64;
const CLIENT_NAME_PREFIX = "aether-mcp";

const REQUEST_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
const ERROR_CODE_SHAPE = /^[a-z][a-z0-9_]{0,63}$/;

export type JsonObject = Record<string, unknown>;
export type QueryValue = string | number;
export type GetJson = (path: string, query?: Record<string, QueryValue>) => Promise<JsonObject>;
export type PostJson = (path: string, body?: JsonObject) => Promise<JsonObject>;
export type FetchImpl = (input: URL, init: RequestInit) => Promise<Response>;
export type HttpMethod = "GET" | "POST" | "PATCH";
export type Credential = "api_key" | "oauth";

export interface ApiRequest {
  method: HttpMethod;
  path: string;
  query?: Record<string, QueryValue>;
  body?: JsonObject;
  clientName?: string;
}

export interface ApiResponse {
  status: number;
  body: unknown;
  requestId?: string;
  retryAfterSeconds?: number;
}

export type ApiTransport = (request: ApiRequest, signal?: AbortSignal) => Promise<ApiResponse>;

export interface StatusWording {
  credential: Credential;
  host: string;
}

export interface ApiResult {
  status: number;
  body: JsonObject;
}

export interface Invocation {
  get: GetJson;
  post: PostJson;
  send(method: HttpMethod, path: string, body?: JsonObject): Promise<ApiResult>;
}

export interface InvocationOptions {
  budget?: number;
  clientName?: string;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly requestId?: string;
  public readonly code?: string;
  public readonly retryAfterSeconds?: number;

  constructor(message: string, status: number, requestId?: string, code?: string, retryAfterSeconds?: number) {
    super(message);
    this.status = status;
    this.requestId = requestId;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class BudgetError extends Error {}

const DASHBOARD_FALLBACK = "A person can still make the change in the Aether dashboard now.";

export function describeStatus(
  status: number,
  code: string | undefined,
  retryAfterSeconds: number | undefined,
  wording: StatusWording
): string {
  const oauth = wording.credential === "oauth";
  const retryIn = retryAfterSeconds ?? 60;
  if (status === 401) {
    return oauth
      ? "The Aether API refused this connection's sign-in. Reconnect the MCP client to sign in again."
      : `The Aether API at ${wording.host} rejected the API key: it is unknown, expired or revoked. Check that AETHER_MCP_API_URL names the server that issued the key.`;
  }
  if (status === 403 && code === "insufficient_scopes") {
    return oauth ? "This connection lacks the scope this tool needs." : "The API key lacks the read scope this tool needs.";
  }
  if (status === 403 && code === "pending_approval_required") {
    return "The Aether API refused the write: no approved request covers exactly this write.";
  }
  if (status === 403) return "Your role on this app does not allow this.";
  const requester = oauth ? "this connection" : "this API key";
  const requesterAtStart = oauth ? "This connection" : "This API key";
  if (status === 404 && code === "pending_approval_not_found") {
    return `The approval request was not found, or ${requester} did not create it.`;
  }
  if (status === 404) return "App or deployment not found, or you are not a collaborator on it.";
  if (status === 409 && code === "pending_approval_recently_rejected") {
    return `A person rejected exactly this write less than an hour ago, so it cannot be requested again for ${retryIn} seconds. ${DASHBOARD_FALLBACK}`;
  }
  if (status === 429 && code === "too_many_approval_requests") {
    return `${requesterAtStart} asked for approvals too often; it can ask again in ${retryIn} seconds. ${DASHBOARD_FALLBACK}`;
  }
  if (status === 429 && code === "too_many_pending_approvals") {
    return `${requesterAtStart} already has five requests waiting for a person. Wait until they are decided or expire, or retry in ${retryIn} seconds. ${DASHBOARD_FALLBACK}`;
  }
  if (status === 429 && code === "pending_approvals_paused") {
    return `A person rejected three requests from ${requester} within an hour, so it cannot ask for approvals for ${retryIn} seconds. ${DASHBOARD_FALLBACK}`;
  }
  if (status === 429) return `The Aether API rate limit was reached; retry in ${retryIn} seconds.`;
  if (status === 503 && retryAfterSeconds !== undefined) {
    return `The Aether API was busy with another change and changed nothing; retry in ${retryAfterSeconds} seconds.`;
  }
  return `The Aether API answered ${status}.`;
}

export function clientNameHeaderValue(clientName: unknown): string {
  const cleaned = typeof clientName === "string" ? clientName.replace(/[^A-Za-z0-9._ -]/g, "").replace(/\s+/g, " ").trim() : "";
  if (!cleaned) {
    return CLIENT_NAME_PREFIX;
  }
  const room = CLIENT_NAME_MAX_LENGTH - CLIENT_NAME_PREFIX.length - 3;
  return `${CLIENT_NAME_PREFIX} (${cleaned.slice(0, room).trim()})`;
}

interface ErrorShape {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  cause?: unknown;
}

function errorShape(value: unknown): ErrorShape {
  return value !== null && typeof value === "object" ? (value as ErrorShape) : {};
}

function describeTransportFailure(error: unknown, host: string): string {
  if (errorShape(error).name === "TimeoutError") {
    return `The Aether API at ${host} did not answer within ${CLIENT_LIMITS.requestTimeoutMs / 1000} seconds.`;
  }
  if (errorShape(errorShape(error).cause).message === "unexpected redirect") {
    return `The Aether API at ${host} answered with a redirect, which this server never follows.`;
  }
  return `The Aether API at ${host} could not be reached.`;
}

export function transportFailureCode(error: unknown): string {
  const { name, cause } = errorShape(error);
  const code = errorShape(cause).code;
  if (typeof code === "string") return code;
  return typeof name === "string" ? name : "unknown";
}

function readInteger(value: string | null): number | undefined {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorCode(body: unknown): string | undefined {
  const code = isJsonObject(body) ? body.code : undefined;
  return typeof code === "string" && ERROR_CODE_SHAPE.test(code) ? code : undefined;
}

export function openInvocation(
  transport: ApiTransport,
  wording: StatusWording,
  signal?: AbortSignal,
  options: InvocationOptions = {}
): Invocation {
  const budget = options.budget ?? CLIENT_LIMITS.callsPerToolInvocation;
  let calls = 0;
  async function request(apiRequest: ApiRequest): Promise<ApiResult> {
    if (calls >= budget) {
      throw new BudgetError(`A tool may make at most ${budget} Aether API calls.`);
    }
    calls += 1;
    const response = await transport(
      options.clientName === undefined ? apiRequest : { ...apiRequest, clientName: options.clientName },
      signal
    );
    if (response.status < 200 || response.status > 299) {
      const code = errorCode(response.body);
      throw new ApiError(
        describeStatus(response.status, code, response.retryAfterSeconds, wording),
        response.status,
        response.requestId,
        code,
        response.retryAfterSeconds
      );
    }
    if (!isJsonObject(response.body)) {
      throw new ApiError("The Aether API answered with a body this server cannot read.", 502, response.requestId);
    }
    return { status: response.status, body: response.body };
  }
  return {
    get: async (path, query = {}) => (await request({ method: "GET", path, query })).body,
    post: async (path, body) => (await request({ method: "POST", path, ...(body === undefined ? {} : { body }) })).body,
    send: (method, path, body) => request({ method, path, ...(body === undefined ? {} : { body }) }),
  };
}

export interface ApiClientOptions {
  config: McpConfig;
  userAgent: string;
  cliVersion: string;
  fetchImpl?: FetchImpl;
  now?: () => number;
  log?: (text: string) => void;
}

export interface FetchTransport extends ApiTransport {
  assertRoom(calls: number): void;
}

export function createFetchTransport(options: ApiClientOptions): FetchTransport {
  const { config, userAgent, cliVersion, fetchImpl = fetch, now = Date.now, log = () => {} } = options;
  const wording: StatusWording = { credential: "api_key", host: config.host };
  const recentCalls: number[] = [];
  let pausedUntil = 0;
  let unauthorizedUntil = 0;
  let unauthorizedMessage = "";

  function dropExpiredCalls(at: number): void {
    while (recentCalls.length > 0 && recentCalls[0] <= at - 60_000) {
      recentCalls.shift();
    }
  }

  function spendBudget(): void {
    const at = now();
    if (at < unauthorizedUntil) {
      throw new BudgetError(
        `${unauthorizedMessage} This server waits until ${new Date(unauthorizedUntil).toISOString()} before it tries the key again.`
      );
    }
    if (at < pausedUntil) {
      throw new BudgetError(
        `The tenant's API budget is nearly spent, so this MCP server is pausing until ${new Date(
          pausedUntil
        ).toISOString()} to leave it to CI.`
      );
    }
    dropExpiredCalls(at);
    if (recentCalls.length >= CLIENT_LIMITS.callsPerMinute) {
      throw new BudgetError(
        `This MCP server makes at most ${CLIENT_LIMITS.callsPerMinute} Aether API calls per minute, so it does not exhaust the budget your CI shares. Retry in a minute.`
      );
    }
    recentCalls.push(at);
  }

  function assertRoom(calls: number): void {
    const at = now();
    dropExpiredCalls(at);
    const free = CLIENT_LIMITS.callsPerMinute - recentCalls.length;
    if (free >= calls) {
      return;
    }
    const freeAt = recentCalls[calls - free - 1] + 60_000;
    throw new BudgetError(
      `This tool needs up to ${calls} Aether API calls and this MCP server has ${free} left in its per-minute budget. Nothing was sent. Call it again after ${new Date(
        freeAt
      ).toISOString()}.`
    );
  }

  function watchTenantBudget(headers: Headers): void {
    const remaining = readInteger(headers.get("x-ratelimit-remaining"));
    if (remaining === undefined || remaining > CLIENT_LIMITS.tenantRemainingFloor) {
      return;
    }
    const at = now();
    const resetSeconds = readInteger(headers.get("x-ratelimit-reset"));
    const resetAt = resetSeconds === undefined ? at + CLIENT_LIMITS.maxPauseMs : resetSeconds * 1000;
    pausedUntil = Math.min(Math.max(resetAt, at), at + CLIENT_LIMITS.maxPauseMs);
  }

  async function fetchTransport(apiRequest: ApiRequest, signal?: AbortSignal): Promise<ApiResponse> {
    signal?.throwIfAborted();
    spendBudget();

    const target = new URL(config.baseUrl + apiRequest.path);
    for (const [name, value] of Object.entries(apiRequest.query ?? {})) {
      target.searchParams.set(name, String(value));
    }
    const timeout = AbortSignal.timeout(CLIENT_LIMITS.requestTimeoutMs);
    const sendsBody = apiRequest.body !== undefined;
    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(target, {
        method: apiRequest.method,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          Accept: "application/json",
          "User-Agent": userAgent,
          "X-Aether-CLI-Version": cliVersion,
          ...(apiRequest.clientName === undefined ? {} : { [CLIENT_NAME_HEADER]: apiRequest.clientName }),
          ...(sendsBody ? { "Content-Type": "application/json" } : {}),
        },
        ...(sendsBody ? { body: JSON.stringify(apiRequest.body) } : {}),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      text = await response.text();
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      log(`request failed: ${transportFailureCode(error)}`);
      throw new ApiError(describeTransportFailure(error, config.host), 0);
    }

    watchTenantBudget(response.headers);
    const rawRequestId = response.headers.get("x-request-id") ?? "";
    const requestId = REQUEST_ID_SHAPE.test(rawRequestId) ? rawRequestId : undefined;
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const retryAfterSeconds = readInteger(response.headers.get("retry-after"));
    if (response.status === 401) {
      const code = isJsonObject(body) && typeof body.code === "string" ? body.code : undefined;
      unauthorizedUntil = now() + CLIENT_LIMITS.unauthorizedLockMs;
      unauthorizedMessage = describeStatus(401, code, retryAfterSeconds, wording);
    }
    return {
      status: response.status,
      body,
      ...(requestId === undefined ? {} : { requestId }),
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };
  }

  return Object.assign(fetchTransport, { assertRoom });
}

export interface StdioInvocations {
  (signal?: AbortSignal, options?: InvocationOptions): Invocation;
  assertRoom(calls: number): void;
}

export function createStdioInvocations(options: ApiClientOptions): StdioInvocations {
  const transport = createFetchTransport(options);
  const wording: StatusWording = { credential: "api_key", host: options.config.host };
  const open = (signal?: AbortSignal, invocationOptions?: InvocationOptions) =>
    openInvocation(transport, wording, signal, invocationOptions);
  return Object.assign(open, { assertRoom: transport.assertRoom });
}

export function createApiClient(options: ApiClientOptions): (signal?: AbortSignal) => GetJson {
  const open = createStdioInvocations(options);
  return (signal?: AbortSignal) => open(signal).get;
}
