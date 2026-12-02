import { createInterface } from "readline";

import {
  ApiError,
  BudgetError,
  clientNameHeaderValue,
  createStdioInvocations,
  FetchImpl,
  Invocation,
  JsonObject,
  StdioInvocations,
  transportFailureCode,
} from "./api-client";
import { ConfigError, configWarnings, DEFAULT_API_URL, DEFAULT_DASHBOARD_ORIGIN, McpConfig, readConfig } from "./config";
import {
  Answer,
  createDispatcherCore,
  errorMessage,
  isObject,
  isRequestId,
  JSONRPC_ERRORS,
  LEGACY_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  RequestId,
  carriesModernVersion,
} from "./dispatcher";
import { keyWarnings, readKeyAccess } from "./key-access";
import { LOCAL_COLON_ARGUMENTS, LOCAL_TOOL_NAMES, LOCAL_TOOLS } from "./local-tools";
import { PROJECT_DIRS_VARIABLE, ProjectDirs, projectDirsNotice, ProjectDirsDeps, readProjectDirs } from "./project-dirs";
import { ApprovalMemory, ToolApi, ToolDefinition, TOOLS } from "./tools";
import { untrustedText } from "./text";
import { ProcessApprovalMemory, withWriteTools, WRITE_TOOL_NAMES } from "./write-tools";

export { LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION };

const JSONRPC = "2.0";

const API_TOOLS: ToolDefinition[] = withWriteTools(TOOLS);

const INSTRUCTIONS =
  "Beta. Access to Aether OTA releases: apps, the live release per deployment, release history, install health, a rollback dry run, and what the API key can do. Three tools change releases (rollback_release, promote_release, update_release), and only after a person approves the exact change on the Aether dashboard; use them only when the user asks for that change. When the user sets AETHER_MCP_PROJECT_DIRS, it also reads React Native projects in those folders to check their Aether setup and to plan a release command that the user runs.";

export const USAGE = [
  "Usage: aether mcp",
  "",
  "Beta. Runs a Model Context Protocol server (revision 2026-07-28, and 2025-11-25 for clients that open with initialize) on stdin and stdout for MCP clients such as Claude Code, Claude Desktop and Cursor. Its tools read releases; three of them change releases, each only after a person approves the change on the Aether dashboard.",
  "",
  "Environment:",
  "  AETHER_MCP_API_KEY  An Aether API key (aether_sk_live_…). The read scope is enough to read; changing releases needs the deploy scope on a key that requires approval.",
  `  AETHER_MCP_API_URL  The Aether server's root URL. Defaults to ${DEFAULT_API_URL}.`,
  `  ${PROJECT_DIRS_VARIABLE}  Optional. Folders, separated by the system path separator, whose React Native projects check_project and plan_release may read.`,
  "",
  "stdout carries MCP messages only; diagnostics go to stderr.",
].join("\n");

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

interface StdioSession {
  invocations: StdioInvocations;
  approvals: ApprovalMemory;
  apiOrigin: string;
  dashboardOrigin?: string;
}

function stdioToolApi(invocation: Invocation, session: StdioSession): ToolApi {
  return {
    ...invocation,
    credential: "api_key",
    readAccess: () => readKeyAccess(invocation.get),
    writeToolsServed: true,
    apiOrigin: session.apiOrigin,
    ...(session.dashboardOrigin === undefined ? {} : { dashboardOrigin: session.dashboardOrigin }),
    approvals: session.approvals,
    assertRoom: session.invocations.assertRoom,
  };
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
  const openInvocation: StdioInvocations | null = config
    ? createStdioInvocations({ config, userAgent: `aether-mcp/${version}`, cliVersion: version, fetchImpl, now, log })
    : null;
  const session: StdioSession | null =
    config && openInvocation
      ? {
          invocations: openInvocation,
          approvals: new ProcessApprovalMemory(),
          apiOrigin: config.origin,
          ...(config.origin === new URL(DEFAULT_API_URL).origin ? { dashboardOrigin: DEFAULT_DASHBOARD_ORIGIN } : {}),
        }
      : null;
  let legacyClientName: string | undefined;
  const inFlight = new Map<RequestId, AbortController>();
  const serverInfo = { name: "aether", title: "Aether", version };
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
    return readProjects().state === "enabled" ? [...API_TOOLS, ...LOCAL_TOOLS] : API_TOOLS;
  }

  const isLocalTool = (tool: ToolDefinition): boolean => LOCAL_TOOL_NAMES.has(tool.name);

  const dispatcher = createDispatcherCore({
    serverInfo,
    instructions: INSTRUCTIONS,
    toolsCacheScope: "private",
    listTools: toolsFor,
    findTool(name) {
      const isLocal = typeof name === "string" && LOCAL_TOOL_NAMES.has(name);
      return (isLocal ? toolsFor() : API_TOOLS).find((candidate) => candidate.name === name);
    },
    prepareCall(tool) {
      if (configError || !openInvocation) {
        return configError ? configError.message : "aether mcp is not configured.";
      }
      return isLocalTool(tool) ? { colonArguments: LOCAL_COLON_ARGUMENTS } : {};
    },
    openCall(tool, signal, origin) {
      const projects = isLocalTool(tool) ? readProjects() : null;
      const access = projects?.state === "enabled" ? { dirs: projects.dirs, entries: projects.entries } : undefined;
      if (!openInvocation || !session) {
        throw new Error("aether mcp is not configured.");
      }
      const invocation = openInvocation(signal, {
        budget: tool.apiCallBudget,
        ...(WRITE_TOOL_NAMES.has(tool.name) ? { clientName: clientNameHeaderValue(origin.clientName ?? legacyClientName) } : {}),
      });
      return { api: stdioToolApi(invocation, session), projects: access };
    },
    now,
    log,
  });

  const send = (message: JsonObject): void => write(`${JSON.stringify(message)}\n`);
  const sendIfAny = (message: JsonObject | null): void => {
    if (message) send(message);
  };

  async function withCancellation(id: RequestId, run: (signal: AbortSignal) => Answer): Promise<void> {
    const controller = new AbortController();
    const answer = run(controller.signal);
    if (!(answer instanceof Promise)) {
      sendIfAny(answer);
      return;
    }
    inFlight.set(id, controller);
    try {
      sendIfAny(await answer);
    } finally {
      inFlight.delete(id);
    }
  }

  async function handleMessage(message: unknown): Promise<void> {
    if (isObject(message) && message.jsonrpc === JSONRPC && !("method" in message) && ("result" in message || "error" in message)) {
      return;
    }
    if (!isObject(message) || message.jsonrpc !== JSONRPC || typeof message.method !== "string") {
      send(errorMessage(isObject(message) ? message.id : undefined, JSONRPC_ERRORS.invalidRequest, "Invalid request."));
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
      send(errorMessage(undefined, JSONRPC_ERRORS.invalidRequest, "Request id must be a string or a number."));
      return;
    }
    if (method === "initialize") {
      if (modernRequestSeen) {
        send(
          errorMessage(
            id,
            JSONRPC_ERRORS.unsupportedProtocolVersion,
            `This server implements MCP ${PROTOCOL_VERSION} only, which has no initialize handshake.`,
            {
              supported: [PROTOCOL_VERSION],
              requested:
                isObject(params) && typeof params.protocolVersion === "string" ? untrustedText(params.protocolVersion, 40) : null,
            }
          )
        );
        return;
      }
      const { response, initialized } = dispatcher.initialize(id, params);
      if (initialized) {
        legacyInitialized = true;
        const info = isObject(params) && isObject(params.clientInfo) ? params.clientInfo : undefined;
        legacyClientName = info && typeof info.name === "string" ? info.name : undefined;
      }
      send(response);
      return;
    }
    if (carriesModernVersion(params)) {
      modernRequestSeen = true;
      const refusal = dispatcher.checkRequestMeta(id, params);
      if (refusal) {
        send(refusal);
        return;
      }
      await withCancellation(id, (signal) => dispatcher.modern(id, method, params, signal));
      return;
    }
    if (legacyInitialized) {
      await withCancellation(id, (signal) => dispatcher.legacy(id, method, params, signal));
      return;
    }
    sendIfAny(dispatcher.checkRequestMeta(id, params));
  }

  async function checkKey(signal: AbortSignal): Promise<void> {
    if (!openInvocation) {
      return;
    }
    try {
      const access = await readKeyAccess(openInvocation(signal).get);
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
        send(errorMessage(undefined, JSONRPC_ERRORS.parseError, "Parse error."));
        return;
      }
      try {
        await handleMessage(message);
      } catch (error) {
        log(`message handling failed: ${transportFailureCode(error)}`);
        if (isObject(message) && "method" in message && isRequestId(message.id)) {
          send(errorMessage(message.id, JSONRPC_ERRORS.internalError, "Internal error."));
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
    log(`serving tools for ${server.config.origin} (beta, MCP ${PROTOCOL_VERSION})`);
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
