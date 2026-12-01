import { ApiError, GetJson, JsonObject } from "./api-client";

const EXPIRY_WARNING_DAYS = 14;
const EXPIRY_WARNING_MS = EXPIRY_WARNING_DAYS * 24 * 60 * 60 * 1000;
const MAX_SCOPES = 20;
const SCOPE_SHAPE = /^[A-Za-z][A-Za-z0-9_.:-]{0,39}$/;
const TIMESTAMP_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const READ_SCOPE = "read";
const DEPLOY_SCOPE = "deploy";
const APPS_SCOPE = "apps";
const SCOPES_GRANTING_READ = new Set([READ_SCOPE, DEPLOY_SCOPE, APPS_SCOPE]);
const KNOWN_SCOPES = new Set([...SCOPES_GRANTING_READ, "keys"]);

export interface KeyAccess {
  scopes: string[];
  expiresAt: string | null;
  approvalRequired: boolean | null;
}

function isScope(value: unknown): value is string {
  return typeof value === "string" && SCOPE_SHAPE.test(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && TIMESTAMP_SHAPE.test(value) && Number.isFinite(Date.parse(value));
}

function parseKeyAccess(apiKey: unknown): KeyAccess | null {
  if (apiKey === null || typeof apiKey !== "object") {
    return null;
  }
  const { scopes, expires_at: expiresAt, approval_required: approvalRequired } = apiKey as JsonObject;
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > MAX_SCOPES || !scopes.every(isScope)) {
    return null;
  }
  if (expiresAt !== null && !isTimestamp(expiresAt)) {
    return null;
  }
  if (approvalRequired !== undefined && typeof approvalRequired !== "boolean") {
    return null;
  }
  return { scopes: [...new Set(scopes)], expiresAt, approvalRequired: approvalRequired ?? null };
}

async function fetchCurrentKey(get: GetJson): Promise<JsonObject | null> {
  try {
    return await get("/api-keys/current");
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return null;
    }
    if (error instanceof ApiError && error.status === 403) {
      throw new ApiError("The Aether API refused to describe this API key.", error.status, error.requestId);
    }
    throw error;
  }
}

export async function readKeyAccess(get: GetJson): Promise<KeyAccess | null> {
  const body = await fetchCurrentKey(get);
  if (!body) {
    return null;
  }
  const access = parseKeyAccess(body.api_key);
  if (!access) {
    throw new ApiError("The Aether API described the API key in a way this server cannot read.", 502);
  }
  return access;
}

function grantedBy(access: KeyAccess, isGranting: (scope: string) => boolean): boolean | null {
  if (access.scopes.some(isGranting)) {
    return true;
  }
  return access.scopes.every((scope) => KNOWN_SCOPES.has(scope)) ? false : null;
}

function scopesBeyondRead(access: KeyAccess): string[] {
  return access.scopes.filter((scope) => scope !== READ_SCOPE);
}

function grantsRead(access: KeyAccess): boolean | null {
  return grantedBy(access, (scope) => SCOPES_GRANTING_READ.has(scope));
}

function grantsDeploy(access: KeyAccess): boolean | null {
  return grantedBy(access, (scope) => scope === DEPLOY_SCOPE);
}

function meetsWriteRequirements(access: KeyAccess): boolean | null {
  const deploys = grantsDeploy(access);
  if (deploys === false || access.approvalRequired === false) {
    return false;
  }
  return deploys === null || access.approvalRequired === null ? null : true;
}

function deploySentence(access: KeyAccess): string {
  if (!access.scopes.includes(DEPLOY_SCOPE)) return "";
  if (access.approvalRequired === true) return " It can change releases outside this server, each with an approval.";
  if (access.approvalRequired === false) return " It can change releases outside this server without an approval.";
  return " It can change releases outside this server.";
}

function appsSentence(access: KeyAccess): string {
  return access.scopes.includes(APPS_SCOPE) ? " It can delete releases, deployments and apps outside this server." : "";
}

export function keyWarnings(access: KeyAccess, now: number): string[] {
  const warnings: string[] = [];
  const extra = scopesBeyondRead(access);
  if (extra.length > 0) {
    const consequences = `${deploySentence(access)}${appsSentence(access)}`;
    warnings.push(`The API key holds scopes beyond read, which is all these tools need: ${extra.join(", ")}.${consequences}`);
  }
  if (grantsRead(access) === false) {
    warnings.push("The API key does not grant read, so the Aether API refuses the release tools.");
  }
  if (access.expiresAt !== null && Date.parse(access.expiresAt) - now <= EXPIRY_WARNING_MS) {
    warnings.push(`The API key expires at ${access.expiresAt}, within ${EXPIRY_WARNING_DAYS} days.`);
  }
  return warnings;
}

const ACCESS_NOT_CHECKED = ["your role on each app, which limits every call as well"];
const ACCESS_UNAVAILABLE = "This Aether server does not describe API keys, so the key's scopes and expiry are unavailable.";
const WRITE_TOOLS_NOT_OFFERED =
  "This version has no tools that change releases. They will need the deploy scope on a key that requires approval";

function writeToolsReason(meetsRequirements: boolean | null): string {
  if (meetsRequirements === true) return `${WRITE_TOOLS_NOT_OFFERED}, which this key has.`;
  if (meetsRequirements === false) return `${WRITE_TOOLS_NOT_OFFERED}, which this key does not have.`;
  return `${WRITE_TOOLS_NOT_OFFERED}; whether this key has both is unknown.`;
}

export function describeAccess(access: KeyAccess | null, now: number): JsonObject {
  const meetsRequirements = access && meetsWriteRequirements(access);
  return {
    available: access !== null,
    scopes: access && access.scopes,
    scopesBeyondRead: access && scopesBeyondRead(access),
    grantsRead: access && grantsRead(access),
    grantsDeploy: access && grantsDeploy(access),
    expiresAt: access && access.expiresAt,
    approvalRequired: access && access.approvalRequired,
    writeTools: { offered: false, meetsRequirements, reason: writeToolsReason(meetsRequirements) },
    warnings: access ? keyWarnings(access, now) : [ACCESS_UNAVAILABLE],
    notChecked: ACCESS_NOT_CHECKED,
  };
}
