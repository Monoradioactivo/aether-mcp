import type { ApiRequest, ApiResponse } from "../src/api-client";
import { CLIENT_LIMITS } from "../src/api-client";
import { createHostDispatcher } from "../src/host";
import { TOOLS } from "../src/tools";
import { approvalUrlForElicitation, WRITE_TOOLS } from "../src/write-tools";
import { harness, jsonResponse, META, pkg, Route } from "./helpers";

const APPROVAL_ID = "0b0c5ad6-6a8e-4c0d-8f43-0f7d3b0a9d11";
const OTHER_ID = "1c1d6be7-7b9f-4d1e-9054-1a8e4c1bae22";
const URL_ELICITATION_META = {
  ...META,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } },
  "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2.1.334" },
};
const SECRETS = [
  "https://blobs.example/secret",
  "abc-package-hash",
  "/approvals/",
  "dk_live_secret",
  "key-row-id",
  "account-creator",
  "account-approver",
  "app-row-id",
  "deployment-row-id",
  "SERVER TEXT",
];

interface Approval {
  id: string;
  status: string;
  operation?: string;
  target?: string | null;
}

function approvalBody(approval: Approval, extra: Record<string, unknown> = {}) {
  const operation = approval.operation ?? "rollback";
  return {
    approval: {
      id: approval.id,
      api_key_id: "key-row-id",
      app_id: "app-row-id",
      deployment_id: "deployment-row-id",
      operation,
      target_label: approval.target === undefined ? "v2" : approval.target,
      expected_current_label: operation === "rollback" ? "v3" : null,
      status: approval.status,
      created_by_account_id: "account-creator",
      approver_account_id: approval.status === "approved" ? "account-approver" : null,
      created_at: "2026-12-02T20:00:00.000Z",
      expires_at: "2026-12-02T20:15:00.000Z",
      decided_at: null,
      spent_at: approval.status === "spent" ? "2026-12-02T20:05:00.000Z" : null,
    },
    approvalUrl: `http://127.0.0.1:5173/approvals/${approval.id}`,
    matchCode: "7K2M-9QXD",
    ...extra,
  };
}

function keyRoute(scopes: string[] = ["deploy", "read"], approvalRequired: boolean | "absent" = true): Route {
  return () =>
    jsonResponse(200, {
      api_key: {
        id: "key-row-id",
        name: "agent",
        key_prefix: "aether_sk_live_abc",
        scopes,
        expires_at: null,
        ...(approvalRequired === "absent" ? {} : { approval_required: approvalRequired }),
      },
    });
}

function wouldBe(label: string) {
  return { dryRun: true, binding: false, wouldBePackage: { ...pkg(label), blobUrl: "https://blobs.example/secret", packageHash: "abc-package-hash" } };
}

interface Server {
  approval: Approval;
  createStatus: number;
  writeAnswer: () => Response;
  statusAfterWrite?: string;
  liveLabel: string | null;
}

function writeServer(overrides: Partial<Server> = {}) {
  const state: Server = {
    approval: { id: APPROVAL_ID, status: "pending" },
    createStatus: 201,
    writeAnswer: () => jsonResponse(201, { package: { ...pkg("v4"), releaseMethod: "Rollback" } }),
    liveLabel: "v3",
    ...overrides,
  };
  const bodies: Record<string, unknown>[] = [];
  const record = (init: RequestInit) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    bodies.push(body);
    return body;
  };
  const deployment = (name: string): Route => () =>
    jsonResponse(200, {
      deployment: { name, key: "dk_live_secret", package: state.liveLabel ? { ...pkg(state.liveLabel), blobUrl: "https://blobs.example/secret" } : null },
    });
  const statusRoute: Route = () => jsonResponse(200, approvalBody(state.approval));
  const routes: Record<string, Route> = {
    "/v1/api-keys/current": keyRoute(),
    "/v1/apps/Shop/deployments/Production": deployment("Production"),
    "/v1/apps/Shop/deployments/Production/rollbacks/dry-run": (_url, init) => {
      record(init);
      return jsonResponse(200, wouldBe("v4"));
    },
    "/v1/apps/Shop/deployments/Staging/promotions/dry-run": (_url, init) => {
      record(init);
      return jsonResponse(200, wouldBe("v4"));
    },
    "/v1/apps/Shop/deployments/Production/release/dry-run": (_url, init) => {
      record(init);
      return jsonResponse(200, wouldBe("v3"));
    },
    "/v1/apps/Shop/deployments/Production/approvals": (_url, init) => {
      record(init);
      return jsonResponse(state.createStatus, approvalBody(state.approval));
    },
    [`/v1/apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`]: statusRoute,
    "/v1/apps/Shop/deployments/Production/rollbacks": (_url, init) => {
      record(init);
      const answer = state.writeAnswer();
      if (state.statusAfterWrite) state.approval = { ...state.approval, status: state.statusAfterWrite };
      return answer;
    },
    "/v1/apps/Shop/deployments/Staging/promotions": (_url, init) => {
      record(init);
      return state.writeAnswer();
    },
    "/v1/apps/Shop/deployments/Production/release": (_url, init) => {
      record(init);
      return state.writeAnswer();
    },
  };
  return { state, bodies, routes };
}

function setup(overrides: Partial<Server> = {}, routeOverrides: Record<string, Route> = {}) {
  const server = writeServer(overrides);
  let clock = Date.parse("2026-12-02T20:01:00.000Z");
  const h = harness({ routes: { ...server.routes, ...routeOverrides }, now: () => (clock += 10) });
  const trail = () => h.calls.map((call) => `${call.init.method} ${call.url.pathname}`);
  return { ...server, h, trail };
}

const ROLLBACK = { app: "Shop", deployment: "Production", targetRelease: "v2", expectedCurrentRelease: "v3" };

async function callWith(h: ReturnType<typeof harness>, name: string, args: unknown, params: Record<string, unknown> = {}, meta: Record<string, unknown> = META) {
  return (await h.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { _meta: meta, name, arguments: args, ...params } }))[0];
}

function expectNoSecrets(response: unknown) {
  const text = JSON.stringify(response);
  for (const secret of SECRETS) {
    expect([secret, text.includes(secret)]).toEqual([secret, false]);
  }
}

describe("write tools refuse a key that cannot be gated", () => {
  const cases: Array<[string, Route]> = [
    ["a read key", keyRoute(["read"], false)],
    ["a deploy key without approval", keyRoute(["deploy", "read"], false)],
    ["a deploy key whose approval flag the server does not state", keyRoute(["deploy"], "absent")],
    ["an unknown scope", keyRoute(["metrics"], true)],
    ["a server without the key route", () => jsonResponse(404, { code: "not_found" })],
  ];
  test.each(cases)("%s gets a fixed refusal and nothing else is called", async (_label, key) => {
    const { h, trail } = setup({}, { "/v1/api-keys/current": key });
    for (const tool of WRITE_TOOLS) {
      const args =
        tool.name === "promote_release"
          ? { app: "Shop", deployment: "Staging", destination: "Production", expectedCurrentRelease: "v3" }
          : tool.name === "update_release"
            ? { ...ROLLBACK, targetRelease: "v3", isDisabled: true }
            : ROLLBACK;
      for (const extra of [{}, { approvalId: APPROVAL_ID }]) {
        const response = await h.call(tool.name, { ...args, ...extra });
        expect(response.result.isError).toBe(true);
        expect(response.result.content[0].text).toMatch(/^(This tool changes releases|This Aether server does not describe API keys)/);
      }
    }
    expect(new Set(trail())).toEqual(new Set(["GET /v1/api-keys/current"]));
  });
});

describe("rollback_release", () => {
  test("the first call reads the key, runs the dry run, asks for the approval and answers at once with the code", async () => {
    const { h, trail, bodies } = setup();
    const response = await h.call("rollback_release", ROLLBACK);
    expect(trail()).toEqual([
      "GET /v1/api-keys/current",
      "POST /v1/apps/Shop/deployments/Production/rollbacks/dry-run",
      "POST /v1/apps/Shop/deployments/Production/approvals",
    ]);
    expect(bodies).toEqual([
      { targetRelease: "v2", expectedCurrentLabel: "v3" },
      { operation: "rollback", targetLabel: "v2", expectedCurrentLabel: "v3" },
    ]);
    const answer = response.result.structuredContent;
    expect(response.result.isError).toBe(false);
    expect(response.result.resultType).toBe("complete");
    expect(answer).toMatchObject({
      operation: "rollback",
      outcome: "approval_requested",
      written: false,
      approval: { id: APPROVAL_ID, status: "pending", matchCode: "7K2M-9QXD", expiresAt: "2026-12-02T20:15:00.000Z" },
      preview: { label: "v4" },
      release: null,
      resendWith: { ...ROLLBACK, approvalId: APPROVAL_ID },
    });
    expect(answer.nextStep).toMatch(
      /open Approvals in the Aether dashboard, signed in as the account that created this API key, and pick the request with the code 7K2M-9QXD/
    );
    expectNoSecrets(response);
  });

  test("a client that declares URL elicitation gets the approval page as an input request, and its retry creates and writes nothing", async () => {
    const { h, trail } = setup();
    const first = await callWith(h, "rollback_release", ROLLBACK, {}, URL_ELICITATION_META);
    expect(first.result).toEqual({
      resultType: "input_required",
      inputRequests: {
        approve: {
          method: "elicitation/create",
          params: {
            mode: "url",
            url: `http://127.0.0.1:5173/approvals/${APPROVAL_ID}`,
            message:
              "Match code 7K2M-9QXD. Roll back to v2 on Shop Production waits for your approval. Open the Aether dashboard to approve or reject it.",
          },
        },
      },
      requestState: APPROVAL_ID,
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "aether", title: "Aether", version: "9.9.9" } },
    });
    const retry = await callWith(
      h,
      "rollback_release",
      ROLLBACK,
      { inputResponses: { approve: { action: "cancel" } }, requestState: APPROVAL_ID },
      URL_ELICITATION_META
    );
    expect(retry.result.resultType).toBe("complete");
    expect(retry.result.structuredContent).toMatchObject({ outcome: "approval_requested", approval: { id: APPROVAL_ID, status: "pending" } });
    expect(retry.result.structuredContent.nextStep).toMatch(/^Tell the user a person must approve this change/);
    expect(trail().slice(3)).toEqual([
      "GET /v1/api-keys/current",
      `GET /v1/apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`,
      "POST /v1/apps/Shop/deployments/Production/rollbacks/dry-run",
    ]);
    const accepted = await callWith(
      h,
      "rollback_release",
      ROLLBACK,
      { inputResponses: { approve: { action: "accept" } }, requestState: APPROVAL_ID },
      URL_ELICITATION_META
    );
    expect(accepted.result.structuredContent.nextStep).toMatch(/^The person opened the approval page/);
    expectNoSecrets(retry);
  });

  test("an approval without a match code gets the elicitation message without one", async () => {
    const { h } = setup(
      {},
      {
        "/v1/apps/Shop/deployments/Production/approvals": () =>
          jsonResponse(201, approvalBody({ id: APPROVAL_ID, status: "pending" }, { matchCode: null })),
      }
    );
    const first = await callWith(h, "rollback_release", ROLLBACK, {}, URL_ELICITATION_META);
    expect(first.result.resultType).toBe("input_required");
    expect(first.result.inputRequests.approve.params.message).toBe(
      "Roll back to v2 on Shop Production waits for your approval. Open the Aether dashboard to approve or reject it."
    );
  });

  test("the retry after an elicitation runs the dry run again so the answer carries the preview", async () => {
    const { h, trail } = setup();
    await callWith(h, "rollback_release", ROLLBACK, {}, URL_ELICITATION_META);
    const retry = await callWith(h, "rollback_release", ROLLBACK, { inputResponses: { approve: { action: "accept" } }, requestState: APPROVAL_ID }, URL_ELICITATION_META);
    expect(retry.result.structuredContent).toMatchObject({ outcome: "approval_requested", preview: { label: "v4" } });
    expect(trail().slice(3)).toEqual([
      "GET /v1/api-keys/current",
      `GET /v1/apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`,
      "POST /v1/apps/Shop/deployments/Production/rollbacks/dry-run",
    ]);
  });

  test("a request state of null is a first call, not a retry", async () => {
    const { h, trail } = setup();
    const response = await callWith(h, "rollback_release", ROLLBACK, { requestState: null });
    expect(response.result.structuredContent.outcome).toBe("approval_requested");
    expect(trail()).toHaveLength(3);
  });

  test("a rate-limited or busy write keeps the approval and says to retry, not that the arguments differ", async () => {
    for (const writeAnswer of [
      () => jsonResponse(429, { code: "tenant_rate_limit_exceeded" }, { "retry-after": "12" }),
      () => jsonResponse(503, { code: "connection_failed", retryAfterSeconds: 2 }, { "retry-after": "2" }),
    ]) {
      const { h } = setup({ approval: { id: APPROVAL_ID, status: "approved" }, writeAnswer });
      const response = await h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
      expect(response.result.structuredContent).toMatchObject({ outcome: "retry_later", written: false, resendWith: { ...ROLLBACK, approvalId: APPROVAL_ID } });
      expect(response.result.structuredContent.nextStep).toMatch(/^The Aether API (rate limit was reached; retry in 12|was busy with another change and changed nothing; retry in 2) seconds\./);
    }
  });

  test("a busy write whose status re-read fails, or reads expired, is never reported as still approved", async () => {
    let reads = 0;
    const statusPath = `/v1/apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`;
    const flaky = setup({ approval: { id: APPROVAL_ID, status: "approved" }, writeAnswer: () => jsonResponse(503, { code: "connection_failed", retryAfterSeconds: 2 }, { "retry-after": "2" }) }, {
      [statusPath]: () => {
        reads += 1;
        return reads === 1 ? jsonResponse(200, approvalBody({ id: APPROVAL_ID, status: "approved" })) : jsonResponse(500, {});
      },
    });
    const unknown = await flaky.h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect(unknown.result.structuredContent.outcome).toBe("outcome_unknown");
    const expired = setup({
      approval: { id: APPROVAL_ID, status: "approved" },
      writeAnswer: () => jsonResponse(429, { code: "tenant_rate_limit_exceeded" }, { "retry-after": "5" }),
      statusAfterWrite: "expired",
    });
    const closed = await expired.h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect(closed.result.structuredContent).toMatchObject({ outcome: "expired", written: false });
  });

  test("an approval this process asked for with other arguments is never spent, even for the same release", async () => {
    const { h, state, trail } = setup({ approval: { id: APPROVAL_ID, status: "pending", operation: "patch", target: "v3" } });
    const UPDATE = { app: "Shop", deployment: "Production", targetRelease: "v3", expectedCurrentRelease: "v3", isDisabled: true };
    await h.call("update_release", UPDATE);
    state.approval = { ...state.approval, status: "approved" };
    const reused = await h.call("update_release", { ...UPDATE, isDisabled: false, approvalId: APPROVAL_ID });
    expect(reused.result.structuredContent).toMatchObject({ outcome: "approval_mismatch", written: false });
    expect(trail().some((line) => line.startsWith("PATCH"))).toBe(false);
    state.approval = { ...state.approval, status: "spent" };
    const same = await h.call("update_release", { ...UPDATE, approvalId: APPROVAL_ID });
    expect(same.result.structuredContent).toMatchObject({ outcome: "already_written", written: true });
  });

  test("an approval the server returned for two spellings of one change accepts either spelling", async () => {
    const { h, state, trail } = setup({ approval: { id: APPROVAL_ID, status: "pending", operation: "promote", target: "v1" } });
    const PROMOTE = { app: "Shop", deployment: "Staging", destination: "Production", expectedCurrentRelease: "v3" };
    await h.call("promote_release", PROMOTE);
    await h.call("promote_release", { ...PROMOTE, targetRelease: "v1" });
    state.approval = { ...state.approval, status: "approved" };
    const first = await h.call("promote_release", { ...PROMOTE, approvalId: APPROVAL_ID });
    expect(first.result.structuredContent).toMatchObject({ outcome: "written", written: true });
    expect(trail().filter((line) => line.endsWith("/promotions"))).toHaveLength(1);
  });

  test("status fields the server leaves out are not compared; fields it sends are", async () => {
    const statusPath = `/v1/apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`;
    const sparse = setup({ approval: { id: APPROVAL_ID, status: "approved" } }, {
      [statusPath]: () =>
        jsonResponse(200, { approval: { id: APPROVAL_ID, status: "approved", expires_at: "2026-12-02T20:15:00.000Z" }, approvalUrl: null, matchCode: null }),
    });
    const written = await sparse.h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect(written.result.structuredContent.outcome).toBe("written");
  });

  test("the elicitation retry needs only two calls of room and drops the preview when the budget runs out", async () => {
    const { h, trail } = setup();
    await callWith(h, "rollback_release", ROLLBACK, {}, URL_ELICITATION_META);
    for (let i = 0; i < CLIENT_LIMITS.callsPerMinute - 5; i += 1) {
      await h.call("get_access", {});
    }
    const retry = await callWith(h, "rollback_release", ROLLBACK, { inputResponses: { approve: { action: "cancel" } }, requestState: APPROVAL_ID }, URL_ELICITATION_META);
    expect(retry.result.isError).toBe(false);
    expect(retry.result.structuredContent).toMatchObject({ outcome: "approval_requested", preview: null, approval: { id: APPROVAL_ID } });
    expect(trail().slice(-2)).toEqual(["GET /v1/api-keys/current", `GET /v1/apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`]);
  });

  test("a remembered request that a person rejected says the hour, not to ask again", async () => {
    const { h, state } = setup({ approval: { id: APPROVAL_ID, status: "pending" } });
    await h.call("rollback_release", ROLLBACK);
    state.approval = { ...state.approval, status: "rejected" };
    const closed = await h.call("rollback_release", ROLLBACK);
    expect(closed.result.structuredContent.outcome).toBe("previous_request_closed");
    expect(closed.result.structuredContent.nextStep).toMatch(/cannot be requested again for an hour/);
  });

  test("over stdio, preview_rollback points at rollback_release and is otherwise the shared definition", async () => {
    const { h } = setup();
    const [list] = await h.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } });
    const stdio = list.result.tools.find((tool: any) => tool.name === "preview_rollback");
    const shared = TOOLS.find((tool) => tool.name === "preview_rollback")!;
    expect(stdio.description).toMatch(/use rollback_release, which waits for a person's approval on the dashboard\.$/);
    expect(stdio.description.split(". ").slice(0, 2)).toEqual(shared.description.split(". ").slice(0, 2));
    const { description: _a, ...stdioRest } = stdio;
    const { run: _run, description: _b, ...sharedRest } = shared;
    expect(stdioRest).toEqual(sharedRest);
  });

  test("the read tools shared with library hosts never name a write tool", () => {
    for (const tool of TOOLS) {
      for (const writeTool of WRITE_TOOLS) {
        expect([tool.name, tool.description.includes(writeTool.name)]).toEqual([tool.name, false]);
      }
    }
  });

  test("an open request (200) answers complete, never elicits, and says so when it is already approved", async () => {
    const { h } = setup({ createStatus: 200, approval: { id: APPROVAL_ID, status: "approved" } });
    const response = await callWith(h, "rollback_release", ROLLBACK, {}, URL_ELICITATION_META);
    expect(response.result.resultType).toBe("complete");
    expect(response.result.structuredContent).toMatchObject({
      outcome: "already_approved",
      written: false,
      resendWith: { ...ROLLBACK, approvalId: APPROVAL_ID },
    });
  });

  test("a URL that is not the approval page of this request is never elicited", async () => {
    const { h } = setup({}, {
      "/v1/apps/Shop/deployments/Production/approvals": () =>
        jsonResponse(201, approvalBody({ id: APPROVAL_ID, status: "pending" }, { approvalUrl: `https://evil.example/login?next=/approvals/${APPROVAL_ID}` })),
    });
    const response = await callWith(h, "rollback_release", ROLLBACK, {}, URL_ELICITATION_META);
    expect(response.result.resultType).toBe("complete");
    expect(response.result.structuredContent.outcome).toBe("approval_requested");
  });

  test("a retry with a request state this server did not issue is refused, and one for another key's approval reads nothing", async () => {
    const { h, trail } = setup();
    const forged = await callWith(h, "rollback_release", ROLLBACK, { requestState: "../../apps" }, URL_ELICITATION_META);
    expect(forged.result.isError).toBe(true);
    expect(forged.result.content[0].text).toBe("This retry carries a request state this server did not issue. Nothing was changed.");
    const other = await callWith(h, "rollback_release", ROLLBACK, { requestState: OTHER_ID }, URL_ELICITATION_META);
    expect(other.result.isError).toBe(true);
    expect(trail().filter((line) => line.startsWith("POST"))).toEqual([]);
  });

  test("a repeated first call reads the status of the request it already made instead of asking again", async () => {
    const { h, trail } = setup();
    await h.call("rollback_release", ROLLBACK);
    const again = await h.call("rollback_release", ROLLBACK);
    expect(again.result.structuredContent).toMatchObject({ outcome: "approval_requested", approval: { id: APPROVAL_ID } });
    expect(trail().filter((line) => line.endsWith("/approvals"))).toHaveLength(1);
    expect(trail().slice(3)).toEqual(["GET /v1/api-keys/current", `GET /v1/apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`]);
  });

  test("the second call writes only an approved request, names the approval and reports the new release", async () => {
    const { h, trail, bodies } = setup({ approval: { id: APPROVAL_ID, status: "approved" } });
    const response = await h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect(trail()).toEqual([
      "GET /v1/api-keys/current",
      `GET /v1/apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`,
      "POST /v1/apps/Shop/deployments/Production/rollbacks",
    ]);
    expect(bodies).toEqual([{ targetRelease: "v2", expectedCurrentLabel: "v3", approvalId: APPROVAL_ID }]);
    expect(response.result.structuredContent).toMatchObject({
      outcome: "written",
      written: true,
      approval: { id: APPROVAL_ID, status: "spent" },
      release: { label: "v4", releaseMethod: "Rollback" },
    });
    expectNoSecrets(response);
  });

  test.each([
    ["pending", "pending", false],
    ["rejected", "rejected", false],
    ["expired", "expired", false],
    ["spent", "already_made", false],
    ["cancelled_by_key", "unknown_status", false],
  ])("a %s request is reported as %s and nothing is written", async (status, outcome, written) => {
    const { h, trail } = setup({ approval: { id: APPROVAL_ID, status } });
    const response = await h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect(response.result.structuredContent).toMatchObject({ outcome, written, approval: { status } });
    expect(trail().some((line) => line.endsWith("/rollbacks"))).toBe(false);
  });

  test("a refused write reads the status once and names both causes; a used approval reads as written", async () => {
    const refused = setup({
      approval: { id: APPROVAL_ID, status: "approved" },
      writeAnswer: () => jsonResponse(403, { code: "pending_approval_required", error: "SERVER TEXT" }),
    });
    const notWritten = await refused.h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect(notWritten.result.structuredContent).toMatchObject({
      outcome: "not_written",
      written: false,
      refusal: { code: "pending_approval_required" },
      approval: { status: "approved" },
    });
    expect(refused.trail()).toHaveLength(4);
    expectNoSecrets(notWritten);

    const raced = setup({
      approval: { id: APPROVAL_ID, status: "approved" },
      writeAnswer: () => jsonResponse(409, { code: "expected_current_label_mismatch" }),
      statusAfterWrite: "spent",
    });
    const written = await raced.h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect(written.result.structuredContent).toMatchObject({ outcome: "written", written: true, approval: { status: "spent" } });
  });

  test("a write whose answer never arrives is reported as unknown, never as failed", async () => {
    const { h } = setup({
      approval: { id: APPROVAL_ID, status: "approved" },
      writeAnswer: () => {
        throw new TypeError("fetch failed");
      },
    });
    const response = await h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect(response.result.structuredContent).toMatchObject({
      outcome: "outcome_unknown",
      written: false,
      resendWith: { ...ROLLBACK, approvalId: APPROVAL_ID },
    });
    expect(response.result.structuredContent.nextStep).toMatch(/do not ask for a new approval first/);
  });

  test("a dry run the server would refuse asks for no approval; a missing dry run route stops the tool", async () => {
    const refused = setup({}, {
      "/v1/apps/Shop/deployments/Production/rollbacks/dry-run": () =>
        jsonResponse(409, { code: "rollback_version_mismatch", error: "SERVER TEXT" }),
    });
    const response = await refused.h.call("rollback_release", ROLLBACK);
    expect(response.result.structuredContent).toMatchObject({
      outcome: "refused",
      refusal: { code: "rollback_version_mismatch", reason: "The target release was built for a different app version than the current release." },
    });
    expect(refused.trail().some((line) => line.endsWith("/approvals"))).toBe(false);
    expectNoSecrets(response);

    const missing = setup({}, { "/v1/apps/Shop/deployments/Production/rollbacks/dry-run": () => jsonResponse(404, { code: "not_found" }) });
    const stopped = await missing.h.call("rollback_release", ROLLBACK);
    expect(stopped.result.isError).toBe(true);
    expect(stopped.result.content[0].text).toMatch(/^The Aether API answered 404 to the dry run/);
    expect(missing.trail().some((line) => line.endsWith("/approvals"))).toBe(false);
  });

  test("the approval limits answer with fixed wording and the dashboard as the way out", async () => {
    const rejected = setup({}, {
      "/v1/apps/Shop/deployments/Production/approvals": () =>
        jsonResponse(409, { code: "pending_approval_recently_rejected", retryAfterSeconds: 3000, error: "SERVER TEXT" }, { "retry-after": "3000" }),
    });
    const text = (await rejected.h.call("rollback_release", ROLLBACK)).result.content[0].text;
    expect(text).toBe(
      "A person rejected exactly this write less than an hour ago, so it cannot be requested again for 3000 seconds. A person can still make the change in the Aether dashboard now."
    );
    const limited = setup({}, {
      "/v1/apps/Shop/deployments/Production/approvals": () =>
        jsonResponse(429, { code: "too_many_approval_requests" }, { "retry-after": "600" }),
    });
    expect((await limited.h.call("rollback_release", ROLLBACK)).result.content[0].text).toMatch(
      /^This API key asked for approvals too often; it can ask again in 600 seconds\./
    );
  });

  test("labels and approval ids are checked before any call", async () => {
    const { h, trail } = setup();
    for (const args of [
      { ...ROLLBACK, targetRelease: "2" },
      { ...ROLLBACK, expectedCurrentRelease: "v0" },
      { ...ROLLBACK, approvalId: "made-up" },
      { app: "Shop", deployment: "Production", expectedCurrentRelease: "v3" },
      { ...ROLLBACK, confirm: true },
    ]) {
      expect((await h.call("rollback_release", args)).result.isError).toBe(true);
    }
    expect(trail()).toEqual([]);
  });
});

describe("promote_release", () => {
  const PROMOTE = { app: "Shop", deployment: "Staging", destination: "Production", expectedCurrentRelease: "v3", rollout: 100 };

  test("it compares the destination's current release first and asks for nothing when it moved", async () => {
    const { h, trail } = setup({ liveLabel: "v5" });
    const response = await h.call("promote_release", PROMOTE);
    expect(response.result.structuredContent).toMatchObject({
      outcome: "current_release_changed",
      currentRelease: "v5",
      refusal: { code: "current_release_changed" },
    });
    expect(trail()).toEqual(["GET /v1/api-keys/current", "GET /v1/apps/Shop/deployments/Production"]);
    expectNoSecrets(response);
  });

  test("the dry run and the write go to the source, the approval and its status to the destination", async () => {
    const created = setup();
    await created.h.call("promote_release", { ...PROMOTE, targetRelease: "v1" });
    expect(created.trail()).toEqual([
      "GET /v1/api-keys/current",
      "GET /v1/apps/Shop/deployments/Production",
      "POST /v1/apps/Shop/deployments/Staging/promotions/dry-run",
      "POST /v1/apps/Shop/deployments/Production/approvals",
    ]);
    expect(created.bodies).toEqual([
      { destination: "Production", packageInfo: { label: "v1", rollout: 100 } },
      { operation: "promote", sourceDeployment: "Staging", targetLabel: "v1", packageInfo: { rollout: 100 } },
    ]);
    const approved = setup({ approval: { id: APPROVAL_ID, status: "approved", operation: "promote", target: "v1" } });
    await approved.h.call("promote_release", { ...PROMOTE, targetRelease: "v1", approvalId: APPROVAL_ID });
    expect(approved.trail()).toEqual([
      "GET /v1/api-keys/current",
      `GET /v1/apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`,
      "POST /v1/apps/Shop/deployments/Staging/promotions",
    ]);
    expect(approved.bodies).toEqual([{ destination: "Production", packageInfo: { label: "v1", rollout: 100 }, approvalId: APPROVAL_ID }]);
  });

  test("a repeated first call checks the destination again before it answers from the remembered request", async () => {
    const { h, state, trail } = setup();
    await h.call("promote_release", PROMOTE);
    state.liveLabel = "v5";
    const again = await h.call("promote_release", PROMOTE);
    expect(again.result.structuredContent).toMatchObject({ outcome: "current_release_changed", currentRelease: "v5" });
    expect(trail().slice(4)).toEqual(["GET /v1/api-keys/current", "GET /v1/apps/Shop/deployments/Production"]);
    state.liveLabel = "v3";
    const same = await h.call("promote_release", PROMOTE);
    expect(same.result.structuredContent).toMatchObject({ outcome: "approval_requested", currentRelease: "v3" });
    expect(trail().slice(6)).toEqual([
      "GET /v1/api-keys/current",
      "GET /v1/apps/Shop/deployments/Production",
      `GET /v1/apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`,
    ]);
  });

  test("an empty destination is named none", async () => {
    const { h } = setup({ liveLabel: null });
    const response = await h.call("promote_release", { ...PROMOTE, expectedCurrentRelease: "none" });
    expect(response.result.structuredContent.outcome).toBe("approval_requested");
    const wrong = await setup({ liveLabel: null }).h.call("promote_release", PROMOTE);
    expect(wrong.result.structuredContent).toMatchObject({ outcome: "current_release_changed", currentRelease: "none" });
  });

  test("a destination equal to the source is refused before any call", async () => {
    const { h, trail } = setup();
    expect((await h.call("promote_release", { ...PROMOTE, destination: "Staging" })).result.isError).toBe(true);
    expect(trail()).toEqual([]);
  });
});

describe("update_release", () => {
  const UPDATE = { app: "Shop", deployment: "Production", targetRelease: "v3", expectedCurrentRelease: "v3", isDisabled: true };

  test("every request names the release, and only the changed fields travel", async () => {
    const created = setup();
    await created.h.call("update_release", UPDATE);
    expect(created.bodies).toEqual([
      { packageInfo: { label: "v3", isDisabled: true } },
      { operation: "patch", targetLabel: "v3", packageInfo: { isDisabled: true } },
    ]);
    const approved = setup({ approval: { id: APPROVAL_ID, status: "approved", operation: "patch", target: "v3" } });
    await approved.h.call("update_release", { ...UPDATE, approvalId: APPROVAL_ID });
    expect(approved.trail()[2]).toBe("PATCH /v1/apps/Shop/deployments/Production/release");
    expect(approved.bodies).toEqual([{ packageInfo: { label: "v3", isDisabled: true }, approvalId: APPROVAL_ID }]);
    expect(JSON.stringify(approved.bodies)).not.toContain("appVersion");
  });

  test("a description is free text: colons, links and line breaks pass and travel as written", async () => {
    for (const description of ["Fix: crash on login", "See https://example.com/notes", "Hotfix 10:30\nsecond line", "."]) {
      const created = setup();
      const response = await created.h.call("update_release", { ...UPDATE, isDisabled: undefined, description });
      expect(response.result.isError).toBe(false);
      expect(created.bodies[1]).toEqual({ operation: "patch", targetLabel: "v3", packageInfo: { description } });
    }
    const named = setup();
    const refused = await named.h.call("update_release", { ...UPDATE, app: "owner@example.com:Shop" });
    expect(refused.result.content[0].text).toMatch(/app must not contain a colon/);
  });

  test("an approval given for another release or another operation is never spent", async () => {
    for (const approval of [
      { id: APPROVAL_ID, status: "approved", operation: "patch", target: "v2" },
      { id: APPROVAL_ID, status: "spent", operation: "patch", target: "v2" },
      { id: APPROVAL_ID, status: "approved", operation: "rollback", target: "v3" },
    ]) {
      const { h, trail } = setup({ approval });
      const response = await h.call("update_release", { ...UPDATE, approvalId: APPROVAL_ID });
      expect(response.result.structuredContent).toMatchObject({ outcome: "approval_mismatch", written: false });
      expect(trail().some((line) => line.startsWith("PATCH"))).toBe(false);
    }
  });

  test("after the change is written the next identical first call asks again instead of reporting it written", async () => {
    const { h, state, trail } = setup({ approval: { id: APPROVAL_ID, status: "pending", operation: "patch", target: "v3" } });
    await h.call("update_release", UPDATE);
    state.approval = { ...state.approval, status: "approved" };
    expect((await h.call("update_release", { ...UPDATE, approvalId: APPROVAL_ID })).result.structuredContent.outcome).toBe("written");
    state.approval = { ...state.approval, status: "spent" };
    const again = await h.call("update_release", UPDATE);
    expect(again.result.structuredContent.outcome).toBe("approval_requested");
    expect(trail().filter((line) => line.endsWith("/approvals"))).toHaveLength(2);
  });

  test("a remembered request that was rejected or used is reported as closed, not as written", async () => {
    const { h, state } = setup({ approval: { id: APPROVAL_ID, status: "pending", operation: "patch", target: "v3" } });
    await h.call("update_release", UPDATE);
    state.approval = { ...state.approval, status: "spent" };
    const closed = await h.call("update_release", UPDATE);
    expect(closed.result.structuredContent).toMatchObject({ outcome: "previous_request_closed", written: false, approval: { status: "spent" } });
  });

  test("it needs at least one change and refuses one the server would refuse", async () => {
    const { h, trail } = setup();
    const { isDisabled: _isDisabled, ...nothing } = UPDATE;
    expect((await h.call("update_release", nothing)).result.content[0].text).toBe(
      "Invalid arguments: give at least one of isDisabled, rollout, isMandatory or description."
    );
    expect(trail()).toEqual([]);
    const completed = setup({}, {
      "/v1/apps/Shop/deployments/Production/release/dry-run": () => jsonResponse(409, { code: "resource_already_exists" }),
    });
    expect((await completed.h.call("update_release", { ...UPDATE, isDisabled: undefined, rollout: 50 })).result.structuredContent).toMatchObject({
      outcome: "refused",
      refusal: { code: "resource_already_exists" },
    });
  });
});

describe("the stdio transport around the write tools", () => {
  test("a write tool may make four calls; the read tools keep three", async () => {
    const { h, trail } = setup({ approval: { id: APPROVAL_ID, status: "approved" }, writeAnswer: () => jsonResponse(403, { code: "pending_approval_required" }) });
    await h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect(trail()).toHaveLength(4);
    expect(TOOLS.every((tool) => tool.apiCallBudget === undefined)).toBe(true);
    expect(CLIENT_LIMITS.callsPerToolInvocation).toBe(3);
  });

  test("a write tool that cannot finish inside the per-minute budget sends nothing", async () => {
    const { h, trail } = setup();
    for (let i = 0; i < CLIENT_LIMITS.callsPerMinute - 2; i += 1) {
      await h.call("get_access", {});
    }
    const sent = trail().length;
    const response = await h.call("rollback_release", ROLLBACK);
    expect(response.result.isError).toBe(true);
    expect(response.result.content[0].text).toMatch(/^This tool needs up to 4 Aether API calls and this MCP server has 2 left/);
    expect(trail()).toHaveLength(sent);
  });

  test("write calls name the MCP client in Aether-Client-Name, cleaned to ASCII; read calls send no such header", async () => {
    const { h } = setup();
    const meta: Record<string, unknown> = { ...META, "io.modelcontextprotocol/clientInfo": { name: "claude-code‮ evilé" } };
    await callWith(h, "rollback_release", ROLLBACK, {}, meta);
    await h.call("list_apps", {});
    const header = (index: number) => new Headers(h.calls[index].init.headers as HeadersInit).get("aether-client-name");
    expect(header(0)).toBe("aether-mcp (claude-code evil)");
    expect(header(2)).toBe("aether-mcp (claude-code evil)");
    expect(header(h.calls.length - 1)).toBeNull();
  });

  test("a 2025-11-25 session never gets an input request and names its client from initialize", async () => {
    const { h } = setup();
    await h.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: { elicitation: { url: {} } }, clientInfo: { name: "Cursor" } },
    });
    const [response] = await h.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "rollback_release", arguments: ROLLBACK } });
    expect(response.result.resultType).toBeUndefined();
    expect(response.result.structuredContent.outcome).toBe("approval_requested");
    expect(new Headers(h.calls[2].init.headers as HeadersInit).get("aether-client-name")).toBe("aether-mcp (Cursor)");
  });

  test("get_access on stdio says the write tools are offered", async () => {
    const { h } = setup();
    const response = await h.call("get_access", {});
    expect(response.result.structuredContent.writeTools).toMatchObject({ offered: true, meetsRequirements: true });
  });
});

describe("the library host", () => {
  function hostTransport(answer: (request: ApiRequest) => ApiResponse) {
    const requests: ApiRequest[] = [];
    return {
      requests,
      transport: async (request: ApiRequest): Promise<ApiResponse> => {
        requests.push(request);
        return answer(request);
      },
    };
  }

  test("a host that serves the write tools stops telling clients nothing changes a release", async () => {
    const { transport } = hostTransport(() => ({ status: 200, body: {} }));
    const discover = { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: META } };
    const readOnly = createHostDispatcher({ transport, readAccess: async () => null });
    const writing = createHostDispatcher({ transport, readAccess: async () => null, catalog: [...TOOLS, ...WRITE_TOOLS] });
    const plain = (await readOnly.handle(discover, { signal: new AbortController().signal }))!.result as any;
    const opted = (await writing.handle(discover, { signal: new AbortController().signal }))!.result as any;
    expect(plain.instructions).toMatch(/Nothing here changes a release/);
    expect(opted.instructions).not.toMatch(/Nothing here changes a release|Read-only/);
    expect(opted.instructions).toMatch(/only after a person approves the exact change/);
  });

  test("serves no write tool by default, and get_access says none is offered", async () => {
    const { transport } = hostTransport(() => ({ status: 200, body: {} }));
    const host = createHostDispatcher({ transport, readAccess: async () => ({ scopes: ["deploy"], expires_at: null, approval_required: true }) });
    const list = await host.handle({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }, { signal: new AbortController().signal });
    expect((list!.result as any).tools.map((tool: any) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
    const access = await host.handle(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { _meta: META, name: "get_access", arguments: {} } },
      { signal: new AbortController().signal }
    );
    expect((access!.result as any).structuredContent.writeTools.offered).toBe(false);
  });

  test("a host that opts in keeps three calls per tool call: the key comes from the principal, not the API", async () => {
    const { requests, transport } = hostTransport((request) => {
      if (request.path.endsWith("/deployments/Production")) return { status: 200, body: { deployment: { package: pkg("v3") } } };
      if (request.path.endsWith("/dry-run")) return { status: 200, body: wouldBe("v4") };
      return { status: 201, body: approvalBody({ id: APPROVAL_ID, status: "pending" }) };
    });
    const host = createHostDispatcher({
      transport,
      catalog: [...TOOLS, ...WRITE_TOOLS],
      readAccess: async () => ({ scopes: ["deploy"], expires_at: null, approval_required: true }),
    });
    expect(host.requiredScope({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_release" } })).toBe("deploy");
    const response = await host.handle(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { _meta: META, name: "update_release", arguments: { ...ROLLBACK, targetRelease: "v3", isMandatory: true } },
      },
      { signal: new AbortController().signal }
    );
    expect((response!.result as any).structuredContent.outcome).toBe("approval_requested");
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "GET /apps/Shop/deployments/Production",
      "POST /apps/Shop/deployments/Production/release/dry-run",
      "POST /apps/Shop/deployments/Production/approvals",
    ]);
    expect(requests.every((request) => request.clientName === undefined)).toBe(true);
  });
});

describe("a spent approval this process has no record of", () => {
  const DEPLOYMENT_PATH = "/v1/apps/Shop/deployments/Production";
  const SOURCE_PATH = "/v1/apps/Shop/deployments/Staging";
  const STATUS_PATH = `/v1/apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`;
  const UPDATE = { app: "Shop", deployment: "Production", targetRelease: "v3", expectedCurrentRelease: "v3", isMandatory: true, rollout: 50 };
  const PROMOTE = { app: "Shop", deployment: "Staging", destination: "Production", expectedCurrentRelease: "v3", rollout: 50 };
  const live = (release: Record<string, unknown> | null): Route => () =>
    jsonResponse(200, { deployment: { name: "Production", key: "dk_live_secret", package: release } });
  const promoted = (extra: Record<string, unknown> = {}) =>
    pkg("v7", { releaseMethod: "Promote", originalDeployment: "Staging", originalLabel: "v2", rollout: 50, ...extra });

  function oauthHost(answer: (request: ApiRequest) => ApiResponse, readAccess: () => Promise<unknown> = async () => ({ scopes: ["deploy"], expires_at: null, approval_required: true })) {
    const requests: string[] = [];
    const host = createHostDispatcher({
      transport: async (request) => {
        requests.push(`${request.method} ${request.path}`);
        return answer(request);
      },
      catalog: [...TOOLS, ...WRITE_TOOLS],
      readAccess,
    });
    const call = async (name: string, args: Record<string, unknown>) =>
      (await host.handle(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { _meta: META, name, arguments: args } },
        { signal: new AbortController().signal }
      ))!.result as any;
    return { requests, call };
  }

  test("a rollback whose status names these labels answers already_made from the status alone and writes nothing", async () => {
    const { h, trail } = setup({ approval: { id: APPROVAL_ID, status: "spent" } });
    const response = await h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect(response.result.structuredContent).toMatchObject({ outcome: "already_made", written: false, approval: { id: APPROVAL_ID, status: "spent" } });
    expect(response.result.structuredContent.nextStep).toBe(
      "This approval was already used at 2026-12-02T20:05:00.000Z for exactly this change, so the change was made. This call changed nothing. Do not call again with this approvalId; read the deployment to see its state now."
    );
    expect(trail()).toEqual(["GET /v1/api-keys/current", `GET ${STATUS_PATH}`]);
  });

  test("a rollback status that leaves the labels out cannot confirm the change and stays approval_used", async () => {
    const { h } = setup({}, {
      [STATUS_PATH]: () =>
        jsonResponse(200, {
          approval: { id: APPROVAL_ID, status: "spent", spent_at: "2026-12-02T20:05:00.000Z" },
          approvalUrl: null,
          matchCode: null,
        }),
    });
    const response = await h.call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect(response.result.structuredContent).toMatchObject({ outcome: "approval_used", written: false });
  });

  test("a patch is confirmed only when its target is live and holds every requested field", async () => {
    const approval = { id: APPROVAL_ID, status: "spent", operation: "patch", target: "v3" };
    const cases: Array<[string, Record<string, unknown> | null, string]> = [
      ["live and changed", pkg("v3", { isMandatory: true, rollout: 50 }), "already_made"],
      ["rollout never set reads 100", pkg("v3", { isMandatory: true, rollout: null }), "approval_used"],
      ["one field differs", pkg("v3", { isMandatory: false, rollout: 50 }), "approval_used"],
      ["another release is live", pkg("v4", { isMandatory: true, rollout: 50 }), "approval_used"],
      ["no live release", null, "approval_used"],
    ];
    for (const [name, release, outcome] of cases) {
      const { h, trail } = setup({ approval }, { [DEPLOYMENT_PATH]: live(release) });
      const response = await h.call("update_release", { ...UPDATE, approvalId: APPROVAL_ID });
      expect([name, response.result.structuredContent.outcome, response.result.structuredContent.written]).toEqual([name, outcome, false]);
      expect(trail()).toEqual(["GET /v1/api-keys/current", `GET ${STATUS_PATH}`, `GET ${DEPLOYMENT_PATH}`]);
    }
  });

  test("a patch is not confirmed when the arguments expect another live release or the rollout is not a number", async () => {
    const approval = { id: APPROVAL_ID, status: "spent", operation: "patch", target: "v3" };
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["expected release is not the live one", pkg("v3", { isMandatory: true, rollout: 50 }), { expectedCurrentRelease: "v2" }],
      ["rollout read as text", pkg("v3", { isMandatory: true, rollout: "100" }), { rollout: 100 }],
    ];
    for (const [name, release, extra] of cases) {
      const { h } = setup({ approval }, { [DEPLOYMENT_PATH]: live(release) });
      const response = await h.call("update_release", { ...UPDATE, ...extra, approvalId: APPROVAL_ID });
      expect([name, response.result.structuredContent.outcome]).toEqual([name, "approval_used"]);
    }
  });

  test("a patch of the description is confirmed against the text as written", async () => {
    const approval = { id: APPROVAL_ID, status: "spent", operation: "patch", target: "v3" };
    const description = "Fixes: checkout\nSee https://example.com/notes";
    const { h } = setup({ approval }, { [DEPLOYMENT_PATH]: live(pkg("v3", { description })) });
    const response = await h.call("update_release", { ...UPDATE, isMandatory: undefined, rollout: undefined, description, approvalId: APPROVAL_ID });
    expect(response.result.structuredContent).toMatchObject({ outcome: "already_made", written: false });
    expect(response.result.structuredContent.nextStep).toMatch(
      /^This approval was already used at 2026-12-02T20:05:00\.000Z for this release, and the deployment already has everything these arguments ask for\. This call changed nothing\./
    );
  });

  test("a promote is confirmed only when the destination's live release is the promote these arguments would make", async () => {
    const source = (extra: Record<string, unknown> = {}) => pkg("v2", extra);
    const cases: Array<[string, string | null, Record<string, unknown> | null, Record<string, unknown>, Record<string, unknown>, string]> = [
      ["promoted as asked", "v2", promoted(), source(), {}, "already_made"],
      ["another source", "v2", promoted({ originalDeployment: "Beta" }), source(), {}, "approval_used"],
      ["another label", "v2", promoted({ originalLabel: "v1" }), source(), {}, "approval_used"],
      ["not a promote", "v2", promoted({ releaseMethod: "Rollback" }), source(), {}, "approval_used"],
      ["another rollout", "v2", promoted({ rollout: 100 }), source(), {}, "approval_used"],
      ["status without a label", null, promoted(), source(), {}, "approval_used"],
      ["arguments omit rollout, live at 50", "v2", promoted(), source(), { rollout: undefined }, "approval_used"],
      ["arguments omit rollout, live at full", "v2", promoted({ rollout: null }), source(), { rollout: undefined }, "already_made"],
      ["source has moved on since", "v2", promoted(), pkg("v4"), {}, "approval_used"],
      ["inherited flag differs from the source", "v2", promoted(), source({ isMandatory: true }), {}, "approval_used"],
      ["source at that label holds other content", "v2", promoted(), source({ packageHash: "recreated" }), {}, "approval_used"],
      ["expected release is the promoted one", "v2", promoted(), source(), { expectedCurrentRelease: "v7" }, "approval_used"],
      ["every override named with the target needs no source", "v2", promoted(), pkg("v4"), { targetRelease: "v2", isMandatory: false, isDisabled: false }, "already_made"],
    ];
    for (const [name, target, release, sourceRelease, extra, outcome] of cases) {
      const { h } = setup(
        { approval: { id: APPROVAL_ID, status: "spent", operation: "promote", target } },
        { [DEPLOYMENT_PATH]: live(release), [SOURCE_PATH]: live(sourceRelease) }
      );
      const response = await h.call("promote_release", { ...PROMOTE, ...extra, approvalId: APPROVAL_ID });
      expect([name, response.result.structuredContent.outcome, response.result.structuredContent.written]).toEqual([name, outcome, false]);
    }
  });

  test("on the host, a promote confirmation reads the status, the destination and the source: three calls", async () => {
    const { requests, call } = oauthHost((request) => {
      if (request.path.endsWith("/status")) return { status: 200, body: approvalBody({ id: APPROVAL_ID, status: "spent", operation: "promote", target: "v2" }) };
      if (request.path === "/apps/Shop/deployments/Production") return { status: 200, body: { deployment: { package: promoted() } } };
      if (request.path === "/apps/Shop/deployments/Staging") return { status: 200, body: { deployment: { package: pkg("v2") } } };
      return { status: 500, body: {} };
    });
    const result = await call("promote_release", { ...PROMOTE, approvalId: APPROVAL_ID });
    expect(result.structuredContent).toMatchObject({ outcome: "already_made", written: false });
    expect(requests).toEqual([
      `GET /apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`,
      "GET /apps/Shop/deployments/Production",
      "GET /apps/Shop/deployments/Staging",
    ]);
  });

  test("a live release that leaves a flag out never confirms a flag the arguments name", async () => {
    const approval = { id: APPROVAL_ID, status: "spent", operation: "patch", target: "v3" };
    const { isDisabled: _isDisabled, ...withoutFlag } = pkg("v3");
    const { h } = setup({ approval }, { [DEPLOYMENT_PATH]: live(withoutFlag) });
    const response = await h.call("update_release", { app: "Shop", deployment: "Production", targetRelease: "v3", expectedCurrentRelease: "v3", isDisabled: false, approvalId: APPROVAL_ID });
    expect(response.result.structuredContent).toMatchObject({ outcome: "approval_used", written: false });
  });

  test("a deployment read that fails leaves the honest approval_used answer instead of an error", async () => {
    const { h } = setup(
      { approval: { id: APPROVAL_ID, status: "spent", operation: "patch", target: "v3" } },
      { [DEPLOYMENT_PATH]: () => jsonResponse(500, { code: "internal_error", error: "SERVER TEXT" }) }
    );
    const response = await h.call("update_release", { ...UPDATE, approvalId: APPROVAL_ID });
    expect(response.result.isError).toBe(false);
    expect(response.result.structuredContent).toMatchObject({ outcome: "approval_used", written: false });
    expectNoSecrets(response);
  });

  test("the elicitation retry of a spent rollback confirms it within its two calls of room", async () => {
    const { h, trail } = setup({ approval: { id: APPROVAL_ID, status: "spent" } });
    const retry = await callWith(h, "rollback_release", ROLLBACK, { inputResponses: { approve: { action: "accept" } }, requestState: APPROVAL_ID }, URL_ELICITATION_META);
    expect(retry.result.structuredContent).toMatchObject({ outcome: "already_made", written: false });
    expect(trail()).toEqual(["GET /v1/api-keys/current", `GET ${STATUS_PATH}`]);
  });

  test("on the host, a repeated second call after the write answers already_made with no write and inside three calls", async () => {
    const { requests, call } = oauthHost((request) => {
      if (request.path.endsWith("/status")) return { status: 200, body: approvalBody({ id: APPROVAL_ID, status: "spent", operation: "patch", target: "v3" }) };
      if (request.path === "/apps/Shop/deployments/Production") return { status: 200, body: { deployment: { package: pkg("v3", { isMandatory: true, rollout: 50 }) } } };
      return { status: 500, body: {} };
    });
    const result = await call("update_release", { ...UPDATE, approvalId: APPROVAL_ID });
    expect(result.structuredContent).toMatchObject({ outcome: "already_made", written: false });
    expect(requests).toEqual([`GET /apps/Shop/deployments/Production/approvals/${APPROVAL_ID}/status`, "GET /apps/Shop/deployments/Production"]);
  });

  test("on the host, every approval answer names the account that connected the client and never an API key", async () => {
    let status = "pending";
    const { call } = oauthHost((request) => {
      if (request.path === "/apps/Shop/deployments/Production") return { status: 200, body: { deployment: { package: pkg("v3") } } };
      if (request.path.endsWith("/dry-run")) return { status: 200, body: wouldBe("v4") };
      if (request.path.endsWith("/status")) return { status: 200, body: approvalBody({ id: APPROVAL_ID, status }) };
      return { status: 201, body: approvalBody({ id: APPROVAL_ID, status: "pending" }) };
    });
    const first = await call("rollback_release", ROLLBACK);
    const pending = await call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    status = "spent";
    const repeated = await call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
    expect([first.structuredContent.outcome, pending.structuredContent.outcome, repeated.structuredContent.outcome]).toEqual([
      "approval_requested",
      "pending",
      "already_made",
    ]);
    for (const result of [first, pending]) {
      expect(result.structuredContent.nextStep).toContain(
        "open Approvals in the Aether dashboard, signed in as the account that connected this client, and pick the request with the code 7K2M-9QXD"
      );
    }
    for (const result of [first, pending, repeated]) {
      expect(JSON.stringify(result)).not.toMatch(/api key/i);
    }
  });

  test("on the host, a foreign approval and the approval limits name this connection", async () => {
    const cases: Array<[number, string, string]> = [
      [404, "pending_approval_not_found", "The approval request was not found, or this connection did not create it."],
      [429, "too_many_approval_requests", "This connection asked for approvals too often; it can ask again in 600 seconds."],
      [429, "too_many_pending_approvals", "This connection already has five requests waiting for a person."],
      [429, "pending_approvals_paused", "A person rejected three requests from this connection within an hour"],
    ];
    for (const [status, code, text] of cases) {
      const { call } = oauthHost((request) =>
        request.path.endsWith("/status") ? { status, body: { code }, retryAfterSeconds: 600 } : { status: 500, body: {} }
      );
      const result = await call("rollback_release", { ...ROLLBACK, approvalId: APPROVAL_ID });
      expect([code, result.isError, result.content[0].text.includes(text), /api key/i.test(result.content[0].text)]).toEqual([code, true, true, false]);
    }
  });

  test("on the host, a connection the server cannot describe is refused in its own words", async () => {
    const { call, requests } = oauthHost(() => ({ status: 500, body: {} }), async () => null);
    const result = await call("rollback_release", ROLLBACK);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "This Aether server does not describe this connection, so this tool cannot confirm that its changes require approval, and it changes nothing. Make the change in the dashboard."
    );
    expect(requests).toEqual([]);
  });
});

describe("approvalUrlForElicitation", () => {
  const api = "http://127.0.0.1:3999";
  test.each([
    [`http://127.0.0.1:5173/approvals/${APPROVAL_ID}`, api, undefined, true],
    [`https://dashboard.aetherpush.com/approvals/${APPROVAL_ID}`, "https://api.aetherpush.com", "https://dashboard.aetherpush.com", true],
    [`https://dashboard.example.com/approvals/${APPROVAL_ID}`, "https://api.example.com", undefined, true],
    [`https://dashboard.evil.com/approvals/${APPROVAL_ID}`, "https://api.aetherpush.com", "https://dashboard.aetherpush.com", false],
    [`http://127.0.0.1:5173/approvals/${APPROVAL_ID}`, "https://api.example.com", undefined, false],
    [`http://dashboard.example.com/approvals/${APPROVAL_ID}`, api, undefined, false],
    [`https://dashboard.example.com/approvals/${OTHER_ID}`, "https://api.example.com", undefined, false],
    [`https://dashboard.example.com/approvals/${APPROVAL_ID}?next=x`, "https://api.example.com", undefined, false],
    [`https://dashboard.example.com/approvals/${APPROVAL_ID}#x`, "https://api.example.com", undefined, false],
    [`https://user:pass@dashboard.example.com/approvals/${APPROVAL_ID}`, "https://api.example.com", undefined, false],
    [`https://xn--dshboard-6ya.example.com/approvals/${APPROVAL_ID}`, "https://api.example.com", undefined, false],
    [`javascript:alert(1)//approvals/${APPROVAL_ID}`, "https://api.example.com", undefined, false],
    [`https://dashboard.example.com/approvals/${APPROVAL_ID}/${"a".repeat(2100)}`, "https://api.example.com", undefined, false],
    [42, "https://api.example.com", undefined, false],
  ])("%s → %s", (raw, apiOrigin, dashboardOrigin, allowed) => {
    expect(approvalUrlForElicitation(raw, APPROVAL_ID, apiOrigin as string, dashboardOrigin as string | undefined) !== null).toBe(allowed);
  });
});
