import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ANDROID_STRING_NAMES, IOS_PLIST_KEYS, PLUGIN_PROPS } from "../src/native-names";
import { androidString } from "../src/project-check";
import { CLI_PIN } from "../src/release-plan";
import { publicTool, TOOLS } from "../src/tools";
import { UPSTREAM } from "../src/upstream.generated";
import { WRITE_TOOLS } from "../src/write-tools";

const ROOT = join(__dirname, "..");
const LOCAL_MODULES = [
  "local-tools.ts",
  "native-names.ts",
  "project-check.ts",
  "project-dirs.ts",
  "project-files.ts",
  "prompts.ts",
  "release-plan.ts",
  "resources.ts",
  "upstream.generated.ts",
  "write-tools.ts",
];
const WRITE_OR_SPAWN =
  /child_process|\b(writeFile|appendFile|mkdir|mkdtemp|rmdir|unlink|rename|copyFile|cp|symlink|link|chmod|chown|truncate|utimes|createWriteStream|rm)(Sync)?\s*\(|(?<![.\w])(exec|execFile|spawn|fork)(Sync)?\s*\(|O_WRONLY|O_RDWR|O_CREAT|O_APPEND|O_TRUNC|\bopen(Sync)?\([^)]*["'][wa]\+?["']/;
const SELF_IMPORT = /(?:\bfrom\s+|\brequire\(\s*|\bimport\(\s*)["']@aetherpush\/mcp(?:\/[^"']*)?["']/;
const PACKAGE_NAME = ["@aetherpush", "mcp"].join("/");

function sourceFiles(folder: string): string[] {
  return readdirSync(join(ROOT, folder), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sourceFiles(join(folder, entry.name)) : /\.(ts|js|mjs|cjs)$/.test(entry.name) ? [join(folder, entry.name)] : []
  );
}

describe("contract guards", () => {
  test("the local modules import no process or write API", () => {
    for (const file of LOCAL_MODULES) {
      const source = readFileSync(join(ROOT, "src", file), "utf8");
      const text = file === "upstream.generated.ts" ? source.replace(/"(?:[^"\\\n]|\\.)*"/g, '""') : source;
      expect([file, WRITE_OR_SPAWN.exec(text)?.[0] ?? null]).toEqual([file, null]);
    }
    const generatedCode = readFileSync(join(ROOT, "src", "upstream.generated.ts"), "utf8").replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
    expect(generatedCode).not.toMatch(/\bimport\b|\brequire\b|=>|\bfunction\b/);
    expect(WRITE_OR_SPAWN.test('import { spawn } from "child_process"')).toBe(true);
    expect(WRITE_OR_SPAWN.test("spawn(process.execPath, args)")).toBe(true);
    expect(WRITE_OR_SPAWN.test("await fsp.writeFile(target, text)")).toBe(true);
    expect(WRITE_OR_SPAWN.test("fs.openSync(file, 'w')")).toBe(true);
    expect(WRITE_OR_SPAWN.test("const match = pattern.exec(text)")).toBe(false);
  });

  test("no source or test imports this package by name, which would load the copy the Aether CLI devDependency installs", () => {
    const files = [...sourceFiles("src"), ...sourceFiles("__tests__")];
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      expect([file, SELF_IMPORT.test(readFileSync(join(ROOT, file), "utf8"))]).toEqual([file, false]);
    }
    for (const line of [`import { main } from "${PACKAGE_NAME}";`, `require('${PACKAGE_NAME}/dist/server')`, `await import("${PACKAGE_NAME}")`]) {
      expect(SELF_IMPORT.test(line)).toBe(true);
    }
  });

  test("the six API tools keep the published definitions byte for byte", () => {
    const digest = createHash("sha256").update(JSON.stringify(TOOLS.map(publicTool))).digest("hex");
    expect(TOOLS.map((tool) => tool.name)).toEqual([
      "list_apps",
      "get_live_release",
      "list_release_history",
      "get_release_health",
      "preview_rollback",
      "get_access",
    ]);
    expect(digest).toBe("2ae36bf2908ab6f5975f35cb4322dba6f1b7918ff7c729910da6ae7cca17bb81");
  });

  test("the three write tools keep their published definitions byte for byte", () => {
    const digest = createHash("sha256").update(JSON.stringify(WRITE_TOOLS.map(publicTool))).digest("hex");
    expect(WRITE_TOOLS.map((tool) => tool.name)).toEqual(["rollback_release", "promote_release", "update_release"]);
    expect(WRITE_TOOLS.map((tool) => [tool.requiredScope, tool.apiCallBudget])).toEqual([
      ["deploy", 4],
      ["deploy", 4],
      ["deploy", 4],
    ]);
    expect(digest).toBe("92d60e3a6e5ed69f0f9ebaf7dee2a6a1f33e92064bf0265b99c8a121129e9146");
  });

  test("the CLI pin is the exact devDependency, and the generated module carries it", () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(manifest.devDependencies["@aetherpush/cli"]).toBe(CLI_PIN);
    expect(UPSTREAM.cli).toMatchObject({ version: CLI_PIN, tag: `v${CLI_PIN}` });
  });

  test("the generated module matches scripts/upstream-pins.json", () => {
    const pins = JSON.parse(readFileSync(join(ROOT, "scripts", "upstream-pins.json"), "utf8"));
    expect(UPSTREAM.cli.commit).toBe(pins.cli.commit);
    for (const name of ["action", "sdk", "plugin"] as const) {
      expect(UPSTREAM[name]).toMatchObject({ repository: pins[name].repository, tag: pins[name].tag, commit: pins[name].commit });
    }
  });

  test("Android string resources are read whatever the attribute order, and a pathological tag stays fast", () => {
    expect(androidString('<resources><string moduleConfig="true" name="CodePushDeploymentKey">abc</string></resources>', "CodePushDeploymentKey")).toBe(
      "abc"
    );
    expect(androidString('<string name="CodePushDeploymentKeyX">no</string><string name="CodePushDeploymentKey" translatable="false"> yes </string>', "CodePushDeploymentKey")).toBe(
      "yes"
    );
    const hostile = `<string ${'name="a" '.repeat(30_000)}`;
    const started = Date.now();
    expect(androidString(hostile, "CodePushDeploymentKey")).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("the SDK and plugin names the tools read are pinned", () => {
    expect(IOS_PLIST_KEYS).toEqual({
      deploymentKey: ["CodePushDeploymentKey", "AetherDeploymentKey"],
      serverUrl: ["CodePushServerURL", "AetherServerURL"],
    });
    expect(ANDROID_STRING_NAMES).toEqual({
      deploymentKey: ["CodePushDeploymentKey", "AetherDeploymentKey"],
      serverUrl: ["CodePushServerUrl", "AetherServerUrl"],
    });
    expect(PLUGIN_PROPS).toEqual({ ios: "iosDeploymentKey", android: "androidDeploymentKey" });
    expect(UPSTREAM.sdk).toMatchObject({ package: "@aetherpush/react-native-code-push", tag: "v1.3.3" });
    expect(UPSTREAM.plugin).toMatchObject({ package: "@aetherpush/expo-code-push-plugin", tag: "v1.0.2" });
  });
});
