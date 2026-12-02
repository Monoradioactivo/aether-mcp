import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_API_URL } from "../src/config";

const root = join(__dirname, "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const releaseConfig = JSON.parse(readFileSync(join(root, "release-please-config.json"), "utf8"));
const readme = readFileSync(join(root, "README.md"), "utf8");
const registryManifest = JSON.parse(readFileSync(join(root, "server.json"), "utf8"));
const REGISTRY_DESCRIPTION_MAX = 100;
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const DISCOVER = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: META } })}\n`;
const SPAWN_TIMEOUT_MS = 20_000;
const PIN = /@aetherpush\/mcp@(\d+\.\d+\.\d+)/g;
const MARKED_BLOCK = /<!-- x-release-please-start-version -->[\s\S]*?<!-- x-release-please-end -->/g;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runNode(args: string[], cwd: string, input: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { PATH: process.env.PATH, AETHER_MCP_API_KEY: "aether_sk_live_packageTest0", AETHER_MCP_API_URL: "http://127.0.0.1:9" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

function discoverAnswer(result: RunResult): { version: string } {
  expect(result.code).toBe(0);
  const lines = result.stdout.trimEnd().split("\n");
  expect(lines).toHaveLength(1);
  const message = JSON.parse(lines[0]);
  expect(message.jsonrpc).toBe("2.0");
  expect(message.id).toBe(1);
  return message.result._meta["io.modelcontextprotocol/serverInfo"];
}

describe("the published package", () => {
  it("is @aetherpush/mcp and names this repository, which npm provenance checks", () => {
    expect(manifest.name).toBe("@aetherpush/mcp");
    expect(manifest.repository).toEqual({
      type: "git",
      url: "git+https://github.com/Monoradioactivo/aether-mcp.git",
    });
  });

  it("ships only the build output, the README and the license", () => {
    expect(manifest.files).toEqual(["dist/", "README.md", "LICENSE"]);
  });

  it("starts its version line at 0.1.0", () => {
    expect(releaseConfig["initial-version"]).toBe("0.1.0");
  });

  it("ships the server from 0.2.0 on, since 0.1.0 is the placeholder", () => {
    const [major, minor] = manifest.version.split(".").map(Number);
    expect(manifest.version === "0.1.0" || major > 0 || minor >= 2).toBe(true);
  });

  it("has one library entry beside the binary, plus package.json, which aether mcp resolves", () => {
    expect(manifest.main).toBe("dist/index.js");
    expect(manifest.types).toBe("dist/index.d.ts");
    expect(manifest.exports).toEqual({
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./package.json": "./package.json",
    });
  });

  it("installs nothing else and runs no install script, because the Aether CLI depends on it", () => {
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.optionalDependencies).toBeUndefined();
    expect(manifest.peerDependencies).toBeUndefined();
    for (const hook of ["preinstall", "install", "postinstall"]) {
      expect(manifest.scripts?.[hook]).toBeUndefined();
    }
    expect(manifest.engines).toEqual({ node: ">=22" });
  });

  it("stays CommonJS, so the Aether CLI can require the binary on every Node 22", () => {
    expect(manifest.type).toBeUndefined();
  });

  it("has one binary that the build produced, executable and with a shebang", () => {
    expect(Object.keys(manifest.bin)).toEqual(["aether-mcp"]);
    const binary = join(root, manifest.bin["aether-mcp"]);
    expect(() => accessSync(binary, constants.X_OK)).not.toThrow();
    expect(readFileSync(binary, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  it("names the current version in every README pin, which release-please keeps current", () => {
    const pins = [...readme.matchAll(PIN)].map((match) => match[1]);
    expect(pins.length).toBeGreaterThan(0);
    expect(new Set(pins)).toEqual(new Set([manifest.version]));
    expect(readme.replace(MARKED_BLOCK, "").match(PIN)).toBeNull();
    const extraFiles = releaseConfig.packages["."]["extra-files"];
    expect(extraFiles).toContainEqual({ type: "generic", path: "README.md" });
  });
});

describe("the MCP Registry manifest", () => {
  const [registryPackage] = registryManifest.packages;

  it("carries the name the Registry checks against mcpName in the published package.json", () => {
    expect(manifest.mcpName).toBe("io.github.Monoradioactivo/aether-mcp");
    expect(registryManifest.name).toBe(manifest.mcpName);
  });

  it("lists exactly this npm package as a stdio server", () => {
    expect(registryManifest.packages).toHaveLength(1);
    expect(registryPackage.registryType).toBe("npm");
    expect(registryPackage.registryBaseUrl).toBe("https://registry.npmjs.org");
    expect(registryPackage.identifier).toBe(manifest.name);
    expect(registryPackage.transport).toEqual({ type: "stdio" });
  });

  it("leaves both versions to the release job, since commit provenance refuses a release commit that edits them", () => {
    expect(registryManifest).not.toHaveProperty("version");
    expect(registryPackage).not.toHaveProperty("version");
    const extraFiles = releaseConfig.packages["."]["extra-files"];
    expect(extraFiles.map((entry: { path: string }) => entry.path)).not.toContain("server.json");
  });

  it("describes the server as the package does, within the Registry's length limit", () => {
    expect(registryManifest.description).toBe(manifest.description);
    expect(registryManifest.description.length).toBeLessThanOrEqual(REGISTRY_DESCRIPTION_MAX);
  });

  it("declares the three environment variables of the tool contract, the key as a required secret", () => {
    const variables = registryPackage.environmentVariables;
    expect(variables.map((variable: { name: string }) => variable.name)).toEqual([
      "AETHER_MCP_API_KEY",
      "AETHER_MCP_API_URL",
      "AETHER_MCP_PROJECT_DIRS",
    ]);
    expect(variables[0]).toMatchObject({ isRequired: true, isSecret: true });
    expect(variables[1]).not.toHaveProperty("isRequired");
    expect(variables[1].default).toBe(DEFAULT_API_URL);
    expect(variables[2]).not.toHaveProperty("isRequired");
    expect(variables[2]).not.toHaveProperty("default");
  });

  it("names this repository, as package.json does", () => {
    const repositoryUrl = manifest.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
    expect(registryManifest.repository).toEqual({ url: repositoryUrl, source: "github" });
  });
});

describe("the packed tarball", () => {
  let workDir: string;
  let unpacked: string;

  beforeAll(() => {
    workDir = realpathSync(mkdtempSync(join(tmpdir(), "aether-mcp-pack-")));
    execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", workDir], {
      cwd: root,
      stdio: "ignore",
      env: { ...process.env, NODE_OPTIONS: "" },
    });
    const tarballs = readdirSync(workDir).filter((name) => name.endsWith(".tgz"));
    expect(tarballs).toHaveLength(1);
    execFileSync("tar", ["-xzf", join(workDir, tarballs[0]), "-C", workDir]);
    unpacked = join(workDir, "package");
  }, 60_000);

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("keeps mcpName in the packed package.json, which is what the Registry reads from npm", () => {
    const packed = JSON.parse(readFileSync(join(unpacked, "package.json"), "utf8"));
    expect(packed.mcpName).toBe(registryManifest.name);
  });

  it(
    "answers server/discover from the unpacked bin, with no node_modules in reach",
    async () => {
      const bin = join(unpacked, manifest.bin["aether-mcp"]);
      const serverInfo = discoverAnswer(await runNode([bin], workDir, DISCOVER));
      expect(serverInfo.version).toBe(manifest.version);
    },
    SPAWN_TIMEOUT_MS
  );

  it(
    "serves when another program requires the bin with its own arguments rewritten, as aether mcp does",
    async () => {
      const script = [
        `const path = require("path");`,
        `const pkg = require(${JSON.stringify(join(unpacked, "package.json"))});`,
        `const bin = path.join(${JSON.stringify(unpacked)}, pkg.bin["aether-mcp"]);`,
        `process.argv = [process.argv[0], bin];`,
        `require(bin);`,
      ].join("\n");
      const serverInfo = discoverAnswer(await runNode(["-e", script, "cli.js", "mcp"], workDir, DISCOVER));
      expect(serverInfo.version).toBe(manifest.version);
    },
    SPAWN_TIMEOUT_MS
  );

  it("ships type declarations for the library entry", () => {
    expect(() => accessSync(join(unpacked, "dist", "index.d.ts"), constants.R_OK)).not.toThrow();
    expect(readFileSync(join(unpacked, "dist", "index.d.ts"), "utf8")).toContain("createHostDispatcher");
  });

  describe("installed as a dependency", () => {
    let consumer: string;

    beforeAll(() => {
      consumer = join(workDir, "consumer");
      execFileSync("mkdir", ["-p", join(consumer, "node_modules", "@aetherpush")]);
      execFileSync("cp", ["-R", unpacked, join(consumer, "node_modules", "@aetherpush", "mcp")]);
    });

    it(
      "loads the library entry without starting the stdio server or loading its modules",
      async () => {
        const script = [
          `const library = require(${JSON.stringify(manifest.name)});`,
          `const loaded = Object.keys(require.cache).map((file) => require("path").basename(file)).sort();`,
          `process.stdout.write(JSON.stringify({ exports: Object.keys(library).sort(), loaded, tools: library.TOOLS.map((tool) => tool.name) }));`,
        ].join("\n");
        const result = await runNode(["-e", script], consumer, "");
        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
        const report = JSON.parse(result.stdout);
        expect(report.exports).toEqual([
          "JSONRPC_ERRORS",
          "LEGACY_PROTOCOL_VERSION",
          "PACKAGE_VERSION",
          "PROTOCOL_VERSION",
          "REMOTE_INSTRUCTIONS",
          "TOOLS",
          "WRITE_TOOLS",
          "carriesModernVersion",
          "createHostDispatcher",
          "publicTool",
          "requiredScopeOf",
        ]);
        for (const stdioOnly of [
          "cli.js",
          "server.js",
          "config.js",
          "local-tools.js",
          "project-dirs.js",
          "project-files.js",
          "project-check.js",
          "release-plan.js",
        ]) {
          expect(report.loaded).not.toContain(stdioOnly);
        }
        expect(report.tools).toEqual([
          "list_apps",
          "get_live_release",
          "list_release_history",
          "get_release_health",
          "preview_rollback",
          "get_access",
        ]);
      },
      SPAWN_TIMEOUT_MS
    );

    it(
      "resolves package.json and refuses a deep path into dist",
      async () => {
        const script = [
          `const resolved = require.resolve(${JSON.stringify(`${manifest.name}/package.json`)});`,
          `let deep = "loaded";`,
          `try { require(${JSON.stringify(`${manifest.name}/dist/server`)}); } catch (error) { deep = error.code; }`,
          `process.stdout.write(JSON.stringify({ version: require(resolved).version, deep }));`,
        ].join("\n");
        const result = await runNode(["-e", script], consumer, "");
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ version: manifest.version, deep: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
      },
      SPAWN_TIMEOUT_MS
    );
  });
});
