import { ApiError, BudgetError, Credential, HttpMethod, JsonObject } from "./api-client";
import { meetsWriteRequirements } from "./key-access";
import { untrustedText } from "./text";
import {
  appProperty,
  ApprovalMemory,
  CallContext,
  deploymentPath,
  deploymentProperty,
  InputProperty,
  InputRequired,
  isObject,
  NO_CALL_CONTEXT,
  nullableString,
  projectRelease,
  RememberedApproval,
  releaseSchema,
  stringArgument,
  ToolApi,
  ToolArguments,
  ToolDefinition,
  ToolInputError,
  UNTRUSTED_NOTICE,
} from "./tools";

export const WRITE_LIMITS = {
  apiCallBudget: 4,
  retryCallBudget: 2,
  issuedApprovalsKept: 500,
  descriptionLength: 1000,
  approvalUrlLength: 2048,
  approvalMemoryMs: 15 * 60_000,
};

const LABEL_PATTERN = "^v[1-9][0-9]{0,8}$";
const CURRENT_OR_NONE_PATTERN = "^(v[1-9][0-9]{0,8}|none)$";
const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const UUID = new RegExp(UUID_PATTERN);
const STATUS_SHAPE = /^[a-z_]{1,20}$/;
const NO_RELEASE = "none";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
const ELICITATION_KEY = "approve";

type Operation = "rollback" | "promote" | "patch";

type SpentChange = "made_here" | "confirmed" | "unconfirmed";

interface WriteRequest {
  method: HttpMethod;
  path: string;
  body: JsonObject;
}

interface WriteSpec {
  name: string;
  title: string;
  description: string;
  operation: Operation;
  properties: Record<string, InputProperty>;
  required: string[];
  freeTextArguments?: ReadonlySet<string>;
  check?(args: ToolArguments): string | null;
  approvalDeployment(args: ToolArguments): string;
  currentReleaseDeployment?(args: ToolArguments): string;
  dryRun(args: ToolArguments): WriteRequest;
  approvalRequest(args: ToolArguments): JsonObject;
  write(args: ToolArguments, approvalId: string): WriteRequest;
  summary(args: ToolArguments): string;
  spentConfirmedBy: "approval" | "deployment";
  changeMade(api: ToolApi, args: ToolArguments, approval: ApprovalView): Promise<boolean>;
}

interface ApprovalView {
  id: string;
  status: string;
  operation: unknown;
  targetLabel: unknown;
  expectedCurrentLabel: unknown;
  matchCode: string | null;
  expiresAt: string | null;
  spentAt: string | null;
  approvalUrl: unknown;
}

const KEY_REFUSAL =
  "This tool changes releases, so it needs an API key with the deploy scope that requires approval, and the configured key is not one. Nothing was changed. Create such a key in the dashboard under API Keys, or make the change in the dashboard.";
const CONNECTION_REFUSAL =
  "This tool changes releases, so it needs a connection with the deploy scope. Nothing was changed. Connect again and grant deploy, or make the change in the dashboard.";
const ACCESS_UNAVAILABLE =
  "This Aether server does not describe API keys, so this tool cannot confirm that the key requires approval, and it changes nothing. Make the change in the dashboard.";
const CONNECTION_ACCESS_UNAVAILABLE =
  "This Aether server does not describe this connection, so this tool cannot confirm that its changes require approval, and it changes nothing. Make the change in the dashboard.";
const DRY_RUN_MISSING =
  "The Aether API answered 404 to the dry run: the app, the deployment or the release does not exist, or the server is older than these tools need. Nothing was changed.";
const RETRY_STATE_REFUSED = "This retry carries a request state this server did not issue. Nothing was changed.";
const APPROVAL_UNREADABLE = "The Aether API described the approval in a way this server cannot read. Nothing was changed.";

const REFUSAL_REASONS: Record<string, string> = {
  release_halted:
    "The release is held by an automatic halt. An approval never overrides a halt; a person can re-enable it in the dashboard, or ship a fixed release.",
  duplicate_release: "The destination's current release already has the same contents.",
  unfinished_rollout: "The destination's current release is still rolling out; finish or disable it first.",
  promote_range_overlap: "The release's app version range overlaps a different release on the destination.",
  release_range_overlap: "The new app version is a different range from the one the release has.",
  rollback_target_current: "The target release is already the current release.",
  rollback_version_mismatch: "The target release was built for a different app version than the current release.",
  expected_current_label_mismatch: "The deployment's current release is not the expected one.",
  resource_already_exists: "The rollout can only rise, and only on a release that is still rolling out.",
  field_invalid:
    "The Aether API refused the request's fields: the change may already be in effect, or the description holds characters a person could misread.",
  validation_failed: "The Aether API refused the request's fields.",
  malformed_request: "The Aether API refused the request's fields.",
};

function argumentText(args: ToolArguments, name: string): string | undefined {
  return typeof args[name] === "string" ? (args[name] as string) : undefined;
}

function nameText(value: string): string {
  return untrustedText(value, 60) ?? "";
}

function releaseFields(args: ToolArguments, names: string[]): JsonObject {
  const fields: JsonObject = {};
  for (const name of names) {
    if (args[name] !== undefined) fields[name] = args[name];
  }
  return fields;
}

function withoutApproval(args: ToolArguments): ToolArguments {
  const { approvalId: _approvalId, ...rest } = args;
  return rest;
}

function canonical(args: ToolArguments): string {
  const rest = withoutApproval(args);
  return JSON.stringify(Object.keys(rest).sort().map((key) => [key, rest[key]]));
}

export class ProcessApprovalMemory implements ApprovalMemory {
  private readonly entries = new Map<string, RememberedApproval>();
  private readonly issued = new Map<string, Set<string>>();

  recall(key: string, now: number): RememberedApproval | undefined {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  remember(key: string, approval: RememberedApproval): void {
    this.entries.set(key, approval);
    const keys = this.issued.get(approval.approvalId) ?? new Set<string>();
    keys.add(key);
    this.issued.delete(approval.approvalId);
    this.issued.set(approval.approvalId, keys);
    if (this.issued.size > WRITE_LIMITS.issuedApprovalsKept) {
      const oldest = this.issued.keys().next().value;
      if (oldest !== undefined) this.issued.delete(oldest);
    }
  }

  issuedFor(approvalId: string): ReadonlySet<string> | undefined {
    return this.issued.get(approvalId);
  }

  forget(key: string): void {
    this.entries.delete(key);
  }
}

export function approvalUrlForElicitation(
  raw: unknown,
  approvalId: string,
  apiOrigin: string | undefined,
  dashboardOrigin: string | undefined
): string | null {
  if (typeof raw !== "string" || raw.length > WRITE_LIMITS.approvalUrlLength || /[?#\s]/.test(raw)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password || url.pathname !== `/approvals/${approvalId}`) {
    return null;
  }
  if (url.hostname.split(".").some((label) => label.startsWith("xn--"))) {
    return null;
  }
  const apiIsLoopback = apiOrigin !== undefined && LOOPBACK_HOSTS.has(new URL(apiOrigin).hostname);
  if (url.protocol === "http:") {
    return LOOPBACK_HOSTS.has(url.hostname) && apiIsLoopback ? url.href : null;
  }
  if (url.protocol !== "https:") {
    return null;
  }
  if (dashboardOrigin !== undefined && url.origin !== dashboardOrigin) {
    return null;
  }
  return url.href;
}

function readApproval(body: JsonObject): ApprovalView {
  const approval = isObject(body.approval) ? body.approval : {};
  const id = typeof approval.id === "string" ? approval.id.toLowerCase() : "";
  if (!UUID.test(id)) {
    throw new ApiError(APPROVAL_UNREADABLE, 502);
  }
  const status = typeof approval.status === "string" && STATUS_SHAPE.test(approval.status) ? approval.status : "unknown";
  return {
    id,
    status,
    operation: approval.operation,
    targetLabel: approval.target_label,
    expectedCurrentLabel: approval.expected_current_label,
    matchCode: untrustedText(body.matchCode, 20),
    expiresAt: untrustedText(approval.expires_at, 40),
    spentAt: untrustedText(approval.spent_at, 40),
    approvalUrl: body.approvalUrl,
  };
}

function approvalOutput(approval: ApprovalView): JsonObject {
  return {
    id: approval.id,
    status: approval.status,
    matchCode: approval.matchCode,
    expiresAt: approval.expiresAt,
    spentAt: approval.spentAt,
  };
}

function matchInstruction(approval: ApprovalView, credential: Credential): string {
  const account = credential === "oauth" ? "the account that connected this client" : "the account that created this API key";
  const where = `open Approvals in the Aether dashboard, signed in as ${account},`;
  return approval.matchCode
    ? `${where} and pick the request with the code ${approval.matchCode}`
    : `${where} and pick the request with this app, deployment and change`;
}

function approvalCovers(
  spec: WriteSpec,
  args: ToolArguments,
  approval: ApprovalView,
  issuedKeys: ReadonlySet<string> | undefined,
  key: string
): boolean {
  if (issuedKeys !== undefined && !issuedKeys.has(key)) {
    return false;
  }
  if (typeof approval.operation === "string" && approval.operation !== spec.operation) {
    return false;
  }
  if (args.targetRelease !== undefined && typeof approval.targetLabel === "string" && approval.targetLabel !== args.targetRelease) {
    return false;
  }
  return (
    spec.operation !== "rollback" ||
    typeof approval.expectedCurrentLabel !== "string" ||
    approval.expectedCurrentLabel === args.expectedCurrentRelease
  );
}

async function requireWriteAccess(api: ToolApi): Promise<void> {
  const access = await api.readAccess();
  if (access === null) {
    throw new ToolInputError(api.credential === "oauth" ? CONNECTION_ACCESS_UNAVAILABLE : ACCESS_UNAVAILABLE);
  }
  if (meetsWriteRequirements(access) !== true) {
    throw new ToolInputError(api.credential === "oauth" ? CONNECTION_REFUSAL : KEY_REFUSAL);
  }
}

async function liveRelease(api: ToolApi, app: string, deployment: string): Promise<JsonObject | null> {
  const body = await api.get(deploymentPath(app, deployment));
  const found = isObject(body.deployment) ? body.deployment : {};
  return isObject(found.package) ? found.package : null;
}

function releaseHolds(release: JsonObject, args: ToolArguments, names: string[]): boolean {
  const value: Record<string, unknown> = {
    rollout: release.rollout === undefined || release.rollout === null ? 100 : release.rollout,
    isMandatory: typeof release.isMandatory === "boolean" ? release.isMandatory : undefined,
    isDisabled: typeof release.isDisabled === "boolean" ? release.isDisabled : undefined,
    description: release.description,
  };
  return names.every((name) => args[name] === undefined || value[name] === args[name]);
}

function approvalsPath(spec: WriteSpec, args: ToolArguments): string {
  return `${deploymentPath(stringArgument(args, "app"), spec.approvalDeployment(args))}/approvals`;
}

async function readStatus(api: ToolApi, spec: WriteSpec, args: ToolArguments, approvalId: string): Promise<ApprovalView> {
  const view = readApproval(await api.get(`${approvalsPath(spec, args)}/${approvalId}/status`));
  if (view.id !== approvalId) {
    throw new ApiError(APPROVAL_UNREADABLE, 502);
  }
  return view;
}

function refusal(error: ApiError): JsonObject {
  const code = error.code ?? `http_${error.status}`;
  return { code, reason: REFUSAL_REASONS[code] ?? `The Aether API refused it with code ${code}.` };
}

function isRefusal(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 400 || (error.status === 409 && error.code !== "pending_approval_recently_rejected"));
}

function createWriteTool(spec: WriteSpec): ToolDefinition {
  const outputSchema = {
    type: "object",
    required: [
      "app",
      "deployment",
      "operation",
      "outcome",
      "written",
      "approval",
      "currentRelease",
      "preview",
      "release",
      "refusal",
      "resendWith",
      "nextStep",
      "notice",
    ],
    properties: {
      app: nullableString,
      deployment: nullableString,
      operation: { type: "string" },
      outcome: { type: "string" },
      written: { type: "boolean" },
      approval: {
        type: ["object", "null"],
        properties: {
          id: { type: "string" },
          status: { type: "string" },
          matchCode: nullableString,
          expiresAt: nullableString,
          spentAt: nullableString,
        },
      },
      currentRelease: nullableString,
      preview: releaseSchema,
      release: releaseSchema,
      refusal: { type: ["object", "null"], properties: { code: { type: "string" }, reason: { type: "string" } } },
      resendWith: { type: ["object", "null"] },
      nextStep: { type: "string" },
      notice: { type: "string" },
    },
  };

  function answer(args: ToolArguments, fields: JsonObject): JsonObject {
    return {
      app: nameText(stringArgument(args, "app")),
      deployment: nameText(stringArgument(args, "deployment")),
      operation: spec.operation,
      outcome: "",
      written: false,
      approval: null,
      currentRelease: null,
      preview: null,
      release: null,
      refusal: null,
      resendWith: null,
      nextStep: "",
      ...fields,
      notice: UNTRUSTED_NOTICE,
    };
  }

  function requestedAnswer(
    args: ToolArguments,
    approval: ApprovalView,
    credential: Credential,
    extra: JsonObject,
    action?: string
  ): JsonObject {
    const resendWith = { ...withoutApproval(args), approvalId: approval.id };
    if (approval.status === "approved") {
      return answer(args, {
        ...extra,
        outcome: "already_approved",
        approval: approvalOutput(approval),
        resendWith,
        nextStep:
          "A person already approved exactly this change. Nothing has changed yet. To make it, call this tool again with exactly the arguments in resendWith.",
      });
    }
    const opened =
      action === "accept"
        ? `The person opened the approval page. When they say they approved it, call this tool again with exactly the arguments in resendWith.`
        : `Tell the user a person must approve this change: ${matchInstruction(approval, credential)}. When they say they approved it, call this tool again with exactly the arguments in resendWith.`;
    return answer(args, {
      ...extra,
      outcome: "approval_requested",
      approval: approvalOutput(approval),
      resendWith,
      nextStep: `${opened} Nothing has changed yet. Do not call again before the user answers; the request expires at ${
        approval.expiresAt ?? "15 minutes after it was made"
      }. Never invent an approvalId.`,
    });
  }

  function terminalAnswer(args: ToolArguments, approval: ApprovalView, credential: Credential, spent: SpentChange): JsonObject {
    const view = approvalOutput(approval);
    const at = approval.spentAt ? ` at ${approval.spentAt}` : "";
    if (approval.status === "spent" && spent === "made_here") {
      return answer(args, {
        outcome: "already_written",
        written: true,
        approval: view,
        nextStep: `This approval was already used for exactly this change, which was made${at}. Do not call again with it; read the deployment to see its state now.`,
      });
    }
    if (approval.status === "spent" && spent === "confirmed") {
      const made =
        spec.spentConfirmedBy === "approval"
          ? `This approval was already used${at} for exactly this change, so the change was made.`
          : `This approval was already used${at} for this release, and the deployment already has everything these arguments ask for.`;
      return answer(args, {
        outcome: "already_made",
        written: false,
        approval: view,
        nextStep: `${made} This call changed nothing. Do not call again with this approvalId; read the deployment to see its state now.`,
      });
    }
    if (approval.status === "spent") {
      return answer(args, {
        outcome: "approval_used",
        written: false,
        approval: view,
        nextStep: `This approval was already used${at} for the change it was given for. This call changed nothing, and this server cannot confirm that change was the one these arguments describe. Read the deployment to see its state; if the user still wants this change, call again without approvalId to ask for a new approval.`,
      });
    }
    if (approval.status === "pending") {
      return answer(args, {
        outcome: "pending",
        approval: view,
        nextStep: `Nobody has decided yet, so nothing was changed. Wait for the user to say the request was approved (${matchInstruction(
          approval,
          credential
        )}), then call again with the same arguments. Do not poll.`,
      });
    }
    if (approval.status === "rejected") {
      return answer(args, {
        outcome: "rejected",
        approval: view,
        nextStep:
          "A person rejected this change, so nothing was changed. Do not ask again unless the user wants to; the same change cannot be requested again for an hour.",
      });
    }
    if (approval.status === "expired") {
      return answer(args, {
        outcome: "expired",
        approval: view,
        nextStep:
          "The request expired before it was used, so nothing was changed. If the user still wants the change, call again without approvalId to ask for a new approval.",
      });
    }
    return answer(args, {
      outcome: "unknown_status",
      approval: view,
      nextStep: "The Aether API reported a status this server does not know. Nothing was changed by this call; check Approvals in the dashboard.",
    });
  }

  function memoryKey(args: ToolArguments): string {
    return `${spec.operation}|${canonical(args)}`;
  }

  async function spentChange(
    api: ToolApi,
    args: ToolArguments,
    approval: ApprovalView,
    issuedKey: ReadonlySet<string> | undefined,
    key: string
  ): Promise<SpentChange> {
    if (approval.status !== "spent") {
      return "unconfirmed";
    }
    if (issuedKey !== undefined) {
      return issuedKey.has(key) ? "made_here" : "unconfirmed";
    }
    try {
      return (await spec.changeMade(api, args, approval)) ? "confirmed" : "unconfirmed";
    } catch {
      return "unconfirmed";
    }
  }

  async function runDryRun(api: ToolApi, args: ToolArguments): Promise<JsonObject | null> {
    const dryRun = spec.dryRun(args);
    const body = (await api.send(dryRun.method, dryRun.path, dryRun.body)).body;
    return projectRelease(body.wouldBePackage) as JsonObject | null;
  }

  async function currentRelease(api: ToolApi, args: ToolArguments): Promise<string | null> {
    if (!spec.currentReleaseDeployment) {
      return null;
    }
    const pkg = await liveRelease(api, stringArgument(args, "app"), spec.currentReleaseDeployment(args));
    if (!pkg) {
      return NO_RELEASE;
    }
    if (typeof pkg.label !== "string" || !new RegExp(LABEL_PATTERN).test(pkg.label)) {
      throw new ApiError("The Aether API described the current release in a way this server cannot read.", 502);
    }
    return pkg.label;
  }

  async function firstCall(api: ToolApi, args: ToolArguments, now: () => number, call: CallContext): Promise<JsonObject | InputRequired> {
    const expected = argumentText(args, "expectedCurrentRelease");
    const current = await currentRelease(api, args);
    if (spec.currentReleaseDeployment && current !== expected) {
      return answer(args, {
        outcome: "current_release_changed",
        currentRelease: current,
        refusal: {
          code: "current_release_changed",
          reason: `The current release of ${nameText(spec.currentReleaseDeployment(args))} is ${current}, not ${expected}.`,
        },
        nextStep:
          "Nothing was changed. Tell the user what the current release is and ask which release they mean before calling again; do not retry with the new label on your own.",
      });
    }

    const key = memoryKey(args);
    const remembered = api.approvals?.recall(key, now());
    if (remembered) {
      const approval = await readStatus(api, spec, args, remembered.approvalId);
      if (approval.status === "pending" || approval.status === "approved") {
        return requestedAnswer(args, approval, api.credential, { currentRelease: current });
      }
      api.approvals?.forget(key);
      const again =
        approval.status === "rejected"
          ? "A person rejected it, and the same change cannot be requested again for an hour; do not ask again unless the user wants to."
          : "If the user still wants the change, call this tool again to ask for a new approval.";
      return answer(args, {
        outcome: "previous_request_closed",
        currentRelease: current,
        approval: approvalOutput(approval),
        nextStep: `The earlier request for this exact change is ${approval.status}${
          approval.status === "spent" ? ", already used" : ""
        }. Nothing was changed by this call. ${again}`,
      });
    }

    let preview: JsonObject | null;
    try {
      preview = await runDryRun(api, args);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) throw new ToolInputError(DRY_RUN_MISSING);
      if (isRefusal(error)) {
        return answer(args, {
          outcome: "refused",
          currentRelease: current,
          refusal: refusal(error),
          nextStep: "The Aether API says this change would be refused, so no approval was requested and nothing was changed.",
        });
      }
      throw error;
    }

    let created: { status: number; body: JsonObject };
    try {
      created = await api.send("POST", approvalsPath(spec, args), spec.approvalRequest(args));
    } catch (error) {
      if (isRefusal(error)) {
        return answer(args, {
          outcome: "refused",
          currentRelease: current,
          preview,
          refusal: refusal(error),
          nextStep: "The Aether API refused to ask for this approval, so nothing was changed.",
        });
      }
      throw error;
    }
    const approval = readApproval(created.body);
    const expiresAt = Date.parse(approval.expiresAt ?? "");
    api.approvals?.remember(key, {
      approvalId: approval.id,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : now() + WRITE_LIMITS.approvalMemoryMs,
    });

    const url = created.status === 201 && approval.status === "pending" && call.urlElicitation
      ? approvalUrlForElicitation(approval.approvalUrl, approval.id, api.apiOrigin, api.dashboardOrigin)
      : null;
    if (url) {
      const code = approval.matchCode ? ` The page shows the code ${approval.matchCode}.` : "";
      return new InputRequired(
        {
          [ELICITATION_KEY]: {
            method: "elicitation/create",
            params: {
              mode: "url",
              url,
              message: `${spec.summary(args)} on ${nameText(stringArgument(args, "app"))} ${nameText(
                spec.approvalDeployment(args)
              )} waits for your approval. Open the Aether dashboard to approve or reject it.${code}`,
            },
          },
        },
        approval.id
      );
    }
    return requestedAnswer(args, approval, api.credential, { currentRelease: current, preview });
  }

  async function retryCall(api: ToolApi, args: ToolArguments, call: CallContext): Promise<JsonObject> {
    const state = typeof call.requestState === "string" ? call.requestState.toLowerCase() : "";
    if (!UUID.test(state)) {
      throw new ToolInputError(RETRY_STATE_REFUSED);
    }
    const key = memoryKey(args);
    const issuedKey = api.approvals?.issuedFor(state);
    const approval = await readStatus(api, spec, args, state);
    if (!approvalCovers(spec, args, approval, issuedKey, key)) {
      return mismatchAnswer(args, approval);
    }
    const responses = call.inputResponses ?? {};
    const response = isObject(responses[ELICITATION_KEY]) ? responses[ELICITATION_KEY] : {};
    const action = typeof response.action === "string" ? response.action : undefined;
    if (approval.status === "pending" || approval.status === "approved") {
      let preview: JsonObject | null = null;
      try {
        preview = await runDryRun(api, args);
      } catch {
        preview = null;
      }
      return requestedAnswer(args, approval, api.credential, { preview }, action);
    }
    return terminalAnswer(args, approval, api.credential, await spentChange(api, args, approval, issuedKey, key));
  }

  function mismatchAnswer(args: ToolArguments, approval: ApprovalView): JsonObject {
    return answer(args, {
      outcome: "approval_mismatch",
      approval: approvalOutput(approval),
      nextStep:
        "This approvalId was given for a different change than these arguments describe, so nothing was written. Use the approvalId this tool returned for exactly these arguments, or call again without approvalId to ask for a new approval. Never reuse or invent an approvalId.",
    });
  }

  async function secondCall(api: ToolApi, args: ToolArguments): Promise<JsonObject> {
    const approvalId = stringArgument(args, "approvalId");
    const key = memoryKey(args);
    const issuedKey = api.approvals?.issuedFor(approvalId);
    const approval = await readStatus(api, spec, args, approvalId);
    if (!approvalCovers(spec, args, approval, issuedKey, key)) {
      return mismatchAnswer(args, approval);
    }
    if (approval.status !== "approved") {
      if (approval.status !== "pending") api.approvals?.forget(key);
      return terminalAnswer(args, approval, api.credential, await spentChange(api, args, approval, issuedKey, key));
    }
    api.approvals?.forget(key);
    const write = spec.write(args, approvalId);
    try {
      const body = (await api.send(write.method, write.path, write.body)).body;
      return answer(args, {
        outcome: "written",
        written: true,
        approval: { ...approvalOutput(approval), status: "spent" },
        release: projectRelease(body.package),
        nextStep: "The change is made.",
      });
    } catch (error) {
      if (error instanceof BudgetError || (error instanceof ApiError && error.status === 401)) throw error;
      let after: ApprovalView | null = null;
      try {
        after = await readStatus(api, spec, args, approvalId);
      } catch {
        after = null;
      }
      if (after?.status === "spent") {
        return answer(args, {
          outcome: "written",
          written: true,
          approval: approvalOutput(after),
          nextStep: "The change is made; the Aether API's answer to the write was lost, and the approval reads as used.",
        });
      }
      if (after && after.status !== "approved") {
        return terminalAnswer(args, after, api.credential, "unconfirmed");
      }
      const busy = error instanceof ApiError && (error.status === 429 || (error.status === 503 && error.retryAfterSeconds !== undefined));
      if (busy && (after !== null || (error as ApiError).status === 429)) {
        return answer(args, {
          outcome: "retry_later",
          approval: approvalOutput(after ?? approval),
          refusal: refusal(error as ApiError),
          resendWith: { ...withoutApproval(args), approvalId },
          nextStep: `${(error as ApiError).message} Nothing was changed${
            after ? " and the approval still holds until it expires" : ""
          }. Call this tool again with exactly the arguments in resendWith after that wait.`,
        });
      }
      const unknown = !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
      if (unknown) {
        return answer(args, {
          outcome: "outcome_unknown",
          approval: after ? approvalOutput(after) : approvalOutput(approval),
          resendWith: { ...withoutApproval(args), approvalId },
          nextStep:
            "The Aether API did not confirm whether the change was made. Call this tool again with exactly the arguments in resendWith to read its status; do not ask for a new approval first.",
        });
      }
      return answer(args, {
        outcome: "not_written",
        approval: after ? approvalOutput(after) : approvalOutput(approval),
        refusal: refusal(error as ApiError),
        nextStep:
          "Nothing was changed. Either these arguments differ from the approved ones, or the deployment changed since the approval, or the approval lapsed. Read the deployment again and ask the user before requesting a new approval.",
      });
    }
  }

  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    inputSchema: { type: "object", properties: spec.properties, required: spec.required, additionalProperties: false },
    outputSchema,
    annotations: { title: spec.title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    requiredScope: "deploy",
    apiCallBudget: WRITE_LIMITS.apiCallBudget,
    ...(spec.freeTextArguments ? { freeTextArguments: spec.freeTextArguments } : {}),
    async run(api, args, now, _projects, call = NO_CALL_CONTEXT) {
      const problem = spec.check?.(args) ?? null;
      if (problem) {
        throw new ToolInputError(problem);
      }
      const retry = typeof args.approvalId !== "string" && call.requestState !== undefined && call.requestState !== null;
      api.assertRoom?.(retry ? WRITE_LIMITS.retryCallBudget : WRITE_LIMITS.apiCallBudget);
      await requireWriteAccess(api);
      if (typeof args.approvalId === "string") {
        return secondCall(api, args);
      }
      if (retry) {
        return retryCall(api, args, call);
      }
      return firstCall(api, args, now, call);
    },
  };
}

const labelProperty = (description: string): InputProperty => ({
  type: "string",
  pattern: LABEL_PATTERN,
  maxLength: 10,
  description,
});

const approvalIdProperty: InputProperty = {
  type: "string",
  pattern: UUID_PATTERN,
  maxLength: 36,
  description:
    "Only on the second call, after the user says the change was approved: the approvalId this tool returned in resendWith. Never invent one.",
};

const rolloutProperty: InputProperty = {
  type: "integer",
  minimum: 1,
  maximum: 100,
  description: "Percentage of devices that get the release.",
};

const PROMOTE_OVERRIDES = ["rollout", "isMandatory", "isDisabled"];
const PROMOTE_INHERITED = ["isMandatory", "isDisabled"];
const PATCH_FIELDS = ["isDisabled", "rollout", "isMandatory", "description"];

const TWO_CALLS =
  "Nothing changes on the first call: it asks a person to approve exactly this change on the Aether dashboard and answers with a code to match. After the user says it was approved, call again with the same arguments plus the approvalId from resendWith. Use it only when the user asks for this change.";

export const WRITE_TOOLS: ToolDefinition[] = [
  createWriteTool({
    name: "rollback_release",
    title: "Roll back a deployment",
    operation: "rollback",
    description: `Roll a deployment back to an earlier release, which publishes a copy of it to every device. ${TWO_CALLS} Read the live release first (get_live_release) to fill expectedCurrentRelease, and use preview_rollback when the user only asks what a rollback would do.`,
    properties: {
      app: appProperty,
      deployment: deploymentProperty,
      targetRelease: labelProperty("Label of the release to roll back to, for example v12."),
      expectedCurrentRelease: labelProperty(
        "Label of the release that is current on the deployment now. The rollback is refused if it changed."
      ),
      approvalId: approvalIdProperty,
    },
    required: ["app", "deployment", "targetRelease", "expectedCurrentRelease"],
    approvalDeployment: (args) => stringArgument(args, "deployment"),
    dryRun: (args) => ({
      method: "POST",
      path: `${deploymentPath(stringArgument(args, "app"), stringArgument(args, "deployment"))}/rollbacks/dry-run`,
      body: { targetRelease: args.targetRelease, expectedCurrentLabel: args.expectedCurrentRelease },
    }),
    approvalRequest: (args) => ({
      operation: "rollback",
      targetLabel: args.targetRelease,
      expectedCurrentLabel: args.expectedCurrentRelease,
    }),
    write: (args, approvalId) => ({
      method: "POST",
      path: `${deploymentPath(stringArgument(args, "app"), stringArgument(args, "deployment"))}/rollbacks`,
      body: { targetRelease: args.targetRelease, expectedCurrentLabel: args.expectedCurrentRelease, approvalId },
    }),
    summary: (args) => `Roll back to ${stringArgument(args, "targetRelease")}`,
    spentConfirmedBy: "approval",
    changeMade: async (_api, args, approval) =>
      approval.targetLabel === args.targetRelease && approval.expectedCurrentLabel === args.expectedCurrentRelease,
  }),
  createWriteTool({
    name: "promote_release",
    title: "Promote a release to another deployment",
    operation: "promote",
    description: `Promote a release from one deployment to another, for example from Staging to Production, which publishes it to that deployment's devices. ${TWO_CALLS} Read the destination's live release first (get_live_release) to fill expectedCurrentRelease.`,
    properties: {
      app: appProperty,
      deployment: { ...deploymentProperty, description: "Deployment to promote from, for example Staging." },
      destination: { ...deploymentProperty, description: "Deployment to promote into, for example Production." },
      expectedCurrentRelease: {
        type: "string",
        pattern: CURRENT_OR_NONE_PATTERN,
        maxLength: 10,
        description: "Label of the release that is current on the destination now, or none when it has no release.",
      },
      targetRelease: labelProperty("Label of the release to promote. Omit it to promote the source deployment's current release."),
      rollout: rolloutProperty,
      isMandatory: { type: "boolean", description: "Whether devices must install the promoted release." },
      isDisabled: { type: "boolean", description: "Promote it disabled, to enable it later." },
      approvalId: approvalIdProperty,
    },
    required: ["app", "deployment", "destination", "expectedCurrentRelease"],
    check: (args) =>
      args.deployment === args.destination ? "Invalid arguments: destination must differ from deployment." : null,
    approvalDeployment: (args) => stringArgument(args, "destination"),
    currentReleaseDeployment: (args) => stringArgument(args, "destination"),
    dryRun: (args) => {
      const packageInfo = { ...(args.targetRelease === undefined ? {} : { label: args.targetRelease }), ...releaseFields(args, PROMOTE_OVERRIDES) };
      return {
        method: "POST",
        path: `${deploymentPath(stringArgument(args, "app"), stringArgument(args, "deployment"))}/promotions/dry-run`,
        body: { destination: args.destination, ...(Object.keys(packageInfo).length > 0 ? { packageInfo } : {}) },
      };
    },
    approvalRequest: (args) => {
      const overrides = releaseFields(args, PROMOTE_OVERRIDES);
      return {
        operation: "promote",
        sourceDeployment: args.deployment,
        targetLabel: args.targetRelease ?? null,
        packageInfo: Object.keys(overrides).length > 0 ? overrides : null,
      };
    },
    write: (args, approvalId) => {
      const packageInfo = { ...(args.targetRelease === undefined ? {} : { label: args.targetRelease }), ...releaseFields(args, PROMOTE_OVERRIDES) };
      return {
        method: "POST",
        path: `${deploymentPath(stringArgument(args, "app"), stringArgument(args, "deployment"))}/promotions`,
        body: { destination: args.destination, ...(Object.keys(packageInfo).length > 0 ? { packageInfo } : {}), approvalId },
      };
    },
    summary: (args) =>
      `Promote ${argumentText(args, "targetRelease") ?? "the current release"} of ${nameText(stringArgument(args, "deployment"))}`,
    spentConfirmedBy: "deployment",
    changeMade: async (api, args, approval) => {
      const promoted = approval.targetLabel;
      if (typeof promoted !== "string" || (args.targetRelease !== undefined && promoted !== args.targetRelease)) {
        return false;
      }
      const app = stringArgument(args, "app");
      const release = await liveRelease(api, app, stringArgument(args, "destination"));
      if (
        release === null ||
        release.releaseMethod !== "Promote" ||
        release.originalDeployment !== args.deployment ||
        release.originalLabel !== promoted ||
        release.label === args.expectedCurrentRelease ||
        !releaseHolds(release, { ...args, rollout: args.rollout ?? 100 }, PROMOTE_OVERRIDES)
      ) {
        return false;
      }
      const inherited = PROMOTE_INHERITED.filter((name) => args[name] === undefined);
      if (args.targetRelease !== undefined && inherited.length === 0) {
        return true;
      }
      const source = await liveRelease(api, app, stringArgument(args, "deployment"));
      return (
        source !== null &&
        source.label === promoted &&
        typeof source.packageHash === "string" &&
        source.packageHash === release.packageHash &&
        inherited.every((name) => typeof source[name] === "boolean" && release[name] === source[name])
      );
    },
  }),
  createWriteTool({
    name: "update_release",
    title: "Update a release",
    operation: "patch",
    description: `Change one release of a deployment: disable or re-enable it, raise its rollout, make it mandatory or not, or change its description. ${TWO_CALLS} Read the live release first (get_live_release) to fill targetRelease and expectedCurrentRelease.`,
    properties: {
      app: appProperty,
      deployment: deploymentProperty,
      targetRelease: labelProperty("Label of the release to change, for example v12."),
      expectedCurrentRelease: labelProperty(
        "Label of the release that is current on the deployment now. The change is refused if it differs."
      ),
      isDisabled: { type: "boolean", description: "true disables the release; false re-enables it." },
      rollout: { ...rolloutProperty, description: "New rollout percentage. It can only rise, on a release still rolling out." },
      isMandatory: { type: "boolean", description: "Whether devices must install the release." },
      description: {
        type: "string",
        minLength: 1,
        maxLength: WRITE_LIMITS.descriptionLength,
        description: "New release notes. The person approving reads them.",
      },
      approvalId: approvalIdProperty,
    },
    required: ["app", "deployment", "targetRelease", "expectedCurrentRelease"],
    freeTextArguments: new Set(["description"]),
    check: (args) =>
      PATCH_FIELDS.some((name) => args[name] !== undefined)
        ? null
        : "Invalid arguments: give at least one of isDisabled, rollout, isMandatory or description.",
    approvalDeployment: (args) => stringArgument(args, "deployment"),
    currentReleaseDeployment: (args) => stringArgument(args, "deployment"),
    dryRun: (args) => ({
      method: "POST",
      path: `${deploymentPath(stringArgument(args, "app"), stringArgument(args, "deployment"))}/release/dry-run`,
      body: { packageInfo: { label: args.targetRelease, ...releaseFields(args, PATCH_FIELDS) } },
    }),
    approvalRequest: (args) => ({
      operation: "patch",
      targetLabel: args.targetRelease,
      packageInfo: releaseFields(args, PATCH_FIELDS),
    }),
    write: (args, approvalId) => ({
      method: "PATCH",
      path: `${deploymentPath(stringArgument(args, "app"), stringArgument(args, "deployment"))}/release`,
      body: { packageInfo: { label: args.targetRelease, ...releaseFields(args, PATCH_FIELDS) }, approvalId },
    }),
    summary: (args) => `Change ${stringArgument(args, "targetRelease")} (${PATCH_FIELDS.filter((name) => args[name] !== undefined).join(", ")})`,
    spentConfirmedBy: "deployment",
    changeMade: async (api, args, approval) => {
      if (approval.targetLabel !== args.targetRelease) {
        return false;
      }
      const release = await liveRelease(api, stringArgument(args, "app"), stringArgument(args, "deployment"));
      return (
        release !== null &&
        release.label === args.targetRelease &&
        release.label === args.expectedCurrentRelease &&
        releaseHolds(release, args, PATCH_FIELDS)
      );
    },
  }),
];

export const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(WRITE_TOOLS.map((tool) => tool.name));

const PREVIEW_ROUTING =
  "Dry run only: work out what rolling a deployment back would do, without changing anything. Without targetRelease it previews a rollback to the release before the current one. It never performs the rollback; when the user asks for the rollback itself, use rollback_release, which waits for a person's approval on the dashboard.";

export function withWriteTools(tools: ToolDefinition[]): ToolDefinition[] {
  return [...tools.map((tool) => (tool.name === "preview_rollback" ? { ...tool, description: PREVIEW_ROUTING } : tool)), ...WRITE_TOOLS];
}
