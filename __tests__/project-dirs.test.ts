import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";

import { isInside, nodeProjectDirsDeps, ProjectDirsDeps, projectDirsNotice, readProjectDirs } from "../src/project-dirs";
import { tempRoot } from "./project-fixtures";

function throwingDeps(): ProjectDirsDeps {
  const fail = (): never => {
    throw new Error("no filesystem or os call is expected");
  };
  return { pathApi: path, realpath: fail, isDirectory: fail, identity: fail, homedirs: fail };
}

describe("AETHER_MCP_PROJECT_DIRS", () => {
  let root: string;
  let cleanUp: () => void;

  beforeEach(() => {
    ({ root, cleanUp } = tempRoot());
  });

  afterEach(() => cleanUp());

  test("unset or blank is off and makes no filesystem or os call", () => {
    for (const value of [undefined, "", "   "]) {
      expect(readProjectDirs({ AETHER_MCP_PROJECT_DIRS: value }, throwingDeps())).toEqual({ state: "unset" });
    }
  });

  test("existing folders are accepted as their realpaths, and empty entries are skipped", () => {
    mkdirSync(path.join(root, "a"));
    mkdirSync(path.join(root, "b"));
    const value = `${path.join(root, "a")}${path.delimiter}${path.delimiter}${path.join(root, "b", "..", "b")}`;
    expect(readProjectDirs({ AETHER_MCP_PROJECT_DIRS: value })).toEqual({
      state: "enabled",
      dirs: [realpathSync(path.join(root, "a")), realpathSync(path.join(root, "b"))],
      entries: [path.join(root, "a"), path.join(root, "b", "..", "b")],
    });
  });

  test("a missing folder disables the local tools with a reason that names the entry, not the path", () => {
    const missing = path.join(root, "does-not-exist");
    const result = readProjectDirs({ AETHER_MCP_PROJECT_DIRS: `${root}${path.delimiter}${missing}` });
    expect(result).toEqual({ state: "disabled", reason: "entry 2 does not exist or cannot be read" });
    const notice = projectDirsNotice(result)!;
    expect(notice).toContain("check_project and plan_release are off");
    expect(notice).not.toContain(root);
  });

  test("the root, the home folder and its ancestors, a relative path and a file are refused", () => {
    const file = path.join(root, "file.txt");
    writeFileSync(file, "x");
    const home = homedir();
    for (const [value, reason] of [
      [path.parse(root).root, "entry 1 is the root of a drive"],
      [home, "entry 1 is the home folder or a folder that contains it"],
      [path.dirname(home), "entry 1 is the home folder or a folder that contains it"],
      ["relative/project", "entry 1 is not an absolute path"],
      [file, "entry 1 is not a folder"],
    ]) {
      expect(readProjectDirs({ AETHER_MCP_PROJECT_DIRS: value })).toEqual({ state: "disabled", reason });
    }
  });

  test("a folder inside the home folder is accepted", () => {
    const inside = { ...nodeProjectDirsDeps, homedirs: () => [path.dirname(root)] };
    expect(readProjectDirs({ AETHER_MCP_PROJECT_DIRS: root }, inside).state).toBe("enabled");
    const ancestor = { ...nodeProjectDirsDeps, homedirs: () => [path.join(root, "home", "me")] };
    expect(readProjectDirs({ AETHER_MCP_PROJECT_DIRS: root }, ancestor)).toEqual({
      state: "disabled",
      reason: "entry 1 is the home folder or a folder that contains it",
    });
  });

  test("more than 16 folders, or an os call that throws, disables instead of throwing", () => {
    const many = Array.from({ length: 17 }, () => root).join(path.delimiter);
    expect(readProjectDirs({ AETHER_MCP_PROJECT_DIRS: many })).toEqual({ state: "disabled", reason: "it lists more than 16 folders" });
    const throwing = {
      ...nodeProjectDirsDeps,
      homedirs: () => {
        throw Object.assign(new Error("uv_os_get_passwd"), { code: "ENOENT" });
      },
    };
    expect(readProjectDirs({ AETHER_MCP_PROJECT_DIRS: root }, throwing)).toEqual({ state: "disabled", reason: "it could not be checked" });
  });

  test("another path to the home folder, or to a folder above it, is refused by device and inode", () => {
    const identities: Record<string, string> = { "/h/me": "1:20", "/data/h/me": "1:20", "/data/h": "1:10", "/h": "1:10" };
    const aliased: ProjectDirsDeps = {
      pathApi: path.posix,
      realpath: (entry) => entry,
      isDirectory: () => true,
      identity: (entry) => identities[entry] ?? null,
      homedirs: () => ["/h/me"],
    };
    for (const entry of ["/data/h/me", "/data/h", "/data"]) {
      expect(readProjectDirs({ AETHER_MCP_PROJECT_DIRS: entry }, aliased)).toEqual({
        state: "disabled",
        reason: "entry 1 is the home folder or a folder that contains it",
      });
    }
    expect(readProjectDirs({ AETHER_MCP_PROJECT_DIRS: "/data/projects" }, aliased).state).toBe("enabled");
  });

  test("on macOS the Data volume path to the home folder is refused", () => {
    const alias = path.join("/System/Volumes/Data", homedir());
    if (process.platform !== "darwin" || !existsSync(alias)) {
      return;
    }
    for (const entry of [alias, path.dirname(alias), "/System/Volumes/Data"]) {
      expect(readProjectDirs({ AETHER_MCP_PROJECT_DIRS: entry }).state).toBe("disabled");
    }
  });

  test("with no readable home folder at all, the variable is not trusted", () => {
    const deps = { ...nodeProjectDirsDeps, homedirs: () => [] };
    expect(readProjectDirs({ AETHER_MCP_PROJECT_DIRS: root }, deps)).toEqual({ state: "disabled", reason: "it could not be checked" });
  });
});

describe("containment", () => {
  test("a sibling that shares a prefix is outside", () => {
    expect(isInside("/work/app", "/work/app")).toBe(true);
    expect(isInside("/work/app/src", "/work/app")).toBe(true);
    expect(isInside("/work/app-secrets", "/work/app")).toBe(false);
    expect(isInside("/work", "/work/app")).toBe(false);
    expect(isInside("/work/app/../other", "/work/app")).toBe(false);
  });

  test("Windows paths use their own delimiters, ignore case and refuse another drive", () => {
    expect(isInside("C:\\Work\\App\\src", "c:\\work\\app", path.win32)).toBe(true);
    expect(isInside("C:\\work\\app-secrets", "C:\\work\\app", path.win32)).toBe(false);
    expect(isInside("D:\\work\\app", "C:\\work\\app", path.win32)).toBe(false);
    expect(isInside("C:\\work\\app/src", "C:\\work\\app", path.win32)).toBe(true);
  });
});
