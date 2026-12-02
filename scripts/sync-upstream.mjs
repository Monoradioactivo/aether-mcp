#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PINS_PATH = `${ROOT}scripts/upstream-pins.json`;
const MANIFEST_PATH = `${ROOT}package.json`;
const GENERATED_PATH = `${ROOT}src/upstream.generated.ts`;
const NATIVE_NAMES_URL = new URL("../dist/native-names.js", import.meta.url);

export const CLI_PACKAGE = "@aetherpush/cli";
export const CLI_REPOSITORY = "Monoradioactivo/aether-cli";
export const TEMPLATE_FILES = ["gitlab-ci.yml", "circleci-config.yml", "Jenkinsfile", "bitrise.yml"];
export const ACTION_INPUTS = ["access-key", "app-name", "command", "platform", "deployment-name", "rollout"];
export const UPSTREAMS = ["action", "sdk", "plugin"];
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
const TAG = /^v\d+\.\d+\.\d+$/;
const COMMIT = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const FETCH_ATTEMPTS = 4;
const BACKOFF_MS = 2_000;

export function rawUrl(repository, commit, path) {
  return `https://raw.githubusercontent.com/${repository}/${commit}/${path}`;
}

export function cliPin(manifest) {
  const version = manifest.devDependencies?.[CLI_PACKAGE];
  if (typeof version !== "string" || !EXACT_VERSION.test(version)) {
    throw new Error(`package.json must pin ${CLI_PACKAGE} to an exact version in devDependencies.`);
  }
  return version;
}

export function validatePins(pins) {
  const errors = [];
  for (const name of ["cli", ...UPSTREAMS]) {
    const entry = pins[name];
    if (!entry || typeof entry !== "object") {
      errors.push(`${name} is missing from upstream-pins.json`);
      continue;
    }
    if (!REPOSITORY.test(entry.repository ?? "")) errors.push(`${name}.repository is not owner/name`);
    if (name !== "cli" && !TAG.test(entry.tag ?? "")) errors.push(`${name}.tag is not vX.Y.Z`);
    if (!COMMIT.test(entry.commit ?? "")) errors.push(`${name}.commit is not a 40-character sha`);
  }
  if (pins.cli && pins.cli.repository !== CLI_REPOSITORY) errors.push(`cli.repository must be ${CLI_REPOSITORY}`);
  return errors;
}

export function pinnedUpstream(pins, cliVersion) {
  const upstream = { cli: { repository: pins.cli.repository, tag: `v${cliVersion}`, version: cliVersion, commit: pins.cli.commit } };
  for (const name of UPSTREAMS) {
    const { repository, tag, commit, package: packageName } = pins[name];
    upstream[name] = { repository, tag, version: tag.slice(1), commit, ...(packageName ? { package: packageName } : {}) };
  }
  return upstream;
}

export function parseLsRemote(output, tag) {
  let direct = null;
  let peeled = null;
  for (const line of output.split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (ref === `refs/tags/${tag}^{}`) peeled = sha;
    if (ref === `refs/tags/${tag}`) direct = sha;
  }
  const commit = peeled ?? direct;
  if (!commit || !COMMIT.test(commit)) {
    throw new Error(`tag ${tag} was not found`);
  }
  return commit;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DEADLINE = Date.now() + 5 * 60_000;

class DeadlineError extends Error {}

function checkDeadline() {
  if (Date.now() > DEADLINE) throw new DeadlineError("GitHub did not answer within five minutes; run the check again.");
}

async function lsRemote(repository, tag, backoffMs = BACKOFF_MS) {
  let output;
  for (let attempt = 1; ; attempt += 1) {
    checkDeadline();
    try {
      output = execFileSync("git", ["ls-remote", `https://github.com/${repository}.git`, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], {
        encoding: "utf8",
        timeout: 30_000,
      });
      break;
    } catch (error) {
      if (attempt >= FETCH_ATTEMPTS) throw error;
      await wait(backoffMs * attempt);
    }
  }
  return parseLsRemote(output, tag);
}

async function fetchText(url, fetchImpl, backoffMs) {
  let lastError;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
    checkDeadline();
    try {
      const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(20_000) });
      if (response.status === 404) throw Object.assign(new Error(`${url} answered 404`), { permanent: true });
      if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      return await response.text();
    } catch (error) {
      lastError = error;
      if (error.permanent) break;
      if (attempt < FETCH_ATTEMPTS) await wait(backoffMs * attempt);
    }
  }
  throw lastError;
}

export function actionInputs(actionYml) {
  const inputs = new Set();
  let inside = false;
  for (const line of actionYml.split("\n")) {
    if (/^inputs:\s*$/.test(line)) {
      inside = true;
      continue;
    }
    if (inside && /^\S/.test(line)) break;
    const match = inside ? /^ {2}([a-z0-9-]+):\s*$/.exec(line) : null;
    if (match) inputs.add(match[1]);
  }
  return inputs;
}

export function buildWorkflow(action, actionYml) {
  const available = actionInputs(actionYml);
  const missing = ACTION_INPUTS.filter((name) => !available.has(name));
  if (missing.length > 0) {
    throw new Error(`action.yml at ${action.tag} has no input ${missing.join(", ")}`);
  }
  return [
    "name: Aether OTA release",
    "",
    "on:",
    "  push:",
    "    branches: [main]",
    "",
    "permissions:",
    "  contents: read",
    "",
    "jobs:",
    "  release:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@v4",
    "      - uses: actions/setup-node@v4",
    "        with:",
    "          node-version: 22",
    "      - run: npm ci",
    `      - uses: ${action.repository}@${action.commit} # ${action.tag}`,
    "        with:",
    "          access-key: ${{ secrets.AETHER_ACCESS_KEY }}",
    "          app-name: MyApp-Android",
    "          command: release-react",
    "          platform: android",
    "          deployment-name: Staging",
    '          rollout: "100%"',
    "",
  ].join("\n");
}

export function checkSources(checks, upstream, sources) {
  const errors = [];
  for (const check of checks) {
    const text = sources.get(`${check.upstream}:${check.path}`);
    const label = `${upstream[check.upstream].repository}@${upstream[check.upstream].tag} ${check.path}`;
    if (typeof text !== "string") {
      errors.push(`${label} could not be read`);
      continue;
    }
    for (const needle of check.needles) {
      if (!text.includes(needle)) errors.push(`${label} no longer contains ${JSON.stringify(needle)}`);
    }
  }
  return errors;
}

export function checkCliTemplates(templates, cliVersion) {
  const errors = [];
  for (const [name, text] of Object.entries(templates)) {
    if (!text.includes(cliVersion)) errors.push(`examples/ci/${name} at v${cliVersion} does not name CLI ${cliVersion}`);
  }
  return errors;
}

export function renderModule(upstream, templates, workflow) {
  const lines = [
    `export const UPSTREAM = ${JSON.stringify(upstream, null, 2)} as const;`,
    "",
    "export const CI_TEMPLATES = {",
    ...TEMPLATE_FILES.map((name) => `  ${JSON.stringify(name)}: ${JSON.stringify(templates[name])},`),
    "} as const;",
    "",
    `export const GITHUB_ACTIONS_WORKFLOW = ${JSON.stringify(workflow)};`,
    "",
  ];
  return lines.join("\n");
}

export async function collect({ upstream, checks, fetchImpl, backoffMs = BACKOFF_MS }) {
  const get = (url) => fetchText(url, fetchImpl, backoffMs);
  const templates = {};
  for (const name of TEMPLATE_FILES) {
    templates[name] = await get(rawUrl(upstream.cli.repository, upstream.cli.commit, `examples/ci/${name}`));
  }
  const actionYml = await get(rawUrl(upstream.action.repository, upstream.action.commit, "action.yml"));
  const sources = new Map();
  for (const check of checks) {
    const pin = upstream[check.upstream];
    try {
      sources.set(`${check.upstream}:${check.path}`, await get(rawUrl(pin.repository, pin.commit, check.path)));
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      sources.set(`${check.upstream}:${check.path}`, null);
    }
  }
  const errors = [...checkSources(checks, upstream, sources), ...checkCliTemplates(templates, upstream.cli.version)];
  return { module: renderModule(upstream, templates, buildWorkflow(upstream.action, actionYml)), errors };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

async function main(mode) {
  const pins = readJson(PINS_PATH);
  const pinErrors = validatePins(pins);
  if (pinErrors.length > 0) throw new Error(pinErrors.join("\n"));
  const cliVersion = cliPin(readJson(MANIFEST_PATH));
  const checks = await import(NATIVE_NAMES_URL).then(
    (names) => names.UPSTREAM_SOURCE_CHECKS,
    () => null
  );
  if (!Array.isArray(checks)) throw new Error("dist/native-names.js is missing; run npm run build first.");
  const resolved = { cli: await lsRemote(pins.cli.repository, `v${cliVersion}`) };
  for (const name of UPSTREAMS) resolved[name] = await lsRemote(pins[name].repository, pins[name].tag);
  const errors = [];
  if (mode === "--write") {
    for (const [name, commit] of Object.entries(resolved)) pins[name].commit = commit;
    writeFileSync(PINS_PATH, `${JSON.stringify(pins, null, 2)}\n`);
  } else {
    for (const [name, commit] of Object.entries(resolved)) {
      if (pins[name].commit !== commit) {
        const tag = name === "cli" ? `v${cliVersion}` : pins[name].tag;
        errors.push(`${name} ${tag} now points at ${commit}, not the pinned ${pins[name].commit}; run node scripts/sync-upstream.mjs --write`);
      }
    }
  }
  const collected = await collect({ upstream: pinnedUpstream(pins, cliVersion), checks, fetchImpl: fetch });
  errors.push(...collected.errors);
  if (mode === "--write") {
    writeFileSync(GENERATED_PATH, collected.module);
  } else if (readFileSync(GENERATED_PATH, "utf8") !== collected.module) {
    errors.push("src/upstream.generated.ts differs from the pinned upstream sources; run node scripts/sync-upstream.mjs --write");
  }
  if (errors.length > 0) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(mode === "--write" ? "src/upstream.generated.ts written from the pinned upstream sources\n" : "upstream copies match their pins\n");
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const mode = process.argv[2];
  if (mode !== "--check" && mode !== "--write") {
    process.stderr.write("usage: node scripts/sync-upstream.mjs --check|--write\n");
    process.exit(2);
  }
  main(mode).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}
