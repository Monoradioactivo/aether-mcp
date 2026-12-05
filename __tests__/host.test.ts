import type { ApiRequest, ApiResponse } from "../src/api-client";
import { CLIENT_LIMITS } from "../src/api-client";
import { LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION } from "../src/dispatcher";
import { createHostDispatcher, HostDispatcherOptions } from "../src/host";
import { publicTool, ToolDefinition, TOOLS } from "../src/tools";
import { WRITE_TOOLS } from "../src/write-tools";

const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};

const STUB_WRITE_TOOL: ToolDefinition = {
  name: "stub_rollback",
  title: "Stub rollback",
  description: "Test-only write tool.",
  inputSchema: {
    type: "object",
    properties: { app: { type: "string", minLength: 1, maxLength: 64 } },
    required: ["app"],
    additionalProperties: false,
  },
  outputSchema: { type: "object" },
  annotations: { readOnlyHint: false },
  requiredScope: "deploy",
  async run({ post }, args) {
    return post(`/apps/${encodeURIComponent(args.app as string)}/deployments/Production/rollbacks/dry-run`, { label: "v1" });
  },
};

interface Recorded {
  request: ApiRequest;
  argumentCount: number;
}

function recordingTransport(answer: (request: ApiRequest) => ApiResponse) {
  const recorded: Recorded[] = [];
  const transport = async (...args: unknown[]): Promise<ApiResponse> => {
    const request = args[0] as ApiRequest;
    recorded.push({ request, argumentCount: args.length });
    return answer(request);
  };
  return { recorded, transport };
}

function dispatcher(options: Partial<HostDispatcherOptions> & Pick<HostDispatcherOptions, "transport">) {
  return createHostDispatcher({
    readAccess: async () => ({ scopes: ["read"], expires_at: "2027-01-01T00:00:00.000Z", approval_required: true }),
    now: () => Date.parse("2026-12-02T00:00:00.000Z"),
    ...options,
  });
}

const signal = () => new AbortController().signal;
const call = (name: string, args: unknown, id: number | string = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { _meta: META, name, arguments: args },
});

describe("the host dispatcher", () => {
  test("reads no environment variable and never calls fetch while it answers a tool call", async () => {
    const { recorded, transport } = recordingTransport(() => ({
      status: 200,
      body: { apps: [{ name: "Shop", deployments: [{ name: "Production" }] }] },
    }));
    const realEnv = process.env;
    const realFetch = globalThis.fetch;
    const envReads: string[] = [];
    process.env = new Proxy(realEnv, {
      get(target, name) {
        envReads.push(String(name));
        return Reflect.get(target, name);
      },
    });
    globalThis.fetch = (async () => {
      throw new Error("fetch must not be called");
    }) as typeof fetch;
    try {
      const host = dispatcher({ transport });
      const answer = await host.handle(call("list_apps", {}), { signal: signal() });
      expect((answer as any).result.isError).toBe(false);
      expect((answer as any).result.structuredContent.apps).toEqual([{ name: "Shop", deployments: ["Production"] }]);
    } finally {
      process.env = realEnv;
      globalThis.fetch = realFetch;
    }
    expect(envReads).toEqual([]);
    expect(recorded).toHaveLength(1);
  });

  test("hands the transport a method, a path, a query and a body, and nothing that could carry a header", async () => {
    const { recorded, transport } = recordingTransport(() => ({ status: 200, body: { apps: [] } }));
    await dispatcher({ transport }).handle(call("list_apps", {}), { signal: signal() });
    expect(Object.keys(recorded[0].request).sort()).toEqual(["method", "path", "query"]);
    expect(recorded[0].request).toEqual({ method: "GET", path: "/apps", query: {} });
    expect(recorded[0].argumentCount).toBe(2);
  });

  test("carries a POST with its JSON body for a write tool, which only a catalog seam can add", async () => {
    const { recorded, transport } = recordingTransport(() => ({ status: 200, body: { wouldBePackage: { label: "v4" } } }));
    const host = dispatcher({ transport, catalog: [...TOOLS, STUB_WRITE_TOOL] });
    const message = call("stub_rollback", { app: "Shop" });
    expect(host.requiredScope(message)).toBe("deploy");
    expect(host.requiredScope(call("list_apps", {}))).toBe("read");
    expect(host.requiredScope(call("no_such_tool", {}))).toBeNull();
    const answer = (await host.handle(message, { signal: signal() })) as any;
    expect(answer.result.isError).toBe(false);
    expect(recorded.map((entry) => entry.request)).toEqual([
      { method: "POST", path: "/apps/Shop/deployments/Production/rollbacks/dry-run", body: { label: "v1" } },
    ]);
  });

  test("lists the catalog without the required scope, and the shipped catalog has no write tool", async () => {
    const { transport } = recordingTransport(() => ({ status: 200, body: {} }));
    const answer = (await dispatcher({ transport, catalog: [...TOOLS, STUB_WRITE_TOOL] }).handle(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: META } },
      { signal: signal() }
    )) as any;
    expect(answer.result.cacheScope).toBe("public");
    for (const tool of answer.result.tools) {
      expect(tool).not.toHaveProperty("requiredScope");
      expect(tool).not.toHaveProperty("run");
    }
    expect(TOOLS.every((tool) => tool.requiredScope === undefined)).toBe(true);
    expect(TOOLS.map(publicTool)).toEqual(TOOLS.map((tool) => publicTool({ ...tool, requiredScope: "read" })));
  });

  test("answers get_access from the injected access, with the connection's wording", async () => {
    const { recorded, transport } = recordingTransport(() => ({ status: 200, body: {} }));
    const host = dispatcher({
      transport,
      readAccess: async () => ({ scopes: ["read", "deploy"], expires_at: "2026-12-03T00:00:00.000Z", approval_required: true }),
    });
    const answer = (await host.handle(call("get_access", {}), { signal: signal() })) as any;
    const access = answer.result.structuredContent;
    expect(recorded).toHaveLength(0);
    expect(access).toMatchObject({ available: true, scopes: ["read", "deploy"], grantsDeploy: true, approvalRequired: true });
    expect(access.warnings.join(" ")).toContain("This connection holds the deploy scope");
    expect(access.warnings.join(" ")).toContain("sign-in ends at 2026-12-03T00:00:00.000Z");
    expect(JSON.stringify(access)).not.toContain("API key holds");
  });

  test("refuses access data it cannot read as a tool error, not a description", async () => {
    const { transport } = recordingTransport(() => ({ status: 200, body: {} }));
    const host = dispatcher({ transport, readAccess: async () => ({ scopes: "read" }) });
    const answer = (await host.handle(call("get_access", {}), { signal: signal() })) as any;
    expect(answer.result.isError).toBe(true);
    expect(answer.result.content[0].text).toContain("cannot read");
  });

  test("words an inner refusal for a connection, not an API key", async () => {
    const { transport } = recordingTransport(() => ({ status: 403, body: { code: "insufficient_scopes" }, requestId: "req_abc" }));
    const answer = (await dispatcher({ transport }).handle(call("list_apps", {}), { signal: signal() })) as any;
    expect(answer.result.isError).toBe(true);
    expect(answer.result.content[0].text).toBe("This connection lacks the scope this tool needs. (request req_abc)");
  });

  test("lists no tool title or description that names a key when the host serves the full catalog", async () => {
    const host = dispatcher({
      transport: recordingTransport(() => ({ status: 200, body: {} })).transport,
      catalog: [...TOOLS, ...WRITE_TOOLS],
    });
    const list = (await host.handle({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }, { signal: signal() })) as any;
    const hits = (list.result.tools as Array<{ name: string; title?: string; description?: string; annotations?: { title?: string }; inputSchema?: { properties?: Record<string, { description?: string }> } }>).flatMap(
      (tool) => {
        const fields: Array<[string, string | undefined]> = [
          ["title", tool.title],
          ["description", tool.description],
          ["annotations.title", tool.annotations?.title],
          ...Object.entries(tool.inputSchema?.properties ?? {}).map(([name, schema]) => [`prop.${name}`, schema.description] as [string, string | undefined]),
        ];
        return fields.filter(([, text]) => typeof text === "string" && /\bkeys?\b/i.test(text)).map(([field, text]) => ({ name: tool.name, field, text }));
      }
    );
    expect(hits).toEqual([]);
    const getAccess = (list.result.tools as Array<{ name: string; description: string }>).find((tool) => tool.name === "get_access");
    expect(getAccess?.description).toMatch(/scopes/);
    expect(getAccess?.description).toMatch(/expires/);
    expect(getAccess?.description).toMatch(/No other tool needs it first/);
    expect(getAccess?.description).toMatch(/checks the credential itself/);
  });

  test("still caps a tool call at three API calls", async () => {
    const { recorded, transport } = recordingTransport(() => ({ status: 200, body: {} }));
    const greedy: ToolDefinition = {
      ...STUB_WRITE_TOOL,
      name: "greedy",
      requiredScope: "read",
      async run({ get }) {
        for (let i = 0; i < CLIENT_LIMITS.callsPerToolInvocation + 1; i += 1) await get("/apps");
        return {};
      },
    };
    const answer = (await dispatcher({ transport, catalog: [greedy] }).handle(call("greedy", { app: "Shop" }), {
      signal: signal(),
    })) as any;
    expect(answer.result.isError).toBe(true);
    expect(recorded).toHaveLength(CLIENT_LIMITS.callsPerToolInvocation);
  });

  test("answers a notification with nothing and a response object as an invalid request", async () => {
    const host = dispatcher({ transport: recordingTransport(() => ({ status: 200, body: {} })).transport });
    expect(await host.handle({ jsonrpc: "2.0", method: "notifications/initialized" }, { signal: signal() })).toBeNull();
    expect(await host.handle({ jsonrpc: "2.0", id: 1, result: {} }, { signal: signal() })).toMatchObject({ error: { code: -32600 } });
  });

  test("refuses a modern request at another revision with the supported one", async () => {
    const host = dispatcher({ transport: recordingTransport(() => ({ status: 200, body: {} })).transport });
    const answer = (await host.handle(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "2099-01-01" } },
      },
      { signal: signal() }
    )) as any;
    expect(answer.error.code).toBe(-32022);
    expect(answer.error.data.supported).toEqual([PROTOCOL_VERSION]);
  });

  test("serves a 2025-11-25 client statelessly: initialize, then requests that carry the revision header", async () => {
    const { transport } = recordingTransport(() => ({ status: 200, body: { apps: [] } }));
    const host = dispatcher({ transport });
    const init = (await host.handle(
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } },
      },
      { signal: signal() }
    )) as any;
    expect(init.result.protocolVersion).toBe(LEGACY_PROTOCOL_VERSION);
    expect(init.result).not.toHaveProperty("resultType");
    const list = (await host.handle(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { signal: signal(), protocolVersionHeader: LEGACY_PROTOCOL_VERSION }
    )) as any;
    expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
    expect(list.result).not.toHaveProperty("cacheScope");
    const called = (await host.handle(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_apps", arguments: {} } },
      { signal: signal(), protocolVersionHeader: LEGACY_PROTOCOL_VERSION }
    )) as any;
    expect(called.result.isError).toBe(false);
    const unmarked = (await host.handle({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { signal: signal() })) as any;
    expect(unmarked.error.code).toBe(-32022);
    expect(unmarked.error.data.supported).toEqual([PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION]);
    const otherRevision = (await host.handle(
      { jsonrpc: "2.0", id: 4, method: "tools/list" },
      { signal: signal(), protocolVersionHeader: "2025-06-18" }
    )) as any;
    expect(otherRevision.error).toMatchObject({ code: -32022, data: { requested: "2025-06-18" } });
  });

  test("keeps no state between requests: two hosts and two calls with the same id stay apart", async () => {
    const first = recordingTransport(() => ({ status: 200, body: { apps: [{ name: "First", deployments: [] }] } }));
    const second = recordingTransport(() => ({ status: 200, body: { apps: [{ name: "Second", deployments: [] }] } }));
    const [a, b] = await Promise.all([
      dispatcher({ transport: first.transport }).handle(call("list_apps", {}, 7), { signal: signal() }),
      dispatcher({ transport: second.transport }).handle(call("list_apps", {}, 7), { signal: signal() }),
    ]);
    expect((a as any).result.structuredContent.apps[0].name).toBe("First");
    expect((b as any).result.structuredContent.apps[0].name).toBe("Second");
  });

  test("drops the answer of a call whose request was aborted", async () => {
    const controller = new AbortController();
    const transport = async (): Promise<ApiResponse> => {
      controller.abort();
      return { status: 200, body: { apps: [] } };
    };
    expect(await dispatcher({ transport }).handle(call("list_apps", {}), { signal: controller.signal })).toBeNull();
  });
});
