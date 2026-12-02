import { ApiError, BudgetError, JsonObject, transportFailureCode } from "./api-client";
import type { ProjectAccess } from "./project-files";
import { getPrompt, listPrompts, PromptArgumentError } from "./prompts";
import { listResources, readResource } from "./resources";
import { CallContext, InputRequired, publicTool, ToolApi, ToolDefinition, ToolInputError, validateArguments } from "./tools";
import { untrustedText } from "./text";

export const PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSION = "2025-11-25";

export const JSONRPC_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  legacyResourceNotFound: -32002,
  unsupportedProtocolVersion: -32022,
} as const;

const JSONRPC = "2.0";
const LIST_TTL_MS = 3_600_000;
const CAPABILITIES = { tools: {}, prompts: {}, resources: {} };

export type RequestId = string | number;
export type Era = "modern" | "legacy";
export type CacheScope = "public" | "private";

export interface ServerInfo {
  name: string;
  title: string;
  version: string;
}

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || typeof value === "number";
}

export type ModernParams = JsonObject & { _meta: JsonObject };

export function carriesModernVersion(params: unknown): params is ModernParams {
  return isObject(params) && isObject(params._meta) && "io.modelcontextprotocol/protocolVersion" in params._meta;
}

export type Answer = JsonObject | null | Promise<JsonObject | null>;

export function errorMessage(id: unknown, code: number, message: string, data?: JsonObject): JsonObject {
  return {
    jsonrpc: JSONRPC,
    ...(isRequestId(id) ? { id } : {}),
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

export interface CallSetup {
  colonArguments?: ReadonlySet<string>;
}

export interface OpenedCall {
  api: ToolApi;
  projects?: ProjectAccess;
}

export interface CallOrigin {
  clientName?: string;
}

function modernClientName(meta: JsonObject): string | undefined {
  const info = meta["io.modelcontextprotocol/clientInfo"];
  return isObject(info) && typeof info.name === "string" ? info.name : undefined;
}

function declaresUrlElicitation(meta: JsonObject): boolean {
  const capabilities = meta["io.modelcontextprotocol/clientCapabilities"];
  const elicitation = isObject(capabilities) ? capabilities.elicitation : undefined;
  return isObject(elicitation) && isObject(elicitation.url);
}

function callContext(era: Era, params: JsonObject): { context: CallContext; origin: CallOrigin } {
  if (era === "legacy" || !isObject(params._meta)) {
    return { context: { urlElicitation: false }, origin: {} };
  }
  return {
    context: {
      urlElicitation: declaresUrlElicitation(params._meta),
      ...(isObject(params.inputResponses) ? { inputResponses: params.inputResponses } : {}),
      ...(params.requestState === undefined ? {} : { requestState: params.requestState }),
    },
    origin: { clientName: modernClientName(params._meta) },
  };
}

export interface DispatcherHooks {
  serverInfo: ServerInfo;
  instructions: string;
  toolsCacheScope: CacheScope;
  listTools(): ToolDefinition[];
  findTool(name: unknown): ToolDefinition | undefined;
  prepareCall(tool: ToolDefinition): CallSetup | string;
  openCall(tool: ToolDefinition, signal: AbortSignal, origin: CallOrigin): OpenedCall;
  now: () => number;
  log: (text: string) => void;
}

export interface Dispatcher {
  checkRequestMeta(id: RequestId, params: unknown): JsonObject | null;
  initialize(id: RequestId, params: unknown): { response: JsonObject; initialized: boolean };
  modern(id: RequestId, method: string, params: JsonObject, signal: AbortSignal): Answer;
  legacy(id: RequestId, method: string, params: unknown, signal: AbortSignal): Answer;
}

export function createDispatcherCore(hooks: DispatcherHooks): Dispatcher {
  const resultMeta = { "io.modelcontextprotocol/serverInfo": hooks.serverInfo };
  const reply = (era: Era, id: RequestId, result: JsonObject): JsonObject => ({
    jsonrpc: JSONRPC,
    id,
    result: era === "modern" ? { ...result, resultType: "complete", _meta: resultMeta } : result,
  });
  const fail = errorMessage;

  function checkRequestMeta(id: RequestId, params: unknown): JsonObject | null {
    const meta = isObject(params) && isObject(params._meta) ? params._meta : undefined;
    const requested = meta?.["io.modelcontextprotocol/protocolVersion"];
    if (typeof requested !== "string") {
      return fail(id, JSONRPC_ERRORS.invalidParams, "params._meta must carry io.modelcontextprotocol/protocolVersion.");
    }
    if (requested !== PROTOCOL_VERSION) {
      return fail(id, JSONRPC_ERRORS.unsupportedProtocolVersion, "Unsupported protocol version.", {
        supported: [PROTOCOL_VERSION],
        requested: untrustedText(requested, 40),
      });
    }
    if (!isObject(meta?.["io.modelcontextprotocol/clientCapabilities"])) {
      return fail(id, JSONRPC_ERRORS.invalidParams, "params._meta must carry io.modelcontextprotocol/clientCapabilities.");
    }
    return null;
  }

  function callTool(era: Era, id: RequestId, params: JsonObject, signal: AbortSignal): Answer {
    const tool = hooks.findTool(params.name);
    if (!tool) {
      return fail(id, JSONRPC_ERRORS.invalidParams, "Unknown tool.", {
        name: typeof params.name === "string" ? untrustedText(params.name, 64) : null,
      });
    }
    const toolError = (text: string): JsonObject => reply(era, id, { content: [{ type: "text", text }], isError: true });
    const setup = hooks.prepareCall(tool);
    if (typeof setup === "string") {
      return toolError(setup);
    }
    const errors = validateArguments(tool.inputSchema, params.arguments, setup.colonArguments, tool.freeTextArguments);
    if (errors.length > 0) {
      return toolError(`Invalid arguments: ${errors.join("; ")}.`);
    }
    return runTool(era, id, tool, params, signal, toolError);
  }

  async function runTool(
    era: Era,
    id: RequestId,
    tool: ToolDefinition,
    params: JsonObject,
    signal: AbortSignal,
    toolError: (text: string) => JsonObject
  ): Promise<JsonObject | null> {
    try {
      const { context, origin } = callContext(era, params);
      const { api, projects } = hooks.openCall(tool, signal, origin);
      const structured = await tool.run(api, (params.arguments as JsonObject | undefined) ?? {}, hooks.now, projects, context);
      if (signal.aborted) return null;
      if (structured instanceof InputRequired) {
        if (era !== "modern") {
          hooks.log(`tool ${tool.name} asked for input outside the 2026-07-28 revision`);
          return fail(id, JSONRPC_ERRORS.internalError, "Internal error.");
        }
        return {
          jsonrpc: JSONRPC,
          id,
          result: {
            resultType: "input_required",
            inputRequests: structured.inputRequests,
            requestState: structured.requestState,
            _meta: resultMeta,
          },
        };
      }
      return reply(era, id, {
        content: [{ type: "text", text: JSON.stringify(structured) }],
        structuredContent: structured,
        isError: false,
      });
    } catch (error) {
      if (signal.aborted) return null;
      if (error instanceof ApiError) {
        return toolError(error.requestId ? `${error.message} (request ${error.requestId})` : error.message);
      }
      if (error instanceof BudgetError || error instanceof ToolInputError) {
        return toolError(error.message);
      }
      hooks.log(`tool ${tool.name} failed: ${transportFailureCode(error)}`);
      return fail(id, JSONRPC_ERRORS.internalError, "Internal error.");
    }
  }

  function initialize(id: RequestId, params: unknown): { response: JsonObject; initialized: boolean } {
    if (!isObject(params) || typeof params.protocolVersion !== "string") {
      return { response: fail(id, JSONRPC_ERRORS.invalidParams, "initialize params must carry protocolVersion."), initialized: false };
    }
    return {
      response: reply("legacy", id, {
        protocolVersion: LEGACY_PROTOCOL_VERSION,
        capabilities: CAPABILITIES,
        serverInfo: hooks.serverInfo,
        instructions: hooks.instructions,
      }),
      initialized: true,
    };
  }

  function listTools(era: Era, id: RequestId, params: JsonObject): JsonObject {
    if (params.cursor !== undefined) {
      return fail(id, JSONRPC_ERRORS.invalidParams, "Invalid cursor.");
    }
    const tools = hooks.listTools().map(publicTool);
    return reply(era, id, era === "modern" ? { tools, ttlMs: LIST_TTL_MS, cacheScope: hooks.toolsCacheScope } : { tools });
  }

  function listStatic(era: Era, id: RequestId, params: JsonObject, key: string, items: unknown[]): JsonObject {
    if (params.cursor !== undefined) {
      return fail(id, JSONRPC_ERRORS.invalidParams, "Invalid cursor.");
    }
    return reply(era, id, era === "modern" ? { [key]: items, ttlMs: LIST_TTL_MS, cacheScope: "public" } : { [key]: items });
  }

  function getPromptResult(era: Era, id: RequestId, params: JsonObject): JsonObject {
    let prompt: ReturnType<typeof getPrompt>;
    try {
      prompt = getPrompt(params.name, params.arguments);
    } catch (error) {
      if (!(error instanceof PromptArgumentError)) throw error;
      return fail(id, JSONRPC_ERRORS.invalidParams, `Invalid prompt arguments: ${error.message}.`);
    }
    if (!prompt) {
      return fail(id, JSONRPC_ERRORS.invalidParams, "Unknown prompt.", {
        name: typeof params.name === "string" ? untrustedText(params.name, 64) : null,
      });
    }
    return reply(era, id, { description: prompt.description, messages: prompt.messages });
  }

  function readResourceResult(era: Era, id: RequestId, params: JsonObject): JsonObject {
    const contents = typeof params.uri === "string" ? readResource(params.uri) : null;
    if (!contents) {
      return fail(id, era === "modern" ? JSONRPC_ERRORS.invalidParams : JSONRPC_ERRORS.legacyResourceNotFound, "Resource not found.", {
        uri: typeof params.uri === "string" ? untrustedText(params.uri, 64) : null,
      });
    }
    return reply(
      era,
      id,
      era === "modern" ? { contents: [contents], ttlMs: LIST_TTL_MS, cacheScope: "public" } : { contents: [contents] }
    );
  }

  function handleShared(era: Era, id: RequestId, method: string, params: JsonObject): JsonObject | null {
    if (method === "prompts/list") return listStatic(era, id, params, "prompts", listPrompts());
    if (method === "prompts/get") return getPromptResult(era, id, params);
    if (method === "resources/list") return listStatic(era, id, params, "resources", listResources());
    if (method === "resources/templates/list") return listStatic(era, id, params, "resourceTemplates", []);
    if (method === "resources/read") return readResourceResult(era, id, params);
    return null;
  }

  function modern(id: RequestId, method: string, params: JsonObject, signal: AbortSignal): Answer {
    if (method === "server/discover") {
      return reply("modern", id, {
        supportedVersions: [PROTOCOL_VERSION],
        capabilities: CAPABILITIES,
        instructions: hooks.instructions,
        ttlMs: LIST_TTL_MS,
        cacheScope: "public",
      });
    }
    if (method === "tools/list") return listTools("modern", id, params);
    if (method === "tools/call") return callTool("modern", id, params, signal);
    return handleShared("modern", id, method, params) ?? fail(id, JSONRPC_ERRORS.methodNotFound, "Method not found.");
  }

  function legacy(id: RequestId, method: string, params: unknown, signal: AbortSignal): Answer {
    if (params !== undefined && !isObject(params)) {
      return fail(id, JSONRPC_ERRORS.invalidParams, "Invalid params.");
    }
    const requestParams = params ?? {};
    if (method === "ping") return reply("legacy", id, {});
    if (method === "tools/list") return listTools("legacy", id, requestParams);
    if (method === "tools/call") return callTool("legacy", id, requestParams, signal);
    return handleShared("legacy", id, method, requestParams) ?? fail(id, JSONRPC_ERRORS.methodNotFound, "Method not found.");
  }

  return { checkRequestMeta, initialize, modern, legacy };
}
