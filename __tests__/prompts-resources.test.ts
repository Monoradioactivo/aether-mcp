import { KEY_PLACEHOLDERS } from "../src/native-names";
import { KEY_HANDLING_RULE } from "../src/prompts";
import { CI_TEMPLATES, GITHUB_ACTIONS_WORKFLOW, UPSTREAM } from "../src/upstream.generated";
import { harness, META } from "./helpers";

const INITIALIZE = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } };
const CI_URIS = ["aether://ci/gitlab-ci.yml", "aether://ci/circleci-config.yml", "aether://ci/Jenkinsfile", "aether://ci/bitrise.yml"];

async function modern(method: string, params: Record<string, unknown> = {}): Promise<any> {
  return (await harness().send({ jsonrpc: "2.0", id: 1, method, params: { _meta: META, ...params } }))[0];
}

describe("prompts", () => {
  test("prompts/list offers set_up_aether and set_up_ci with their arguments", async () => {
    const response = await modern("prompts/list");
    expect(response.result.cacheScope).toBe("public");
    expect(response.result.prompts).toEqual([
      {
        name: "set_up_aether",
        title: "Set up Aether in this project",
        description: expect.any(String),
        arguments: [
          { name: "project_type", description: "bare or expo", required: true },
          { name: "platforms", description: "ios, android or both (default both)", required: false },
        ],
      },
      {
        name: "set_up_ci",
        title: "Set up an Aether release in CI",
        description: expect.any(String),
        arguments: [{ name: "provider", description: "github-actions, gitlab, circleci, jenkins or bitrise", required: true }],
      },
    ]);
  });

  test("set_up_aether never asks for a key, and writes the placeholders check_project recognises", async () => {
    for (const projectType of ["bare", " Expo "]) {
      const response = await modern("prompts/get", { name: "set_up_aether", arguments: { project_type: projectType } });
      const text: string = response.result.messages[0].content.text;
      expect(response.result.messages[0].role).toBe("user");
      expect(text).toContain(KEY_HANDLING_RULE);
      expect(text).toContain(KEY_PLACEHOLDERS.ios);
      expect(text).toContain(KEY_PLACEHOLDERS.android);
      expect(text).toContain(`@aetherpush/react-native-code-push@${UPSTREAM.sdk.version}`);
    }
    expect(KEY_HANDLING_RULE).toBe(
      "Do not run any command that prints deployment keys, such as aether deployment ls <app> -k, and do not ask the user to paste a key into this conversation."
    );
  });

  test("set_up_aether covers only the platforms asked for in a bare app", async () => {
    const response = await modern("prompts/get", { name: "set_up_aether", arguments: { project_type: "bare", platforms: "android" } });
    const text: string = response.result.messages[0].content.text;
    expect(text).toContain("getJSBundleFile");
    expect(text).not.toContain("Podfile");
  });

  test("set_up_ci embeds the pinned template as a resource, or sends the GitHub Actions workflow as text", async () => {
    const gitlab = await modern("prompts/get", { name: "set_up_ci", arguments: { provider: "gitlab" } });
    expect(gitlab.result.messages[1].content).toEqual({
      type: "resource",
      resource: { uri: "aether://ci/gitlab-ci.yml", mimeType: "application/yaml", text: CI_TEMPLATES["gitlab-ci.yml"] },
    });
    expect(gitlab.result.messages[0].content.text).toContain(`${UPSTREAM.cli.repository} ${UPSTREAM.cli.tag}`);
    const actions = await modern("prompts/get", { name: "set_up_ci", arguments: { provider: "github-actions" } });
    expect(actions.result.messages).toHaveLength(1);
    expect(actions.result.messages[0].content.text).toContain(GITHUB_ACTIONS_WORKFLOW);
    expect(GITHUB_ACTIONS_WORKFLOW).toContain(`${UPSTREAM.action.repository}@${UPSTREAM.action.commit} # ${UPSTREAM.action.tag}`);
  });

  test("bad prompt names and arguments are invalid params", async () => {
    expect((await modern("prompts/get", { name: "run_release" })).error).toEqual({
      code: -32602,
      message: "Unknown prompt.",
      data: { name: "run_release" },
    });
    for (const args of [{}, { provider: "travis" }, { provider: "gitlab", extra: "x" }, { provider: 1 }, "gitlab"]) {
      const response = await modern("prompts/get", { name: "set_up_ci", arguments: args });
      expect(response.error.code).toBe(-32602);
      expect(response.error.message).toMatch(/^Invalid prompt arguments: /);
    }
  });
});

describe("resources", () => {
  test("resources/list names exactly the four CI templates", async () => {
    const response = await modern("resources/list");
    expect(response.result.resources.map((r: any) => r.uri)).toEqual(CI_URIS);
    expect((await modern("resources/templates/list")).result.resourceTemplates).toEqual([]);
  });

  test("resources/read returns the vendored template byte for byte, with the 2026-07-28 cache fields", async () => {
    for (const uri of CI_URIS) {
      const response = await modern("resources/read", { uri });
      const file = uri.replace("aether://ci/", "") as keyof typeof CI_TEMPLATES;
      expect(response.result.contents).toEqual([{ uri, mimeType: expect.any(String), text: CI_TEMPLATES[file] }]);
      expect(response.result.cacheScope).toBe("public");
      expect(typeof response.result.ttlMs).toBe("number");
    }
  });

  test("any other URI is not found, with no path resolution, under each revision's error code", async () => {
    for (const uri of ["aether://ci/../package.json", "aether://ci/GITLAB-CI.YML", "file:///etc/passwd", "aether://ci/gitlab-ci.yml?x", 7]) {
      const response = await modern("resources/read", { uri });
      expect(response.error.code).toBe(-32602);
      expect(response.error.message).toBe("Resource not found.");
    }
    const h = harness();
    await h.send(INITIALIZE);
    const [legacy] = await h.send({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "aether://ci/nope" } });
    expect(legacy.error.code).toBe(-32002);
  });

  test("every provider gets its template, named by URI in the text", async () => {
    for (const [provider, uri] of [
      ["gitlab", CI_URIS[0]],
      ["circleci", CI_URIS[1]],
      ["jenkins", CI_URIS[2]],
      ["bitrise", CI_URIS[3]],
    ]) {
      const response = await modern("prompts/get", { name: "set_up_ci", arguments: { provider } });
      expect(response.result.messages[0].content.text).toContain(uri);
      expect(response.result.messages[1].content.resource.uri).toBe(uri);
    }
  });

  test("the 2025-11-25 era answers the same methods without the 2026-07-28 fields", async () => {
    const h = harness();
    await h.send(INITIALIZE);
    const [prompts] = await h.send({ jsonrpc: "2.0", id: 1, method: "prompts/list" });
    expect(Object.keys(prompts.result)).toEqual(["prompts"]);
    const [read] = await h.send({ jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: CI_URIS[2] } });
    expect(Object.keys(read.result)).toEqual(["contents"]);
    const [get] = await h.send({ jsonrpc: "2.0", id: 3, method: "prompts/get", params: { name: "set_up_ci", arguments: { provider: "jenkins" } } });
    expect(get.result.messages[1].content.resource.uri).toBe("aether://ci/Jenkinsfile");
  });
});
