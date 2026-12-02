# @aetherpush/mcp

A read-only [Model Context Protocol](https://modelcontextprotocol.io) server for [Aether](https://aetherpush.com), over-the-air updates for React Native apps. It runs on stdin and stdout, so an AI agent can look up your apps and releases, check a project's Aether setup and plan a release command for you to run. None of its tools changes anything.

The server is in beta. It speaks protocol revision 2026-07-28, and revision 2025-11-25 for clients that open with the `initialize` handshake, such as Claude Desktop and Cursor. Within one server process, once a client has sent a 2026-07-28 request, the server refuses `initialize` with the revision it supports, so a client that probes for 2026-07-28 and then falls back to `initialize` in that process stays on 2026-07-28.

## Setup

You need Node.js 22 or later and an Aether API key. Create the key in the dashboard under API Keys and leave only the `read` scope ticked.

Add the server to your client's user-level configuration, never to a project file that gets committed. With Claude Code:

<!-- x-release-please-start-version -->

```sh
claude mcp add --scope user aether -e AETHER_MCP_API_KEY=aether_sk_live_… -- npx -y @aetherpush/mcp@0.5.0
```

That command leaves the key in your shell history. Other clients take the same command in their `mcpServers` configuration file, which keeps it out of the history:

```json
{
  "mcpServers": {
    "aether": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@aetherpush/mcp@0.5.0"],
      "env": { "AETHER_MCP_API_KEY": "aether_sk_live_…" }
    }
  }
}
```

<!-- x-release-please-end -->

Pin an exact version, as above. npx then runs that version even when another copy of the package is installed globally or in the project, and an upgrade reaches your agent only when you change the number. `npm view @aetherpush/mcp version` prints the newest. Do not use a range such as `@0` or leave the version out: npx runs any installed copy that satisfies the range, and that copy may be older than the one you meant.

The Aether CLI runs the same server as `aether mcp`, at the version of this package it pins. A client set up with `npx -y @aetherpush/cli@<version> mcp` keeps working; new setups should use this package, which installs nothing else.

## Versions

This package follows semantic versioning, and it is on 0.x while the server is in beta.

- Only a new major version removes, renames or changes an existing tool name, input, output field, prompt name, prompt argument, resource URI, one of the three environment variables below, or one of the two protocol revisions. For an output field, a change includes a new type, becoming nullable, and a new value in a field whose `outputSchema` lists its values (`outcome`, `kind` in a metric, and `state` in a finding).
- New tools, prompts, resources, new optional inputs and new output fields can arrive in a 0.y minor release.
- A finding's `id`, the project `kind` and `projectKind`, and every `detail`, `notes` and `warning` sentence in `check_project` and `plan_release` can gain values or change in any release; their `outputSchema` types them as plain strings for that reason. So can the text of the two prompts.
- The CLI version in `plan_release` commands, the CI templates and the versions `set_up_aether` installs follow the versions this package pins, and can move in any release.
- `releaseMethod` and a halt's `kind` pass on text the Aether server decides. When the server adds a value, every version of this package passes it on.
- `scopes` and `scopesBeyondRead` in `get_access` pass on scope names the server decides: up to 20, each starting with a letter, at most 40 letters, digits and `_ . : -`. Any other answer makes `get_access` return a tool error.
- `refusal.code` and `warnings` in `preview_rollback` come from this package's copy of the server's rollback rules. They can gain values in any release, so an older version does not know a refusal the server added after it.
- `warnings`, `notChecked` and `writeTools.reason` in `get_access` are sentences for people and models. They can change, and gain or lose entries, in any release.
- The library entry (see Library entry) is an API for programs that host these tools themselves, such as the Aether server. It can change in any 0.y minor release, so a change to it is released as a minor, never as a major. The tools it serves follow the rules above, the same as over stdio.
- The first version that carries the server is 0.2.0. Version 0.1.0 was a placeholder that only printed a notice; do not use it.

Every tool in this version is read-only. The README of each version lists the tools, prompts and resources that version offers.

## Tools

Each tool returns its answer twice: as `structuredContent`, matching the tool's `outputSchema`, and as the same JSON in a text block. Every answer carries a `notice` field that marks which fields hold text written by people (see Security notes).

| Tool | Inputs | Answers |
|---|---|---|
| `list_apps` | none | The apps the key can read and their deployment names |
| `get_live_release` | `app`, optional `deployment` | The live release on each deployment, or on the one named |
| `list_release_history` | `app`, `deployment`, optional `limit` | Recent releases of one deployment, newest first |
| `get_release_health` | `app`, `deployment` | Install counts per release and per store binary, plus recent automatic halts and warnings |
| `preview_rollback` | `app`, `deployment`, optional `targetRelease` | What a rollback would do. It never runs one |
| `get_access` | none | What the API key can do: its scopes, its expiry and whether its release changes need an approval |
| `check_project` | `projectDir`, optional `iosApp` and `androidApp` | Findings about a project's Aether setup. Listed only when `AETHER_MCP_PROJECT_DIRS` is set |
| `plan_release` | `projectDir`, `app`, `deployment`, `platform`, `rollout`, optional `mandatory`, `kind`, `targetBinaryVersion` and `contentsPath` | The exact CLI command that releases the project, for you to run. Listed only when `AETHER_MCP_PROJECT_DIRS` is set |

`app` and `deployment` are names, 1 to 255 characters.

A release, wherever a tool returns one, has `label`, `appVersion`, `description`, `uploadedAt`, `rolloutPercent`, `isMandatory`, `isDisabled`, `isAutoHalted` (`null` when the server does not say) and `releaseMethod` (`Upload`, `Promote` or `Rollback`, as the server writes them).

### list_apps

Returns `apps` (each with `name` and `deployments`), `totalApps`, `truncated` and `sharedAppsOmitted`. It lists at most 50 apps with at most 20 deployments each, and keeps the answer under 4,096 bytes, setting `truncated` when it had to leave apps out. An app shared with you whose name clashes with one of your own is listed by the server under its owner's address; this tool leaves those out and counts them in `sharedAppsOmitted`.

### get_live_release

Returns `app`, `deployments` (each with `name` and `liveRelease`, which is `null` when nothing is released), `totalDeployments` and `truncated`. Without `deployment` it covers at most 20 deployments within 4,096 bytes, with release descriptions cut to 120 characters. With `deployment` it returns that one, with the description up to 200 characters.

### list_release_history

Returns `app`, `deployment`, `totalReleases`, `releases` and `truncated`. `limit` is 1 to 20 and defaults to 10. The answer stays under 8,192 bytes, with descriptions cut to 120 characters; `truncated` says whether releases were dropped to fit. It reads the newest releases in one API call, whatever the length of the history. A server older than 3.21.0 ignores that request and sends the whole history without stating its order. The tool discards that answer, reads the history again in pages, in one or two more calls, and refuses a deployment with more than 500 releases with a tool error that points at the dashboard or `aether deployment history`.

### get_release_health

Returns `app`, `deployment`, `metrics`, `metricsTruncated` and `halts`. Each metric has `label`, `kind` (`release` for an over-the-air release, `binary` for devices still on a store binary, labelled by app version), `active`, `downloaded`, `installed` and `failed`. It keeps at most 20 labels, the five newest app versions among them, newest first. `halts` holds up to 10 recent automatic halts and warnings, each with `kind`, `label`, `occurredAt`, `servedDevices`, `failedDevices` and `isActive`.

### preview_rollback

Returns `app`, `deployment`, `executed` (always `false`), `outcome` (`would_roll_back` or `would_be_refused`), `refusal` (a `code` and a `reason` when refused), `currentRelease`, `targetRelease`, `newRelease`, `warnings`, `notChecked` and `rulesSource`. Without `targetRelease` it previews a rollback to the release before the current one. The rules are a copy of the server's, so the server stays authoritative: `notChecked` lists what the preview cannot know, and a real rollback can still be refused. Run the rollback itself from the dashboard or the CLI.

It reads the history in one API call. A `targetRelease` older than the newest 100 releases takes one or two more; when those do not reach it, the tool says it could not locate the release rather than that the release does not exist. On a server older than 3.21.0 it reads the history as `list_release_history` does there.

### get_access

Returns `available`, `scopes`, `scopesBeyondRead`, `grantsRead`, `grantsDeploy`, `expiresAt` (`null` when the key never expires), `approvalRequired` (`null` when the server does not say), `writeTools`, `warnings` and `notChecked`. It never returns the key's value, id, name or prefix.

- `grantsRead` is `true` for `read`, and for `deploy` and `apps`, which also grant it on the server. `grantsDeploy` is `true` for `deploy` alone. Each is `null` when only a scope this version does not know could grant it.
- `writeTools` has `offered` (whether this version has tools that change releases, `false` today), `meetsRequirements` (whether the key has the `deploy` scope and requires approval, which such tools will need; `null` when that is unknown) and `reason`. `meetsRequirements: false` does not mean the key cannot change releases: through the CLI or the API a key with `deploy` can change them and a key with `apps` can delete them, and `warnings` says so.
- `warnings` names scopes beyond `read`, a key that does not grant `read`, and an expiry within 14 days.
- On a server older than 3.21.0, `available` is `false`, the fields about the key are `null` and `warnings` says the information is unavailable.

### check_project

Returns `projectDir`, `kind` (`bare`, `expo` or `unknown`) and `findings`. Each finding has an `id`, a `state` (`found`, `absent` or `not_determined`) and a `detail` sentence. A finding that this check cannot prove either way is `not_determined`, never `absent`.

The findings cover the SDK in `package.json` and under `node_modules`, React Native 0.76 or newer, a leftover `react-native-code-push`, the `CodePush(App)` wrapper, the iOS and Android deployment keys and server URLs (the `CodePush*` names and their `Aether*` aliases), the `bundleURL` and `getJSBundleFile` wiring, `codepush.gradle`, the Expo plugin's two keys, an enabled `expo-updates`, which deployment each native key belongs to, and key-shaped Aether API keys or MCP tokens in project files.

- The answer never quotes a project file. Deployment keys are compared in memory and dropped; they are never returned, logged or sent to the API.
- With `iosApp` or `androidApp`, it reads that app's deployments once and names the deployment the key belongs to. A role that cannot read deployment keys, such as Viewer, gets "cannot compare".
- `app.config.js` and `app.config.ts` are code, so they are never run; their findings are `not_determined`. Values set by build settings, `.xcconfig` files, `resValue`, product flavors, `build.gradle.kts` or a `deploymentKey` in JavaScript are `not_determined` too.
- Key-shaped strings are reported by where the file sits, such as `.env` or "an Info.plist under ios/", never by their value. A file name other than a common `.env` name is not repeated.
- In an Expo project that has `ios/` and `android/` but no Aether plugin entry in `app.json`, `kind` is `unknown`: the native folders may be generated at prebuild.

### plan_release

Returns `argv`, `command`, `cwd`, `cliVersion`, `publishesWithoutApproval` (always `true`), `warning`, `projectKind`, `findings` and `notes`. It runs the same checks as `check_project`, reads the app's deployments once to confirm the deployment exists, and returns `npx -y @aetherpush/cli@<version> release-react …` with the CLI version this package pins. Running the command publishes the update at once; Aether asks for no approval, and every answer says so.

- Run the command from `cwd`, the project folder: the CLI releases the folder it runs in.
- `rollout` is required, from 1 to 100. The tool never picks one.
- When the project's deployment key for `platform` matches no deployment of `app`, the first note says so: the app may be the other platform's.
- `kind: "release"` uploads a bundle you built: it needs `targetBinaryVersion` as an exact version such as `1.4.0`, and `contentsPath`, a folder inside `projectDir` that holds the platform's bundle (a `.jsbundle` file for iOS, a `.bundle` file for Android) and no link, `.git`, `.env`, `.mcp.json`, `node_modules` or signing key.
- `app` and `deployment` must start with a letter or digit and hold only letters, digits, `.`, `_` and `-`. Every element of `argv` is checked again before it is returned, and no free text goes into it.
- An Expo project gets no `release-react` command, because the pinned CLI has no Expo path for it; `kind: "release"` with a bundle you built still works.

## Prompts

| Prompt | Arguments | Gives the agent |
|---|---|---|
| `set_up_aether` | `project_type` (`bare` or `expo`), optional `platforms` (`ios`, `android` or `both`) | The steps to install the SDK in a bare app or configure the Expo plugin, at the versions this package pins |
| `set_up_ci` | `provider` (`github-actions`, `gitlab`, `circleci`, `jenkins` or `bitrise`) | A CI pipeline that releases updates, from the pinned templates |

`set_up_aether` tells the agent not to run commands that print deployment keys and not to ask for them in the chat. It writes the placeholders `PASTE.AETHER.IOS.DEPLOYMENT.KEY` and `PASTE.AETHER.ANDROID.DEPLOYMENT.KEY` for you to replace, and `check_project` reports a placeholder that is still there.

## Resources

`aether://ci/gitlab-ci.yml`, `aether://ci/circleci-config.yml`, `aether://ci/Jenkinsfile` and `aether://ci/bitrise.yml` are the CI templates of the Aether CLI version this package pins, copied byte for byte. The GitHub Actions workflow comes through `set_up_ci` only; it pins the deploy action by commit.

## Environment

- `AETHER_MCP_API_KEY` (required) must be an API key, `aether_sk_live_…`. Access keys and CLI sessions are refused, because they carry every scope.
- `AETHER_MCP_API_URL` (optional) defaults to `https://api.aetherpush.com`. It must be the server's https root URL with no path, query or credentials; plain http is accepted only on `127.0.0.1` or `[::1]`. The CI variable `AETHER_API_URL` is not read; when it is set and this one is not, the server says so on stderr.
- `AETHER_MCP_PROJECT_DIRS` (optional) lists the folders whose projects `check_project` and `plan_release` may read, separated by `:` (`;` on Windows). Without it those two tools are not listed. Each entry must be an absolute path to an existing folder; `~` is not expanded. A drive root, your home folder or a folder that contains it (under any path that leads there), or a missing folder turns both tools off, with one line on stderr that names the entry's position, and every other tool keeps working. The server reads the variable once, so restart the client after fixing it. A client keeps its tool list for up to an hour, so the two tools can take that long to appear or disappear after the variable changes.

stdout carries MCP messages only. Diagnostics go to stderr, prefixed `[aether mcp]`, which is the server's name in every message it writes. `--help` prints the variables on stderr.

When a client sends its first message, the server asks the API once what the key can do. If the key holds more than `read`, does not grant `read`, or expires within 14 days, it writes one warning line to stderr; `get_access` gives the client the same warnings. A server older than 3.21.0 has no such answer, and nothing is written. When that request fails, one line says why.

## Security notes

- The tools only read. A `read` key cannot change anything, but the REST API still shows it deployment keys when its issuer's role can read them, so issue the key from an account whose role on each app is the lowest that answers your questions.
- The `aether login` session in `~/.aether/credentials.json` has every scope. An agent that also has shell access on that machine can read it, so give the client only the Aether tools when you can.
- Release descriptions, labels, app versions and app and deployment names are written by your collaborators or reported by devices. Treat them as untrusted text: the server strips hidden characters, caps their length and marks them in every answer's `notice`, but it cannot stop a description from containing instructions aimed at the agent.
- Deployment keys, blob URLs, package hashes and collaborator emails never reach the agent.
- `check_project` and `plan_release` read only inside `AETHER_MCP_PROJECT_DIRS`: each `projectDir` is resolved to its real path and must sit inside a configured folder, every file is a fixed path re-resolved the same way, regular and at most 256 KB, and folder scans do not follow a link out of the configured folders. No tool writes a file or starts a process.
- Set `AETHER_MCP_PROJECT_DIRS` to the folders that hold your projects, not to a folder with other secrets. Project files can contain text aimed at the agent; the findings come from a fixed list and never quote a project file or its name, so that text does not reach the agent through these tools.
- Each server process makes at most 3 API calls per tool call and 20 per minute, its one call at start included, and pauses when the tenant's remaining request budget drops to 10. Pauses last at most 60 seconds. Every client session is its own process and they all share the tenant's budget with your CI, so opening many sessions at once spends one call for each before any tool runs, and the call at start can itself begin a pause, during which tool calls are refused with the time to retry.

Report a vulnerability as [SECURITY.md](SECURITY.md) describes.

## Troubleshooting

- **The key is refused.** The tool call returns an error result, not a broken connection: "The Aether API at api.aetherpush.com rejected the API key: it is unknown, expired or revoked." Create a new `read` key, and check that `AETHER_MCP_API_URL` names the server that issued it. After a refusal the server waits a minute before it tries the key again.
- **A configuration error.** A missing or malformed key, a bad URL or a Node.js older than 22 does not stop the server: it answers discovery and `initialize`, logs the reason on stderr and returns it as the error of every tool call.
- **The client reports a broken stream or a server that exits at once.** Something other than this server wrote to stdout. The usual cause is an unpinned or ranged `npx` that ran an older installed copy, or a bare `aether` command from a CLI older than 0.13.0, which prints its help. Pin an exact version and check what runs with `npx -y @aetherpush/mcp@<version> --help`.
- **A warning about the key on stderr.** The key is wider than these tools need, does not grant `read`, or expires soon. Create a key with only the `read` scope in the dashboard and put it in `AETHER_MCP_API_KEY`.
- **A rate-limit message.** The server's own budget or the tenant's was reached; the message says when to retry.
- **The client says the server implements MCP 2026-07-28 only.** The client opened with `initialize` and reached a version of this package from before it answered that handshake, or `aether mcp` from a CLI that pins one. The [changelog](CHANGELOG.md) names the first version that answers it; pin that version or a newer one.

## Library entry

`require("@aetherpush/mcp")` loads the tool catalog and a dispatcher for programs that serve these tools over their own transport. Loading it starts no server and reads no environment variable. `createHostDispatcher` takes a transport function, which receives a method, a path, a query and a JSON body for each Aether API call and returns the status and body, and a function that describes the credential's access for `get_access`. It answers one JSON-RPC message at a time and keeps no state between messages. The dispatcher adds no `Authorization` header and holds no credential: the host decides who each call runs as. It serves the API tools only, never `check_project` or `plan_release`. `@aetherpush/mcp/package.json` is exported too; no other path inside the package is.

## Development

Node 22 or newer.

```sh
npm ci
npm run lint
npm run typecheck
npm test
```

`npm test` builds first, because the stdio suite runs the built binary and the package suite runs the packed tarball. The tool-selection eval runs the built binary against a local seeded server, with a sample project it writes to a temporary folder:

```sh
AETHER_MCP_API_KEY=… AETHER_MCP_API_URL=http://127.0.0.1:3000 node scripts/mcp-tool-selection-eval.mjs results.json
```

`src/upstream.generated.ts` holds the CI templates and the upstream versions; never edit it by hand. `scripts/upstream-pins.json` pins the deploy action, the SDK and the Expo plugin by tag and commit, and the exact `@aetherpush/cli` devDependency pins the CLI. After changing a pin, run `npm run build` and `node scripts/sync-upstream.mjs --write`, which resolves each tag, fetches the files at that commit and regenerates the module. CI runs `--check`, which fails when a tag moved or the module differs from its sources. A pin bump that only refreshes copies is a `chore` commit; one that fixes what users run is a `fix`.

Repository settings and the release process are in [docs/MAINTENANCE.md](docs/MAINTENANCE.md).

## License

MIT
