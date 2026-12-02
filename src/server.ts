import { createInterface } from "readline";

import { ApiError, BudgetError, createApiClient, FetchImpl, GetJson, JsonObject, transportFailureCode } from "./api-client";
import { ConfigError, configWarnings, DEFAULT_API_URL, McpConfig, readConfig } from "./config";
import { keyWarnings, readKeyAccess } from "./key-access";
import { LOCAL_COLON_ARGUMENTS, LOCAL_TOOL_NAMES, LOCAL_TOOLS } from "./local-tools";
import { PROJECT_DIRS_VARIABLE, ProjectDirs, projectDirsNotice, ProjectDirsDeps, readProjectDirs } from "./project-dirs";
import { getPrompt, listPrompts, PromptArgumentError } from "./prompts";
import { listResources, readResource } from "./resources";
import { publicTool, ToolDefinition, ToolInputError, TOOLS, validateArguments } from "./tools";
import { untrustedText } from "./text";

export const PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSION = "2025-11-25";

const JSONRPC = "2.0";
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const LEGACY_RESOURCE_NOT_FOUND = -32002;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const LIST_TTL_MS = 3_600_000;

const CAPABILITIES = { tools: {}, prompts: {}, resources: {} };

const INSTRUCTIONS =
  "Beta. Read-only access to Aether OTA releases: apps, the live release per deployment, release history, install health, a rollback dry run, and what the API key can do. Nothing here changes a release. When the user sets AETHER_MCP_PROJECT_DIRS, it also reads React Native projects in those folders to check their Aether setup and to plan a release command that the user runs.";

export const USAGE = [
  "Usage: aether mcp",
  "",
  "Beta. Runs a read-only Model Context Protocol server (revision 2026-07-28, and 2025-11-25 for clients that open with initialize) on stdin and stdout for MCP clients such as Claude Code, Claude Desktop and Cursor.",
  "",
  "Environment:",
  "  AETHER_MCP_API_KEY  An Aether API key (aether_sk_live_…). Give it only the read scope.",
  `  AETHER_MCP_API_URL  The Aether server's root URL. Defaults to ${DEFAULT_API_URL}.`,
  `  ${PROJECT_DIRS_VARIABLE}  Optional. Folders, separated by the system path separator, whose React Native projects check_project and plan_release may read.`,
  "",
  "stdout carries MCP messages only; diagnostics go to stderr.",
].join("\n");

type RequestId = string | number;
type Era = "modern" | "legacy";

export interface ServerOptions {
  env: NodeJS.ProcessEnv;
  version: string;
  write: (chunk: string) => void;
  log?: (text: string) => void;
  fetchImpl?: FetchImpl;
  now?: () => number;
  nodeVersion?: string;
  projectDirsDeps?: ProjectDirsDeps;
}

export interface McpServer {
  config: McpConfig | null;
  configError: ConfigError | null;
  handleLine(line: string): Promise<void>;
  checkKey(signal: AbortSignal): Promise<void>;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || typeof value === "number";
}

export function createServer(options: ServerOptions): McpServer {
  const { env, version, write, log = () => {}, fetchImpl, now = Date.now, nodeVersion, projectDirsDeps } = options;
  let config: McpConfig | null = null;
  let configError: ConfigError | null = null;
  try {
    config = readConfig(env, nodeVersion);
  } catch (error) {
    if (!(error instanceof ConfigError)) {
      throw error;
    }
    configError = error;
  }
  const openInvocation: ((signal?: AbortSignal) => GetJson) | null = config
    ? createApiClient({ config, userAgent: `aether-mcp/${version}`, cliVersion: version, fetchImpl, now, log })
    : null;
  const inFlight = new Map<RequestId, AbortController>();
  const serverInfo = { name: "aether", title: "Aether", version };
  const resultMeta = { "io.modelcontextprotocol/serverInfo": serverInfo };
  let modernRequestSeen = false;
  let legacyInitialized = false;
  let projectDirs: ProjectDirs | null = null;

  function readProjects(): ProjectDirs {
    if (!projectDirs) {
      projectDirs = readProjectDirs(env, projectDirsDeps);
      const notice = projectDirsNotice(projectDirs);
      if (notice) log(notice);
    }
    return projectDirs;
  }

  function toolsFor(): ToolDefinition[] {
    return readProjects().state === "enabled" ? [...TOOLS, ...LOCAL_TOOLS] : TOOLS;
  }

  const send = (message: JsonObject): void => write(`${JSON.stringify(message)}\n`);
  const reply = (era: Era, id: RequestId, result: JsonObject): void =>
    send({ jsonrpc: JSONRPC, id, result: era === "modern" ? { ...result, resultType: "complete", _meta: resultMeta } : result });
  const fail = (id: unknown, code: number, message: string, data?: JsonObject): void =>
    send({
      jsonrpc: JSONRPC,
      ...(isRequestId(id) ? { id } : {}),
      error: data === undefined ? { code, message } : { code, message, data },
    });

  function checkRequestMeta(id: RequestId, params: unknown): boolean {
    const meta = isObject(params) && isObject(params._meta) ? params._meta : undefined;
    const requested = meta?.["io.modelcontextprotocol/protocolVersion"];
    if (typeof requested !== "string") {
      fail(id, INVALID_PARAMS, "params._meta must carry io.modelcontextprotocol/protocolVersion.");
      return false;
    }
    if (requested !== PROTOCOL_VERSION) {
      fail(id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version.", {
        supported: [PROTOCOL_VERSION],
        requested: untrustedText(requested, 40),
      });
      return false;
    }
    if (!isObject(meta?.["io.modelcontextprotocol/clientCapabilities"])) {
      fail(id, INVALID_PARAMS, "params._meta must carry io.modelcontextprotocol/clientCapabilities.");
      return false;
    }
    return true;
  }

  async function callTool(era: Era, id: RequestId, params: JsonObject): Promise<void> {
    const isLocal = typeof params.name === "string" && LOCAL_TOOL_NAMES.has(params.name);
    const tool = (isLocal ? toolsFor() : TOOLS).find((candidate) => candidate.name === params.name);
    if (!tool) {
      fail(id, INVALID_PARAMS, "Unknown tool.", { name: typeof params.name === "string" ? untrustedText(params.name, 64) : null });
      return;
    }
    const toolError = (text: string): void => reply(era, id, { content: [{ type: "text", text }], isError: true });
    if (configError || !openInvocation) {
      toolError(configError ? configError.message : "aether mcp is not configured.");
      return;
    }
    const errors = validateArguments(tool.inputSchema, params.arguments, isLocal ? LOCAL_COLON_ARGUMENTS : undefined);
    if (errors.length > 0) {
      toolError(`Invalid arguments: ${errors.join("; ")}.`);
      return;
    }
    const controller = new AbortController();
    inFlight.set(id, controller);
    try {
      const projects = isLocal ? readProjects() : null;
      const access = projects?.state === "enabled" ? { dirs: projects.dirs, entries: projects.entries } : undefined;
      const structured = await tool.run(openInvocation(controller.signal), (params.arguments as JsonObject | undefined) ?? {}, now, access);
      if (controller.signal.aborted) return;
      reply(era, id, { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured, isError: false });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError) {
        toolError(error.requestId ? `${error.message} (request ${error.requestId})` : error.message);
      } else if (error instanceof BudgetError || error instanceof ToolInputError) {
        toolError(error.message);
      } else {
        log(`tool ${tool.name} failed: ${transportFailureCode(error)}`);
        fail(id, INTERNAL_ERROR, "Internal error.");
      }
    } finally {
      inFlight.delete(id);
    }
  }

  async function handleMessage(message: unknown): Promise<void> {
    if (isObject(message) && message.jsonrpc === JSONRPC && !("method" in message) && ("result" in message || "error" in message)) {
      return;
    }
    if (!isObject(message) || message.jsonrpc !== JSONRPC || typeof message.method !== "string") {
      fail(isObject(message) ? message.id : undefined, INVALID_REQUEST, "Invalid request.");
      return;
    }
    if (!("id" in message)) {
      if (message.method === "notifications/cancelled" && isObject(message.params) && isRequestId(message.params.requestId)) {
        inFlight.get(message.params.requestId)?.abort();
      }
      return;
    }
    const { id, method, params } = message;
    if (!isRequestId(id)) {
      fail(undefined, INVALID_REQUEST, "Request id must be a string or a number.");
      return;
    }
    if (method === "initialize") {
      if (modernRequestSeen) {
        fail(
          id,
          UNSUPPORTED_PROTOCOL_VERSION,
          `This server implements MCP ${PROTOCOL_VERSION} only, which has no initialize handshake.`,
          {
            supported: [PROTOCOL_VERSION],
            requested:
              isObject(params) && typeof params.protocolVersion === "string" ? untrustedText(params.protocolVersion, 40) : null,
          }
        );
        return;
      }
      initialize(id, params);
      return;
    }
    if (carriesModernVersion(params)) {
      modernRequestSeen = true;
      if (!checkRequestMeta(id, params)) {
        return;
      }
      await handleModernRequest(id, method, params as JsonObject);
      return;
    }
    if (legacyInitialized) {
      await handleLegacyRequest(id, method, params);
      return;
    }
    checkRequestMeta(id, params);
  }

  function carriesModernVersion(params: unknown): boolean {
    return isObject(params) && isObject(params._meta) && "io.modelcontextprotocol/protocolVersion" in params._meta;
  }

  function initialize(id: RequestId, params: unknown): void {
    if (!isObject(params) || typeof params.protocolVersion !== "string") {
      fail(id, INVALID_PARAMS, "initialize params must carry protocolVersion.");
      return;
    }
    legacyInitialized = true;
    reply("legacy", id, {
      protocolVersion: LEGACY_PROTOCOL_VERSION,
      capabilities: CAPABILITIES,
      serverInfo,
      instructions: INSTRUCTIONS,
    });
  }

  function listTools(era: Era, id: RequestId, params: JsonObject): void {
    if (params.cursor !== undefined) {
      fail(id, INVALID_PARAMS, "Invalid cursor.");
      return;
    }
    const tools = toolsFor().map(publicTool);
    reply(era, id, era === "modern" ? { tools, ttlMs: LIST_TTL_MS, cacheScope: "private" } : { tools });
  }

  function listStatic(era: Era, id: RequestId, params: JsonObject, key: string, items: unknown[]): void {
    if (params.cursor !== undefined) {
      fail(id, INVALID_PARAMS, "Invalid cursor.");
      return;
    }
    reply(era, id, era === "modern" ? { [key]: items, ttlMs: LIST_TTL_MS, cacheScope: "public" } : { [key]: items });
  }

  function getPromptResult(era: Era, id: RequestId, params: JsonObject): void {
    let prompt: ReturnType<typeof getPrompt>;
    try {
      prompt = getPrompt(params.name, params.arguments);
    } catch (error) {
      if (!(error instanceof PromptArgumentError)) throw error;
      fail(id, INVALID_PARAMS, `Invalid prompt arguments: ${error.message}.`);
      return;
    }
    if (!prompt) {
      fail(id, INVALID_PARAMS, "Unknown prompt.", { name: typeof params.name === "string" ? untrustedText(params.name, 64) : null });
      return;
    }
    reply(era, id, { description: prompt.description, messages: prompt.messages });
  }

  function readResourceResult(era: Era, id: RequestId, params: JsonObject): void {
    const contents = typeof params.uri === "string" ? readResource(params.uri) : null;
    if (!contents) {
      fail(id, era === "modern" ? INVALID_PARAMS : LEGACY_RESOURCE_NOT_FOUND, "Resource not found.", {
        uri: typeof params.uri === "string" ? untrustedText(params.uri, 64) : null,
      });
      return;
    }
    reply(era, id, era === "modern" ? { contents: [contents], ttlMs: LIST_TTL_MS, cacheScope: "public" } : { contents: [contents] });
  }

  function handleShared(era: Era, id: RequestId, method: string, params: JsonObject): boolean {
    if (method === "prompts/list") listStatic(era, id, params, "prompts", listPrompts());
    else if (method === "prompts/get") getPromptResult(era, id, params);
    else if (method === "resources/list") listStatic(era, id, params, "resources", listResources());
    else if (method === "resources/templates/list") listStatic(era, id, params, "resourceTemplates", []);
    else if (method === "resources/read") readResourceResult(era, id, params);
    else return false;
    return true;
  }

  async function handleModernRequest(id: RequestId, method: string, params: JsonObject): Promise<void> {
    if (method === "server/discover") {
      reply("modern", id, {
        supportedVersions: [PROTOCOL_VERSION],
        capabilities: CAPABILITIES,
        instructions: INSTRUCTIONS,
        ttlMs: LIST_TTL_MS,
        cacheScope: "public",
      });
      return;
    }
    if (method === "tools/list") {
      listTools("modern", id, params);
      return;
    }
    if (method === "tools/call") {
      await callTool("modern", id, params);
      return;
    }
    if (handleShared("modern", id, method, params)) return;
    fail(id, METHOD_NOT_FOUND, "Method not found.");
  }

  async function handleLegacyRequest(id: RequestId, method: string, params: unknown): Promise<void> {
    if (params !== undefined && !isObject(params)) {
      fail(id, INVALID_PARAMS, "Invalid params.");
      return;
    }
    const requestParams = params ?? {};
    if (method === "ping") {
      reply("legacy", id, {});
      return;
    }
    if (method === "tools/list") {
      listTools("legacy", id, requestParams);
      return;
    }
    if (method === "tools/call") {
      await callTool("legacy", id, requestParams);
      return;
    }
    if (handleShared("legacy", id, method, requestParams)) return;
    fail(id, METHOD_NOT_FOUND, "Method not found.");
  }

  async function checkKey(signal: AbortSignal): Promise<void> {
    if (!openInvocation) {
      return;
    }
    try {
      const access = await readKeyAccess(openInvocation(signal));
      const warnings = access ? keyWarnings(access, now()) : [];
      if (warnings.length > 0) {
        log(`warning: ${warnings.join(" ")}`);
      }
    } catch (error) {
      const alreadyLogged = error instanceof ApiError && error.status === 0;
      if (signal.aborted || alreadyLogged) {
        return;
      }
      const reason = error instanceof ApiError || error instanceof BudgetError ? error.message : transportFailureCode(error);
      log(`could not read what the API key can do: ${reason}`);
    }
  }

  return {
    config,
    configError,
    checkKey,
    async handleLine(line: string): Promise<void> {
      if (!line.trim()) {
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        fail(undefined, PARSE_ERROR, "Parse error.");
        return;
      }
      try {
        await handleMessage(message);
      } catch (error) {
        log(`message handling failed: ${transportFailureCode(error)}`);
        if (isObject(message) && "method" in message && isRequestId(message.id)) {
          fail(message.id, INTERNAL_ERROR, "Internal error.");
        }
      }
    },
  };
}

export interface MainOptions {
  argv: string[];
  version: string;
}

export function main(options: MainOptions): void {
  const log = (text: string): void => {
    process.stderr.write(`[aether mcp] ${text}\n`);
  };
  if (options.argv.length === 1 && (options.argv[0] === "--help" || options.argv[0] === "-h")) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 0;
    return;
  }
  if (options.argv.length > 0) {
    log(`aether mcp takes no arguments; run "aether mcp --help" for its environment variables.`);
    process.exitCode = 2;
    return;
  }

  process.stdout.on("error", () => process.exit(0));
  process.stderr.on("error", () => {});
  const server = createServer({ env: process.env, version: options.version, write: (chunk) => process.stdout.write(chunk), log });
  for (const warning of configWarnings(process.env)) {
    log(warning);
  }
  if (server.configError) {
    log(server.configError.message);
  } else if (server.config) {
    log(`serving read-only tools for ${server.config.origin} (beta, MCP ${PROTOCOL_VERSION})`);
  }
  const keyCheck = new AbortController();
  let keyCheckState: "waiting" | "pending" | "settled" = "waiting";
  const handling = new Set<Promise<void>>();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const handled = server
      .handleLine(line)
      .catch((error: unknown) => log(`message handling failed: ${transportFailureCode(error)}`))
      .finally(() => handling.delete(handled));
    handling.add(handled);
    if (keyCheckState === "waiting") {
      keyCheckState = "pending";
      void server.checkKey(keyCheck.signal).finally(() => {
        keyCheckState = "settled";
      });
    }
  });
  lines.on("close", () => {
    if (keyCheckState !== "pending") {
      return;
    }
    keyCheck.abort();
    void Promise.all(handling).then(() => process.stdout.write("", () => process.exit(0)));
  });
}
