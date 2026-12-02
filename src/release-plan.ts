import type { GetJson, JsonObject } from "./api-client";
import { Finding, inspectProject, matchDeployment, Platform, PLATFORMS, unmatchedKeyFinding, withFindings } from "./project-check";
import { Project, safeAbsolutePath } from "./project-files";
import { UPSTREAM } from "./upstream.generated";

export const CLI_PIN = UPSTREAM.cli.version;
export const ARGV_ELEMENT = /^[A-Za-z0-9._:@%/=-]+$/;
export const RELEASE_KINDS = ["release-react", "release"] as const;
export const PUBLISH_WARNING =
  "Running this command publishes the update to devices at once; Aether asks for no approval. Run it from cwd, the project folder, because the CLI releases the folder it runs in. Show it to the user and let them run it.";
export const WRONG_APP_NOTE =
  "The project's deployment key for this platform matches no deployment of this app. Check that the app is the one for this platform before running the command: a bundle for the wrong platform can break the app on devices.";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CONTENTS_PATH = /^[A-Za-z0-9._/-]+$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
const BUNDLE_FILE: Record<Platform, RegExp> = { ios: /\.jsbundle$/, android: /\.bundle$/ };
const FORBIDDEN_IN_CONTENTS = /^(\.git|\.env.*|\.mcp\.json|node_modules|.*\.(jks|keystore|p8|p12|pem))$/;
const NOT_COMPOSE = "Do not compose the command yourself.";
const CONTENTS_DEPTH = 8;

export class PlanRefused extends Error {}

export type ReleaseKind = (typeof RELEASE_KINDS)[number];

export interface PlanArguments {
  projectDir: string;
  app: string;
  deployment: string;
  platform: Platform;
  rollout: number;
  mandatory?: boolean;
  kind?: ReleaseKind;
  targetBinaryVersion?: string;
  contentsPath?: string;
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function readPlanArguments(args: Record<string, unknown>): PlanArguments {
  const { projectDir, app, deployment, platform, rollout, mandatory, kind, targetBinaryVersion, contentsPath } = args;
  if (
    typeof projectDir !== "string" ||
    typeof app !== "string" ||
    typeof deployment !== "string" ||
    !oneOf(PLATFORMS, platform) ||
    typeof rollout !== "number" ||
    !(mandatory === undefined || typeof mandatory === "boolean") ||
    !(kind === undefined || oneOf(RELEASE_KINDS, kind)) ||
    !(targetBinaryVersion === undefined || typeof targetBinaryVersion === "string") ||
    !(contentsPath === undefined || typeof contentsPath === "string")
  ) {
    throw new PlanRefused(`The arguments do not match the input schema. ${NOT_COMPOSE}`);
  }
  return { projectDir, app, deployment, platform, rollout, mandatory, kind, targetBinaryVersion, contentsPath };
}

type ArgvPart = { value: string; fixed: boolean };

const fixed = (value: string): ArgvPart => ({ value, fixed: true });
const given = (value: string): ArgvPart => ({ value, fixed: false });

export function checkArgv(parts: ArgvPart[]): string[] {
  for (const part of parts) {
    if (!ARGV_ELEMENT.test(part.value) || (!part.fixed && /^[-=]/.test(part.value))) {
      throw new PlanRefused(`A value for the command holds a character it cannot carry. ${NOT_COMPOSE}`);
    }
  }
  return parts.map((part) => part.value);
}

export function buildArgv(args: PlanArguments, contentsPath: string | null): string[] {
  const kind = args.kind ?? "release-react";
  const head = [fixed("npx"), fixed("-y"), fixed(`@aetherpush/cli@${CLI_PIN}`)];
  const flags = [fixed("--deploymentName"), given(args.deployment), fixed("--rollout"), fixed(`${args.rollout}%`)];
  if (args.mandatory === true) flags.push(fixed("--mandatory"));
  if (kind === "release") {
    return checkArgv([
      ...head,
      fixed("release"),
      given(args.app),
      given(contentsPath ?? ""),
      given(args.targetBinaryVersion ?? ""),
      ...flags,
    ]);
  }
  const version = args.targetBinaryVersion === undefined ? [] : [fixed("--targetBinaryVersion"), given(args.targetBinaryVersion)];
  return checkArgv([...head, fixed("release-react"), given(args.app), given(args.platform), ...flags, ...version]);
}

export function validatePlanValues(args: PlanArguments): void {
  if (!NAME.test(args.app)) {
    throw new PlanRefused(`app must start with a letter or digit and hold only letters, digits, ".", "_" and "-". ${NOT_COMPOSE}`);
  }
  if (!NAME.test(args.deployment)) {
    throw new PlanRefused(`deployment must start with a letter or digit and hold only letters, digits, ".", "_" and "-". ${NOT_COMPOSE}`);
  }
  if (args.targetBinaryVersion !== undefined && !EXACT_VERSION.test(args.targetBinaryVersion)) {
    throw new PlanRefused("targetBinaryVersion must be an exact version such as 1.4.0, not a range.");
  }
  if ((args.kind ?? "release-react") === "release") {
    if (args.targetBinaryVersion === undefined) throw new PlanRefused('kind "release" needs targetBinaryVersion, an exact version such as 1.4.0.');
    if (args.contentsPath === undefined) throw new PlanRefused('kind "release" needs contentsPath, the folder that holds the built bundle.');
  } else if (args.contentsPath !== undefined) {
    throw new PlanRefused('contentsPath applies to kind "release" only.');
  }
}

const CONTENTS_REFUSAL =
  "contentsPath must be a relative path to a folder inside projectDir that holds the built bundle for the platform (a .jsbundle file for iOS, a .bundle file for Android), and no .git, .env, .mcp.json, node_modules, link or signing key.";

export async function checkContentsPath(project: Project, contentsPath: string, platform: Platform): Promise<string> {
  const segments = contentsPath.split("/");
  if (
    contentsPath.length > 512 ||
    !CONTENTS_PATH.test(contentsPath) ||
    contentsPath.startsWith("/") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new PlanRefused(CONTENTS_REFUSAL);
  }
  if ((await project.kind(contentsPath)) !== "folder" || !(await project.isStrictlyInsideRoot(contentsPath))) {
    throw new PlanRefused(CONTENTS_REFUSAL);
  }
  const names = await project.listNames(contentsPath);
  if (names === null || !names.some((name) => BUNDLE_FILE[platform].test(name))) throw new PlanRefused(CONTENTS_REFUSAL);
  const forbidden = await project.walk(contentsPath, CONTENTS_DEPTH, (_relative, name) => FORBIDDEN_IN_CONTENTS.test(name), {
    folders: true,
    strict: true,
  });
  if (!forbidden.complete || forbidden.matches.length > 0) throw new PlanRefused(CONTENTS_REFUSAL);
  return contentsPath;
}

function deploymentNames(body: JsonObject): string[] {
  const deployments = Array.isArray(body.deployments) ? body.deployments : [];
  return deployments.flatMap((entry: unknown) => {
    const name = entry !== null && typeof entry === "object" ? (entry as { name?: unknown }).name : undefined;
    return typeof name === "string" ? [name] : [];
  });
}

export interface ReleasePlan {
  argv: string[] | null;
  command: string | null;
  cwd: string | null;
  cliVersion: string;
  publishesWithoutApproval: true;
  warning: string;
  projectKind: string;
  findings: Finding[];
  notes: string[];
}

export async function planRelease(project: Project, get: GetJson, args: PlanArguments): Promise<ReleasePlan> {
  validatePlanValues(args);
  const report = await inspectProject(project);
  const body = await get(`/apps/${encodeURIComponent(args.app)}/deployments`);
  if (!deploymentNames(body).includes(args.deployment)) {
    throw new PlanRefused("The app has no deployment with that name. list_apps shows the deployments of each app.");
  }
  const matchId = `${args.platform}_key_matches`;
  const native = report.keys[args.platform];
  const match = native.key === null ? unmatchedKeyFinding(matchId, native) : matchDeployment(matchId, body, native.key);
  const findings = withFindings(report.findings, [match]);
  const notes: string[] = [];
  if (match.state === "absent") notes.push(WRONG_APP_NOTE);
  notes.push(`Sign in first with npx -y @aetherpush/cli@${CLI_PIN} login, or with an API key in CI.`);
  const cwd = safeAbsolutePath(project.root);
  if (cwd === null) notes.push("cwd is left out because the path holds unusual characters: run the command from the projectDir you passed.");
  const plan = { cwd, cliVersion: CLI_PIN, publishesWithoutApproval: true as const, warning: PUBLISH_WARNING, projectKind: report.kind, findings, notes };
  const kind = args.kind ?? "release-react";
  if (report.kind === "expo" && kind === "release-react") {
    notes.push(
      `The Aether CLI ${CLI_PIN} has no release-react path for Expo projects, so no command is returned. To upload a bundle the user built, call plan_release again with kind "release", targetBinaryVersion and contentsPath. ${NOT_COMPOSE}`
    );
    return { argv: null, command: null, ...plan };
  }
  const contentsPath = args.contentsPath === undefined ? null : await checkContentsPath(project, args.contentsPath, args.platform);
  const argv = buildArgv(args, contentsPath);
  return { argv, command: argv.join(" "), ...plan };
}
