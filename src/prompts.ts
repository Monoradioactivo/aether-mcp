import { DEFAULT_SERVER_URL, KEY_PLACEHOLDERS, PLUGIN_PACKAGE, PLUGIN_PROPS, SDK_PACKAGE } from "./native-names";
import { CANONICAL_TEMPLATES_URL, CI_RESOURCES, readResource } from "./resources";
import { GITHUB_ACTIONS_WORKFLOW, UPSTREAM } from "./upstream.generated";

export class PromptArgumentError extends Error {}

interface PromptArgument {
  name: string;
  description: string;
  required: boolean;
  values: readonly string[];
  default?: string;
}

interface PromptDefinition {
  name: string;
  title: string;
  description: string;
  arguments: readonly PromptArgument[];
}

type TextContent = { type: "text"; text: string };
type ResourceContent = { type: "resource"; resource: { uri: string; mimeType: string; text: string } };

export interface PromptMessage {
  role: "user";
  content: TextContent | ResourceContent;
}

export const KEY_HANDLING_RULE =
  "Do not run any command that prints deployment keys, such as aether deployment ls <app> -k, and do not ask the user to paste a key into this conversation.";

const PROVIDERS = ["github-actions", ...CI_RESOURCES.map((resource) => resource.provider)] as const;

export const PROMPTS: readonly PromptDefinition[] = [
  {
    name: "set_up_aether",
    title: "Set up Aether in this project",
    description: "Steps to install the Aether SDK in a bare React Native app, or to configure the Aether Expo plugin.",
    arguments: [
      { name: "project_type", description: "bare or expo", required: true, values: ["bare", "expo"] },
      { name: "platforms", description: "ios, android or both (default both)", required: false, values: ["ios", "android", "both"], default: "both" },
    ],
  },
  {
    name: "set_up_ci",
    title: "Set up an Aether release in CI",
    description: "A CI pipeline that releases Aether OTA updates, from the templates of the pinned Aether CLI and deploy action.",
    arguments: [
      {
        name: "provider",
        description: "github-actions, gitlab, circleci, jenkins or bitrise",
        required: true,
        values: PROVIDERS,
      },
    ],
  },
];

export function listPrompts(): Array<{ name: string; title: string; description: string; arguments: Array<{ name: string; description: string; required: boolean }> }> {
  return PROMPTS.map((prompt) => ({
    name: prompt.name,
    title: prompt.title,
    description: prompt.description,
    arguments: prompt.arguments.map(({ name, description, required }) => ({ name, description, required })),
  }));
}

function readArguments(definition: PromptDefinition, given: unknown): Record<string, string> {
  if (given !== undefined && (given === null || typeof given !== "object" || Array.isArray(given))) {
    throw new PromptArgumentError("arguments must be an object of strings");
  }
  const values = (given ?? {}) as Record<string, unknown>;
  for (const name of Object.keys(values)) {
    if (!definition.arguments.some((argument) => argument.name === name)) {
      throw new PromptArgumentError(`${name.slice(0, 40)} is not an argument of this prompt`);
    }
  }
  const result: Record<string, string> = {};
  for (const argument of definition.arguments) {
    const raw = Object.hasOwn(values, argument.name) ? values[argument.name] : undefined;
    const value = typeof raw === "string" ? raw.trim().toLowerCase() : raw;
    if (value === undefined || value === "") {
      if (argument.required) throw new PromptArgumentError(`${argument.name} is required: ${argument.values.join(", ")}`);
      result[argument.name] = argument.default ?? "";
      continue;
    }
    if (typeof value !== "string" || !argument.values.includes(value)) {
      throw new PromptArgumentError(`${argument.name} must be one of ${argument.values.join(", ")}`);
    }
    result[argument.name] = value;
  }
  return result;
}

function text(lines: string[]): PromptMessage {
  return { role: "user", content: { type: "text", text: lines.join("\n") } };
}

function bareSteps(ios: boolean, android: boolean): string[] {
  const lines = [
    `1. Install the SDK at the version this server pins: npm install ${SDK_PACKAGE}@${UPSTREAM.sdk.version} (or the yarn or pnpm equivalent). It needs React Native 0.76 or newer. If package.json lists react-native-code-push, remove it.`,
    `2. Wrap the root component: import CodePush from "${SDK_PACKAGE}"; then export default CodePush(App);`,
  ];
  let step = 3;
  if (ios) {
    lines.push(
      "iOS:",
      `${step++}. In ios/Podfile set platform :ios, '15.5' or higher, then run pod install in ios/.`,
      `${step++}. In AppDelegate, load the bundle through CodePush outside debug builds. Swift: import CodePush, and return CodePush.bundleURL() from bundleURL() in the #else branch of #if DEBUG. Objective-C: #import <CodePush/CodePush.h>, and return [CodePush bundleURL] instead of the main.jsbundle URL.`,
      `${step++}. In the app's Info.plist add <key>CodePushDeploymentKey</key><string>${KEY_PLACEHOLDERS.ios}</string>.`
    );
  }
  if (android) {
    lines.push(
      "Android:",
      `${step++}. At the end of android/app/build.gradle add: apply from: "../../node_modules/${SDK_PACKAGE}/android/codepush.gradle"`,
      `${step++}. In MainApplication.kt (or .java), import com.microsoft.codepush.react.CodePush and override getJSBundleFile() to return CodePush.getJSBundleFile().`,
      `${step++}. In android/app/src/main/res/values/strings.xml add <string moduleConfig="true" name="CodePushDeploymentKey">${KEY_PLACEHOLDERS.android}</string>.`
    );
  }
  return lines;
}

function expoSteps(): string[] {
  const props = `"${PLUGIN_PROPS.ios}": "${KEY_PLACEHOLDERS.ios}", "${PLUGIN_PROPS.android}": "${KEY_PLACEHOLDERS.android}"`;
  return [
    `The plugin needs Expo SDK 53 or newer, and the SDK needs React Native 0.76 or newer.`,
    `1. Install both packages at the versions this server pins: npx expo install ${PLUGIN_PACKAGE}@${UPSTREAM.plugin.version} ${SDK_PACKAGE}@${UPSTREAM.sdk.version}`,
    `2. In app.json, add to expo.plugins: ["${PLUGIN_PACKAGE}", { ${props} }]. The plugin needs both keys, even for a single-platform app, and they must differ. If the project uses app.config.js or app.config.ts instead, add the same entry there.`,
    "3. The plugin refuses to prebuild while expo-updates is installed and enabled: uninstall expo-updates, or set expo.updates.enabled to false in app.json.",
    `4. Wrap the root component: import CodePush from "${SDK_PACKAGE}"; then export default CodePush(App);`,
    "5. Run npx expo prebuild, then build a development client to test.",
  ];
}

function setUpAether(args: Record<string, string>): PromptMessage[] {
  const ios = args.platforms !== "android";
  const android = args.platforms !== "ios";
  const bare = args.project_type === "bare";
  const target = ios && android ? "iOS and Android" : ios ? "iOS" : "Android";
  return [
    text([
      `Set up Aether over-the-air updates in this ${bare ? "bare React Native" : "Expo"} project for ${target}. Edit the project files; do not run release commands.`,
      "",
      `Deployment keys: ${KEY_HANDLING_RULE} Write ${KEY_PLACEHOLDERS.ios} where an iOS key goes and ${KEY_PLACEHOLDERS.android} where an Android key goes, then tell the user to replace each with the deployment key from the Aether dashboard. Each platform needs its own Aether app, for example MyApp-iOS and MyApp-Android, with its own keys.`,
      "",
      ...(bare ? bareSteps(ios, android) : expoSteps()),
      "",
      bare
        ? `Leave CodePushServerURL (iOS) and CodePushServerUrl (Android) unset unless the user runs their own Aether server; the SDK uses ${DEFAULT_SERVER_URL}.`
        : `Leave the plugin's serverUrl prop out unless the user runs their own Aether server; the SDK uses ${DEFAULT_SERVER_URL}. Do not edit ios/ or android/ by hand: the plugin writes them at prebuild.`,
      "When this server lists check_project, call it afterwards to confirm the setup.",
    ]),
  ];
}

function setUpCi(args: Record<string, string>): PromptMessage[] {
  const source = `These files come from ${UPSTREAM.cli.repository} ${UPSTREAM.cli.tag} and ${UPSTREAM.action.repository} ${UPSTREAM.action.tag}; the canonical templates are at ${CANONICAL_TEMPLATES_URL}.`;
  const common = [
    "Create an Aether API key scoped to deploy in the Aether dashboard under API Keys. The user stores it as a CI secret; never write it into the repository or this conversation.",
    "Change the app name and platform to the project's Aether app. Each platform is its own Aether app, so an app with iOS and Android needs a job for each.",
  ];
  if (args.provider === "github-actions") {
    return [
      text([
        "Add this GitHub Actions workflow to the project as .github/workflows/aether-release.yml. It releases an over-the-air update to Staging on every push to main.",
        ...common,
        "Store the key as a repository secret named AETHER_ACCESS_KEY. The action is pinned to a commit, with its tag in the comment.",
        source,
        "",
        GITHUB_ACTIONS_WORKFLOW,
      ]),
    ];
  }
  const resource = CI_RESOURCES.find((entry) => entry.provider === args.provider);
  const contents = resource ? readResource(resource.uri) : null;
  if (!resource || !contents) {
    throw new PromptArgumentError(`provider must be one of ${PROVIDERS.join(", ")}`);
  }
  return [
    text([
      `Add the attached template ${resource.uri} to the project as ${resource.destination}. It pins the Aether CLI ${UPSTREAM.cli.version}. If the template did not come through, read that resource.`,
      ...common,
      `Store the key as ${resource.secretHint}.`,
      source,
    ]),
    { role: "user", content: { type: "resource", resource: contents } },
  ];
}

export function getPrompt(name: unknown, given: unknown): { description: string; messages: PromptMessage[] } | null {
  const definition = PROMPTS.find((prompt) => prompt.name === name);
  if (!definition) return null;
  const args = readArguments(definition, given);
  return {
    description: definition.description,
    messages: definition.name === "set_up_aether" ? setUpAether(args) : setUpCi(args),
  };
}
