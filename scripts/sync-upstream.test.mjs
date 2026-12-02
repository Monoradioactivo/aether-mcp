import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ACTION_INPUTS,
  actionInputs,
  buildWorkflow,
  checkCliTemplates,
  checkSources,
  cliPin,
  collect,
  parseLsRemote,
  pinnedUpstream,
  rawUrl,
  renderModule,
  TEMPLATE_FILES,
  validatePins,
} from "./sync-upstream.mjs";

const SHA = (digit) => digit.repeat(40);
const PINS = {
  cli: { repository: "Monoradioactivo/aether-cli", commit: SHA("a") },
  action: { repository: "Monoradioactivo/aetherpush-deploy-action", tag: "v0.7.4", commit: SHA("b") },
  sdk: { repository: "Monoradioactivo/aetherpush-sdk", tag: "v1.3.3", commit: SHA("c"), package: "@aetherpush/react-native-code-push" },
  plugin: { repository: "Monoradioactivo/aether-expo-plugin", tag: "v1.0.2", commit: SHA("d"), package: "@aetherpush/expo-code-push-plugin" },
};
const ACTION_YML = `name: x\ninputs:\n${ACTION_INPUTS.map((name) => `  ${name}:\n    required: false\n`).join("")}runs:\n  using: composite\n`;

test("the CLI pin is the exact devDependency", () => {
  assert.equal(cliPin({ devDependencies: { "@aetherpush/cli": "0.15.0" } }), "0.15.0");
  for (const version of ["^0.15.0", "0.15", "latest", undefined]) {
    assert.throws(() => cliPin({ devDependencies: { "@aetherpush/cli": version } }));
  }
});

test("pins need a repository, a tag and a full sha", () => {
  assert.deepEqual(validatePins(PINS), []);
  const broken = { ...PINS, sdk: { ...PINS.sdk, tag: "1.3.3", commit: "abc" }, cli: { repository: "x/y", commit: SHA("a") } };
  assert.deepEqual(validatePins(broken), ["sdk.tag is not vX.Y.Z", "sdk.commit is not a 40-character sha", "cli.repository must be Monoradioactivo/aether-cli"]);
});

test("ls-remote prefers the peeled commit of an annotated tag", () => {
  const output = `${SHA("1")}\trefs/tags/v1.0.0\n${SHA("2")}\trefs/tags/v1.0.0^{}\n`;
  assert.equal(parseLsRemote(output, "v1.0.0"), SHA("2"));
  assert.equal(parseLsRemote(`${SHA("1")}\trefs/tags/v1.0.0\n`, "v1.0.0"), SHA("1"));
  assert.throws(() => parseLsRemote("", "v1.0.0"));
});

test("the workflow pins the action by commit and uses only inputs action.yml declares", () => {
  assert.deepEqual([...actionInputs(ACTION_YML)], ACTION_INPUTS);
  const upstream = pinnedUpstream(PINS, "0.15.0");
  const workflow = buildWorkflow(upstream.action, ACTION_YML);
  assert.match(workflow, new RegExp(`uses: Monoradioactivo/aetherpush-deploy-action@${SHA("b")} # v0.7.4`));
  assert.throws(() => buildWorkflow(upstream.action, ACTION_YML.replace("  rollout:\n", "")), /no input rollout/);
});

test("source checks name each missing needle", () => {
  const upstream = pinnedUpstream(PINS, "0.15.0");
  const checks = [{ upstream: "sdk", path: "a.m", needles: ["CodePushDeploymentKey", "AetherDeploymentKey"] }, { upstream: "plugin", path: "b.ts", needles: [] }];
  const sources = new Map([["sdk:a.m", "CodePushDeploymentKey"], ["plugin:b.ts", null]]);
  assert.deepEqual(checkSources(checks, upstream, sources), [
    'Monoradioactivo/aetherpush-sdk@v1.3.3 a.m no longer contains "AetherDeploymentKey"',
    "Monoradioactivo/aether-expo-plugin@v1.0.2 b.ts could not be read",
  ]);
  assert.deepEqual(checkCliTemplates({ "gitlab-ci.yml": 'V: "0.14.0"' }, "0.15.0"), ["examples/ci/gitlab-ci.yml at v0.15.0 does not name CLI 0.15.0"]);
});

test("collect fetches by commit and renders a stable module", async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    const body = url.endsWith("action.yml") ? ACTION_YML : `pinned 0.15.0 ${url}`;
    return new Response(body, { status: 200 });
  };
  const upstream = pinnedUpstream(PINS, "0.15.0");
  const checks = [{ upstream: "sdk", path: "ios/x.m", needles: ["pinned"] }];
  const first = await collect({ upstream, checks, fetchImpl, backoffMs: 0 });
  const second = await collect({ upstream, checks, fetchImpl, backoffMs: 0 });
  assert.deepEqual(first.errors, []);
  assert.equal(first.module, second.module);
  assert.ok(requested.includes(rawUrl("Monoradioactivo/aether-cli", SHA("a"), "examples/ci/gitlab-ci.yml")));
  assert.ok(requested.every((url) => /\/[0-9a-f]{40}\//.test(url)));
  for (const name of TEMPLATE_FILES) assert.ok(first.module.includes(JSON.stringify(name)));
});

test("a 404 is not retried, other failures are", async () => {
  let calls = 0;
  const notFound = async () => {
    calls += 1;
    return new Response("", { status: 404 });
  };
  await assert.rejects(collect({ upstream: pinnedUpstream(PINS, "0.15.0"), checks: [], fetchImpl: notFound, backoffMs: 0 }), /404/);
  assert.equal(calls, 1);
  calls = 0;
  const flaky = async (url) => {
    calls += 1;
    if (calls === 1) return new Response("", { status: 503 });
    return new Response(url.endsWith("action.yml") ? ACTION_YML : "0.15.0", { status: 200 });
  };
  const result = await collect({ upstream: pinnedUpstream(PINS, "0.15.0"), checks: [], fetchImpl: flaky, backoffMs: 0 });
  assert.deepEqual(result.errors, []);
});
test("the rendered module is plain TypeScript with no comment", () => {
  const module = renderModule(pinnedUpstream(PINS, "0.15.0"), Object.fromEntries(TEMPLATE_FILES.map((name) => [name, `t ${name}`])), "w");
  assert.ok(module.startsWith("export const UPSTREAM = "));
  assert.ok(!module.includes("//"));
  assert.ok(module.includes('export const GITHUB_ACTIONS_WORKFLOW = "w";'));
});
