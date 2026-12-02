import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import * as path from "node:path";

import { buildArgv, CLI_PIN, PUBLISH_WARNING, WRONG_APP_NOTE } from "../src/release-plan";
import { ENV, harness, jsonResponse } from "./helpers";
import { bareProject, deploymentKey, expoProject, tempRoot, writeFiles } from "./project-fixtures";

const ROOT = path.join(__dirname, "..");
const PARSER = path.join(ROOT, "node_modules", "@aetherpush", "cli", "bin", "script", "command-parser.js");

function parseWithPinnedCli(argv: string[]): { parseFailed: boolean; command: Record<string, unknown> } {
  expect(argv.slice(0, 3)).toEqual(["npx", "-y", `@aetherpush/cli@${CLI_PIN}`]);
  const script = [
    `process.argv = [process.execPath, "aether", ...JSON.parse(process.env.PROBE_ARGV)];`,
    `const parser = require(${JSON.stringify(PARSER)});`,
    `const command = parser.createCommand();`,
    `process.stdout.write(JSON.stringify({ parseFailed: parser.parseFailed, command }));`,
  ].join("\n");
  const result = spawnSync(process.execPath, ["-e", script], {
    env: { PATH: process.env.PATH, PROBE_ARGV: JSON.stringify(argv.slice(3)) },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

describe("the pinned CLI parser reads every flag plan_release writes", () => {
  test("the parser in node_modules is the pinned version", () => {
    expect(require(path.join(ROOT, "node_modules", "@aetherpush", "cli", "package.json")).version).toBe(CLI_PIN);
  });

  test("release-react with every option", () => {
    const argv = buildArgv(
      { projectDir: "/p", app: "Shop-Android", deployment: "Production", platform: "android", rollout: 25, mandatory: true, targetBinaryVersion: "1.4.0" },
      null
    );
    const { parseFailed, command } = parseWithPinnedCli(argv);
    expect(parseFailed).toBe(false);
    expect(command).toMatchObject({
      appName: "Shop-Android",
      platform: "android",
      deploymentName: "Production",
      rollout: 25,
      mandatory: true,
      appStoreVersion: "1.4.0",
    });
  });

  test("release-react with the defaults left out", () => {
    const argv = buildArgv({ projectDir: "/p", app: "Shop.iOS", deployment: "QA-2", platform: "ios", rollout: 100 }, null);
    const { parseFailed, command } = parseWithPinnedCli(argv);
    expect(parseFailed).toBe(false);
    expect(command).toMatchObject({ appName: "Shop.iOS", platform: "ios", deploymentName: "QA-2", rollout: 100 });
    expect(command.mandatory).toBeFalsy();
  });

  test("release with a prebuilt folder", () => {
    const argv = buildArgv(
      { projectDir: "/p", app: "Shop_iOS", deployment: "Production", platform: "ios", rollout: 5, mandatory: true, kind: "release", targetBinaryVersion: "2.0.1" },
      "build/ios"
    );
    const { parseFailed, command } = parseWithPinnedCli(argv);
    expect(parseFailed).toBe(false);
    expect(command).toMatchObject({
      appName: "Shop_iOS",
      package: "build/ios",
      appStoreVersion: "2.0.1",
      deploymentName: "Production",
      rollout: 5,
      mandatory: true,
    });
  });

  test("a flag the pinned CLI does not know parses silently, which is why this suite exists", () => {
    const argv = [...buildArgv({ projectDir: "/p", app: "Shop", deployment: "Staging", platform: "android", rollout: 10 }, null), "--bogusFlag", "x"];
    expect(parseWithPinnedCli(argv).parseFailed).toBe(false);
  });
});

describe("plan_release", () => {
  let root: string;
  let cleanUp: () => void;
  let project: string;
  const deployments = { deployments: [{ name: "Staging", key: deploymentKey() }, { name: "Production", key: deploymentKey() }] };

  beforeEach(() => {
    ({ root, cleanUp } = tempRoot());
    project = path.join(root, "shop");
    mkdirSync(project);
  });

  afterEach(() => cleanUp());

  const plan = (args: Record<string, unknown>, routes: Record<string, any> = { "/v1/apps/Shop/deployments": deployments }) =>
    harness({ env: { ...ENV, AETHER_MCP_PROJECT_DIRS: root }, routes }).call("plan_release", { projectDir: project, ...args });

  test("returns the exact argv, the cwd, the findings and the no-approval warning", async () => {
    bareProject(project);
    const response = await plan({ app: "Shop", deployment: "Staging", platform: "android", rollout: 10 });
    expect(response.result.isError).toBe(false);
    const answer = response.result.structuredContent;
    expect(answer.argv).toEqual([
      "npx",
      "-y",
      `@aetherpush/cli@${CLI_PIN}`,
      "release-react",
      "Shop",
      "android",
      "--deploymentName",
      "Staging",
      "--rollout",
      "10%",
    ]);
    expect(answer.command).toBe(answer.argv.join(" "));
    expect(answer.cwd).toBe(project);
    expect(answer.publishesWithoutApproval).toBe(true);
    expect(answer.warning).toBe(PUBLISH_WARNING);
    expect(answer.findings.find((f: any) => f.id === "android_key_matches").state).toBe("absent");
    expect(answer.findings.map((f: any) => f.id)).not.toContain("ios_key_matches");
    expect(answer.notes[0]).toBe(WRONG_APP_NOTE);
    expect(answer.projectKind).toBe("bare");
    expect(answer.warning).toMatch(/Run it from cwd/);
  });

  test("names the deployment the native key belongs to without returning the key", async () => {
    const androidKey = deploymentKey();
    bareProject(project, { androidKey });
    const routes = { "/v1/apps/Shop/deployments": { deployments: [{ name: "Staging", key: androidKey }] } };
    const response = await plan({ app: "Shop", deployment: "Staging", platform: "android", rollout: 10 }, routes);
    const match = response.result.structuredContent.findings.find((f: any) => f.id === "android_key_matches");
    expect(match).toEqual({ id: "android_key_matches", state: "found", detail: "The key matches the deployment Staging." });
    expect(response.result.structuredContent.notes).not.toContain(WRONG_APP_NOTE);
    expect(JSON.stringify(response)).not.toContain(androidKey);
  });

  test("never chooses a rollout: it is required, from 1 to 100", async () => {
    bareProject(project);
    const missing = await plan({ app: "Shop", deployment: "Staging", platform: "android" });
    expect(missing.result.content[0].text).toBe("Invalid arguments: rollout is required.");
    for (const rollout of [0, 101, 12.5, "10%"]) {
      expect((await plan({ app: "Shop", deployment: "Staging", platform: "android", rollout })).result.isError).toBe(true);
    }
  });

  test("refuses values the argv cannot carry, without composing anything", async () => {
    bareProject(project);
    for (const args of [
      { app: "-rf", deployment: "Staging" },
      { app: "Shop", deployment: "--description=x" },
      { app: "Shop", deployment: "Prod uction" },
      { app: "Shop; rm", deployment: "Staging" },
      { app: "Shop", deployment: "=Staging" },
    ]) {
      const response = await plan({ ...args, platform: "android", rollout: 10 });
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toMatch(/Do not compose the command yourself\.$/);
    }
    expect((await plan({ app: "Shop", deployment: "Staging", platform: "windows", rollout: 10 })).result.content[0].text).toBe(
      "Invalid arguments: platform must be one of ios, android."
    );
    expect((await plan({ app: "Shop", deployment: "Staging", platform: "ios", rollout: 10, mandatory: "yes" })).result.content[0].text).toBe(
      "Invalid arguments: mandatory must be true or false."
    );
  });

  test("refuses a deployment the app does not have, after one API call", async () => {
    bareProject(project);
    const h = harness({ env: { ...ENV, AETHER_MCP_PROJECT_DIRS: root }, routes: { "/v1/apps/Shop/deployments": deployments } });
    const response = await h.call("plan_release", { projectDir: project, app: "Shop", deployment: "QA", platform: "ios", rollout: 10 });
    expect(response.result.content[0].text).toBe("The app has no deployment with that name. list_apps shows the deployments of each app.");
    expect(h.calls).toHaveLength(1);
  });

  test("passes an API error through as a tool error", async () => {
    bareProject(project);
    const response = await plan(
      { app: "Shop", deployment: "Staging", platform: "ios", rollout: 10 },
      { "/v1/apps/Shop/deployments": () => jsonResponse(404, { code: "not_found" }) }
    );
    expect(response.result.isError).toBe(true);
    expect(response.result.content[0].text).toMatch(/^App or deployment not found/);
  });

  test("kind release needs an exact targetBinaryVersion and a contained bundle folder", async () => {
    bareProject(project, { extra: { "dist/main.jsbundle": "bundle", "dist/assets/icon.png": "png" } });
    const base = { app: "Shop", deployment: "Production", platform: "ios", rollout: 20, kind: "release" };
    expect((await plan({ ...base, contentsPath: "dist" })).result.content[0].text).toMatch(/needs targetBinaryVersion/);
    expect((await plan({ ...base, targetBinaryVersion: "1.4.x", contentsPath: "dist" })).result.content[0].text).toBe(
      "targetBinaryVersion must be an exact version such as 1.4.0, not a range."
    );
    expect((await plan({ ...base, targetBinaryVersion: "1.4.0" })).result.content[0].text).toMatch(/needs contentsPath/);
    const ok = await plan({ ...base, targetBinaryVersion: "1.4.0", contentsPath: "dist" });
    expect(ok.result.structuredContent.argv).toEqual([
      "npx",
      "-y",
      `@aetherpush/cli@${CLI_PIN}`,
      "release",
      "Shop",
      "dist",
      "1.4.0",
      "--deploymentName",
      "Production",
      "--rollout",
      "20%",
    ]);
  });

  test("contentsPath must stay inside projectDir and hold a bundle and no secret", async () => {
    const outside = tempRoot("aether-mcp-outside-");
    try {
      bareProject(project, {
        extra: {
          "dist/main.jsbundle": "bundle",
          "empty/readme.txt": "x",
          "leaky/main.jsbundle": "bundle",
          "leaky/.env": "X=1",
          "signed/main.jsbundle": "bundle",
          "signed/keys/upload.keystore": "x",
          "deep/main.jsbundle": "bundle",
          "deep/a/b/c/d/e/f/g/h/i/j.txt": "x",
        },
      });
      writeFiles(outside.root, { "main.jsbundle": "bundle" });
      symlinkSync(outside.root, path.join(project, "linked"));
      mkdirSync(path.join(project, "dist", "node_modules"));
      const base = { app: "Shop", deployment: "Production", platform: "ios", rollout: 20, kind: "release", targetBinaryVersion: "1.4.0" };
      for (const contentsPath of ["dist", "empty", "leaky", "signed", "deep", "linked", "../shop/dist", "./dist", "/tmp", "dist/", ".", "a b"]) {
        const response = await plan({ ...base, contentsPath });
        expect([contentsPath, response.result.isError]).toEqual([contentsPath, true]);
      }
    } finally {
      outside.cleanUp();
    }
  });

  test("contentsPath belongs to kind release only", async () => {
    bareProject(project, { extra: { "dist/main.jsbundle": "bundle" } });
    const response = await plan({ app: "Shop", deployment: "Staging", platform: "ios", rollout: 10, contentsPath: "dist" });
    expect(response.result.content[0].text).toBe('contentsPath applies to kind "release" only.');
  });

  test("an Expo project gets no release-react command, only the reason and the warning", async () => {
    expoProject(project, { iosDeploymentKey: deploymentKey(), androidDeploymentKey: deploymentKey() });
    const response = await plan({ app: "Shop", deployment: "Staging", platform: "ios", rollout: 10 });
    const answer = response.result.structuredContent;
    expect(answer.argv).toBeNull();
    expect(answer.command).toBeNull();
    expect(answer.warning).toBe(PUBLISH_WARNING);
    expect(answer.projectKind).toBe("expo");
    expect(answer.notes.join(" ")).toMatch(/no release-react path for Expo projects.*Do not compose the command yourself\.$/);
  });

  test("an Expo project can still upload a bundle it built", async () => {
    expoProject(project, { iosDeploymentKey: deploymentKey(), androidDeploymentKey: deploymentKey() }, { "dist/index.android.bundle": "b" });
    const response = await plan({
      app: "Shop",
      deployment: "Staging",
      platform: "android",
      rollout: 10,
      kind: "release",
      targetBinaryVersion: "1.0.0",
      contentsPath: "dist",
    });
    expect(response.result.structuredContent.argv.slice(3, 7)).toEqual(["release", "Shop", "dist", "1.0.0"]);
  });

  test("the bundle in contentsPath must be the platform's", async () => {
    bareProject(project, { extra: { "ios-only/main.jsbundle": "b" } });
    const base = { app: "Shop", deployment: "Production", rollout: 20, kind: "release", targetBinaryVersion: "1.4.0", contentsPath: "ios-only" };
    expect((await plan({ ...base, platform: "android" })).result.isError).toBe(true);
    expect((await plan({ ...base, platform: "ios" })).result.isError).toBe(false);
  });
});
