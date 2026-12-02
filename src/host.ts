import { ApiError, ApiTransport, JsonObject, openInvocation, StatusWording } from "./api-client";
import {
  carriesModernVersion,
  createDispatcherCore,
  errorMessage,
  isObject,
  isRequestId,
  JSONRPC_ERRORS,
  LEGACY_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
} from "./dispatcher";
import { KeyAccess, parseKeyAccess } from "./key-access";
import { untrustedText } from "./text";
import { RequiredScope, requiredScopeOf, ToolApi, ToolDefinition, TOOLS } from "./tools";

const packageJson: { version: string } = require("../package.json");

export const PACKAGE_VERSION = packageJson.version;

export const REMOTE_INSTRUCTIONS =
  "Beta. Read-only access to Aether OTA releases for the account this connection signed in as: apps, the live release per deployment, release history, install health, a rollback dry run, and what this connection can do. Nothing here changes a release.";

const REMOTE_WRITE_INSTRUCTIONS =
  "Beta. Access to Aether OTA releases for the account this connection signed in as: apps, the live release per deployment, release history, install health, a rollback dry run, and what this connection can do. The tools that change releases do so only after a person approves the exact change on the Aether dashboard; use them only when the user asks for that change.";

const HOST_WORDING: StatusWording = { credential: "oauth", host: "the Aether API" };

export interface HostDispatcherOptions {
  transport: ApiTransport;
  readAccess: () => Promise<unknown>;
  catalog?: ToolDefinition[];
  now?: () => number;
  log?: (text: string) => void;
}

export interface HostRequest {
  protocolVersionHeader?: string;
  signal: AbortSignal;
}

export interface HostDispatcher {
  handle(message: unknown, request: HostRequest): Promise<JsonObject | null>;
  requiredScope(message: unknown): RequiredScope | null;
}

async function readHostAccess(readAccess: () => Promise<unknown>): Promise<KeyAccess | null> {
  const raw = await readAccess();
  if (raw === null) {
    return null;
  }
  const access = parseKeyAccess(raw);
  if (!access) {
    throw new ApiError("The Aether API described this connection in a way this server cannot read.", 502);
  }
  return access;
}

export function createHostDispatcher(options: HostDispatcherOptions): HostDispatcher {
  const { transport, readAccess, catalog = TOOLS, now = Date.now, log = () => {} } = options;
  const findTool = (name: unknown): ToolDefinition | undefined => catalog.find((candidate) => candidate.name === name);
  const writeToolsServed = catalog.some((tool) => requiredScopeOf(tool) === "deploy");

  const core = createDispatcherCore({
    serverInfo: { name: "aether", title: "Aether", version: PACKAGE_VERSION },
    instructions: writeToolsServed ? REMOTE_WRITE_INSTRUCTIONS : REMOTE_INSTRUCTIONS,
    toolsCacheScope: "public",
    listTools: () => catalog,
    findTool,
    prepareCall: () => ({}),
    openCall(_tool, signal) {
      const invocation = openInvocation(transport, HOST_WORDING, signal);
      const api: ToolApi = { ...invocation, credential: "oauth", readAccess: () => readHostAccess(readAccess), writeToolsServed };
      return { api };
    },
    now,
    log,
  });

  return {
    requiredScope(message) {
      if (!isObject(message) || message.method !== "tools/call" || !isObject(message.params)) {
        return null;
      }
      const tool = findTool(message.params.name);
      return tool ? requiredScopeOf(tool) : null;
    },

    async handle(message, request) {
      if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
        return errorMessage(isObject(message) ? message.id : undefined, JSONRPC_ERRORS.invalidRequest, "Invalid request.");
      }
      if (!("id" in message)) {
        return null;
      }
      const { id, method, params } = message;
      if (!isRequestId(id)) {
        return errorMessage(undefined, JSONRPC_ERRORS.invalidRequest, "Request id must be a string or a number.");
      }
      if (method === "initialize") {
        return core.initialize(id, params).response;
      }
      if (carriesModernVersion(params)) {
        return core.checkRequestMeta(id, params) ?? core.modern(id, method, params, request.signal);
      }
      if (request.protocolVersionHeader === LEGACY_PROTOCOL_VERSION) {
        return core.legacy(id, method, params, request.signal);
      }
      return errorMessage(id, JSONRPC_ERRORS.unsupportedProtocolVersion, "Unsupported protocol version.", {
        supported: [PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION],
        requested: typeof request.protocolVersionHeader === "string" ? untrustedText(request.protocolVersionHeader, 40) : null,
      });
    },
  };
}
