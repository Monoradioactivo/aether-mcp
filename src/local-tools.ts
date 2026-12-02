import { checkProject, LOCAL_NOTICE, PLATFORMS } from "./project-check";
import { FILE_LIMITS, openProject, ProjectAccess, ProjectRefused, safeAbsolutePath } from "./project-files";
import { planRelease, PlanRefused, readPlanArguments, RELEASE_KINDS } from "./release-plan";
import { TOOL_LIMITS, ToolArguments, ToolDefinition, ToolInputError } from "./tools";

const projectDirProperty = {
  type: "string",
  minLength: 1,
  maxLength: FILE_LIMITS.projectDirLength,
  description: "Absolute path of the project folder. It must sit inside one of the folders in AETHER_MCP_PROJECT_DIRS.",
};

const optionalApp = (platform: string) => ({
  type: "string",
  minLength: 1,
  maxLength: TOOL_LIMITS.nameLength,
  description: `Aether app of the ${platform} build, exactly as list_apps returns it. Give it to see which deployment the ${platform} key belongs to.`,
});

const findingsSchema = {
  type: "array",
  items: {
    type: "object",
    required: ["id", "state", "detail"],
    properties: {
      id: { type: "string" },
      state: { enum: ["found", "absent", "not_determined"] },
      detail: { type: "string" },
    },
  },
};

const localReadOnly = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };

export const LOCAL_COLON_ARGUMENTS: ReadonlySet<string> = new Set(["projectDir"]);

function requireAccess(access: ProjectAccess | undefined): ProjectAccess {
  if (!access) throw new ToolInputError("AETHER_MCP_PROJECT_DIRS is not set, so this tool cannot read projects.");
  return access;
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProjectRefused || error instanceof PlanRefused) throw new ToolInputError(error.message);
    throw error;
  }
}

function optionalString(args: ToolArguments, name: string): string | undefined {
  return typeof args[name] === "string" ? (args[name] as string) : undefined;
}

export const LOCAL_TOOLS: ToolDefinition[] = [
  {
    name: "check_project",
    title: "Check a project's Aether setup",
    description:
      "Check the Aether setup of a React Native or Expo project on this machine: the SDK and React Native versions, the CodePush(App) wrapper, the native deployment keys and bundle wiring on iOS and Android, the Expo plugin and expo-updates, and Aether API keys left in project files. Each finding is found, absent or not_determined. Pass iosApp or androidApp to learn which deployment each native key belongs to. It only reads files and never changes the project.",
    inputSchema: {
      type: "object",
      properties: { projectDir: projectDirProperty, iosApp: optionalApp("iOS"), androidApp: optionalApp("Android") },
      required: ["projectDir"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: ["projectDir", "kind", "findings", "notice"],
      properties: {
        projectDir: { type: ["string", "null"] },
        kind: { type: "string" },
        findings: findingsSchema,
        notice: { type: "string" },
      },
    },
    annotations: { title: "Check a project's Aether setup", ...localReadOnly },
    async run({ get }, args, now, access) {
      return guarded(async () => {
        const project = await openProject(args.projectDir as string, requireAccess(access), now);
        const report = await checkProject(project, get, { iosApp: optionalString(args, "iosApp"), androidApp: optionalString(args, "androidApp") });
        return { projectDir: safeAbsolutePath(project.root), kind: report.kind, findings: report.findings, notice: LOCAL_NOTICE };
      });
    },
  },
  {
    name: "plan_release",
    title: "Plan an OTA release command",
    description:
      "Work out the exact Aether CLI command that releases this project's JavaScript as an over-the-air update to one deployment, after the same checks as check_project. It returns the command for the user to run and never runs it; the command publishes at once, with no approval. rollout is required: ask the user for the percentage instead of choosing one.",
    inputSchema: {
      type: "object",
      properties: {
        projectDir: projectDirProperty,
        app: { type: "string", minLength: 1, maxLength: TOOL_LIMITS.nameLength, description: "Aether app to release to, exactly as list_apps returns it." },
        deployment: {
          type: "string",
          minLength: 1,
          maxLength: TOOL_LIMITS.nameLength,
          description: "Deployment to release to, for example Staging or Production.",
        },
        platform: { type: "string", enum: PLATFORMS, description: "Platform of the build the update is for." },
        rollout: { type: "integer", minimum: 1, maximum: 100, description: "Percentage of devices that get the update, as the user stated it." },
        mandatory: { type: "boolean", description: "Whether devices must install the update. Leave it out unless the user asks for it." },
        kind: {
          type: "string",
          enum: RELEASE_KINDS,
          description: "release-react (the default) bundles the project. release uploads a bundle the user already built, from contentsPath.",
        },
        targetBinaryVersion: {
          type: "string",
          minLength: 5,
          maxLength: 32,
          description: "Exact store version the update targets, such as 1.4.0. Required for kind release.",
        },
        contentsPath: {
          type: "string",
          minLength: 1,
          maxLength: 512,
          description: "For kind release: the folder inside projectDir that holds the built bundle, as a relative path.",
        },
      },
      required: ["projectDir", "app", "deployment", "platform", "rollout"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: ["argv", "command", "cwd", "cliVersion", "publishesWithoutApproval", "warning", "projectKind", "findings", "notes", "notice"],
      properties: {
        argv: { type: ["array", "null"], items: { type: "string" } },
        command: { type: ["string", "null"] },
        cwd: { type: ["string", "null"] },
        cliVersion: { type: "string" },
        publishesWithoutApproval: { const: true },
        warning: { type: "string" },
        projectKind: { type: "string" },
        findings: findingsSchema,
        notes: { type: "array", items: { type: "string" } },
        notice: { type: "string" },
      },
    },
    annotations: { title: "Plan an OTA release command", ...localReadOnly },
    async run({ get }, args, now, access) {
      return guarded(async () => {
        const project = await openProject(args.projectDir as string, requireAccess(access), now);
        const plan = await planRelease(project, get, readPlanArguments(args));
        return { ...plan, notice: LOCAL_NOTICE };
      });
    },
  },
];

export const LOCAL_TOOL_NAMES: ReadonlySet<string> = new Set(LOCAL_TOOLS.map((tool) => tool.name));
