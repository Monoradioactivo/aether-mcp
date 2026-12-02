import { ApiError, Credential, GetJson, JsonObject } from "./api-client";

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRY_WARNING_DAYS: Record<Credential, number> = { api_key: 14, oauth: 3 };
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

export function parseKeyAccess(apiKey: unknown): KeyAccess | null {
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

export function meetsWriteRequirements(access: KeyAccess): boolean | null {
  const deploys = grantsDeploy(access);
  if (deploys === false || access.approvalRequired === false) {
    return false;
  }
  return deploys === null || access.approvalRequired === null ? null : true;
}

function deploySentence(access: KeyAccess): string {
  if (!access.scopes.includes(DEPLOY_SCOPE) || access.approvalRequired === true) return "";
  if (access.approvalRequired === false) {
    return " It can change releases outside this server without an approval, and this server's write tools refuse it.";
  }
  return " It can change releases outside this server, and this server's write tools refuse it until the server says the key requires approval.";
}

function scopesBeyondNeed(access: KeyAccess): string[] {
  return scopesBeyondRead(access).filter((scope) => !(scope === DEPLOY_SCOPE && access.approvalRequired === true));
}

function appsSentence(access: KeyAccess): string {
  return access.scopes.includes(APPS_SCOPE) ? " It can delete releases, deployments and apps outside this server." : "";
}

function oauthWarnings(access: KeyAccess, now: number): string[] {
  const warnings: string[] = [];
  if (access.scopes.includes(DEPLOY_SCOPE)) {
    warnings.push("This connection holds the deploy scope. Every release change it asks for waits for an approval on the dashboard.");
  }
  if (grantsRead(access) === false) {
    warnings.push("This connection does not grant read, so the Aether API refuses the release tools.");
  }
  if (access.expiresAt !== null && Date.parse(access.expiresAt) - now <= EXPIRY_WARNING_DAYS.oauth * DAY_MS) {
    warnings.push(`This connection's sign-in ends at ${access.expiresAt}; the client will ask you to sign in again.`);
  }
  return warnings;
}

export function keyWarnings(access: KeyAccess, now: number, credential: Credential = "api_key"): string[] {
  if (credential === "oauth") {
    return oauthWarnings(access, now);
  }
  const warnings: string[] = [];
  const extra = scopesBeyondNeed(access);
  if (extra.length > 0) {
    const consequences = `${deploySentence(access)}${appsSentence(access)}`;
    warnings.push(
      `The API key holds scopes these tools do not need: ${extra.join(
        ", "
      )}. The read tools need read; the write tools need deploy on a key that requires approval.${consequences}`
    );
  }
  if (grantsRead(access) === false) {
    warnings.push("The API key does not grant read, so the Aether API refuses the release tools.");
  }
  if (access.expiresAt !== null && Date.parse(access.expiresAt) - now <= EXPIRY_WARNING_DAYS.api_key * DAY_MS) {
    warnings.push(`The API key expires at ${access.expiresAt}, within ${EXPIRY_WARNING_DAYS.api_key} days.`);
  }
  return warnings;
}

const ACCESS_NOT_CHECKED = ["your role on each app, which limits every call as well"];
const ACCESS_UNAVAILABLE = "This Aether server does not describe API keys, so the key's scopes and expiry are unavailable.";
const WRITE_TOOLS_NOT_OFFERED =
  "This server offers no tools that change releases. Such tools need the deploy scope on a key that requires approval";
const OAUTH_WRITE_TOOLS_NOT_OFFERED =
  "This server offers no tools that change releases. Such tools need the deploy scope, and every change through a connected client needs an approval";
const WRITE_TOOLS_OFFERED =
  "rollback_release, promote_release and update_release change releases, each only after a person approves the exact change on the dashboard. They need the deploy scope on a key that requires approval";
const OAUTH_WRITE_TOOLS_OFFERED =
  "rollback_release, promote_release and update_release change releases, each only after a person approves the exact change on the dashboard. They need the deploy scope";

function offeredReason(meetsRequirements: boolean | null, credential: Credential): string {
  if (credential === "oauth") {
    if (meetsRequirements === true) return `${OAUTH_WRITE_TOOLS_OFFERED}, which this connection has.`;
    if (meetsRequirements === false) return `${OAUTH_WRITE_TOOLS_OFFERED}, which this connection does not have, so they refuse.`;
    return `${OAUTH_WRITE_TOOLS_OFFERED}; whether this connection has it is unknown, so they refuse.`;
  }
  if (meetsRequirements === true) return `${WRITE_TOOLS_OFFERED}, which this key has.`;
  if (meetsRequirements === false) return `${WRITE_TOOLS_OFFERED}, which this key does not have, so they refuse it.`;
  return `${WRITE_TOOLS_OFFERED}; whether this key has both is unknown, so they refuse it.`;
}

function writeToolsReason(meetsRequirements: boolean | null, credential: Credential, offered: boolean): string {
  if (offered) {
    return offeredReason(meetsRequirements, credential);
  }
  if (credential === "oauth") {
    if (meetsRequirements === true) return `${OAUTH_WRITE_TOOLS_NOT_OFFERED}; this connection has the scope.`;
    if (meetsRequirements === false) return `${OAUTH_WRITE_TOOLS_NOT_OFFERED}; this connection does not have the scope.`;
    return `${OAUTH_WRITE_TOOLS_NOT_OFFERED}; whether this connection has the scope is unknown.`;
  }
  if (meetsRequirements === true) return `${WRITE_TOOLS_NOT_OFFERED}, which this key has.`;
  if (meetsRequirements === false) return `${WRITE_TOOLS_NOT_OFFERED}, which this key does not have.`;
  return `${WRITE_TOOLS_NOT_OFFERED}; whether this key has both is unknown.`;
}

export function describeAccess(
  access: KeyAccess | null,
  now: number,
  credential: Credential = "api_key",
  writeToolsOffered = false
): JsonObject {
  const meetsRequirements = access && meetsWriteRequirements(access);
  return {
    available: access !== null,
    scopes: access && access.scopes,
    scopesBeyondRead: access && scopesBeyondRead(access),
    grantsRead: access && grantsRead(access),
    grantsDeploy: access && grantsDeploy(access),
    expiresAt: access && access.expiresAt,
    approvalRequired: access && access.approvalRequired,
    writeTools: {
      offered: writeToolsOffered,
      meetsRequirements,
      reason: writeToolsReason(meetsRequirements, credential, writeToolsOffered),
    },
    warnings: access ? keyWarnings(access, now, credential) : [ACCESS_UNAVAILABLE],
    notChecked: ACCESS_NOT_CHECKED,
  };
}
