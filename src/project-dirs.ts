import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export type PathApi = typeof path;

export const PROJECT_DIRS_VARIABLE = "AETHER_MCP_PROJECT_DIRS";
export const MAX_PROJECT_DIRS = 16;

export type ProjectDirs =
  | { state: "unset" }
  | { state: "enabled"; dirs: string[]; entries: string[] }
  | { state: "disabled"; reason: string };

export interface ProjectDirsDeps {
  pathApi: PathApi;
  realpath(entry: string): string;
  isDirectory(entry: string): boolean;
  identity(entry: string): string | null;
  homedirs(): string[];
}

function settled(read: () => string): string[] {
  try {
    return [read()];
  } catch {
    return [];
  }
}

export const nodeProjectDirsDeps: ProjectDirsDeps = {
  pathApi: path,
  realpath: (entry) => fs.realpathSync.native(entry),
  isDirectory: (entry) => fs.statSync(entry).isDirectory(),
  identity: (entry) => {
    try {
      const stats = fs.statSync(entry, { bigint: true });
      return stats.ino === 0n ? null : `${stats.dev}:${stats.ino}`;
    } catch {
      return null;
    }
  },
  homedirs: () => [...settled(() => os.homedir()), ...settled(() => os.userInfo().homedir)],
};

export function isInside(child: string, parent: string, pathApi: PathApi = path): boolean {
  const relative = pathApi.relative(parent, child);
  return relative === "" || !(relative === ".." || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative));
}

function isRoot(entry: string, pathApi: PathApi): boolean {
  return pathApi.parse(entry).root === entry;
}

function homeRealpaths(deps: ProjectDirsDeps): string[] {
  const homes = new Set<string>();
  for (const home of deps.homedirs()) {
    if (typeof home !== "string" || home === "") continue;
    try {
      homes.add(deps.realpath(home));
    } catch {
      homes.add(home);
    }
  }
  if (homes.size === 0) {
    throw new Error("no home folder to compare with");
  }
  return [...homes];
}

function holdsHome(entry: string, home: string, deps: ProjectDirsDeps): boolean {
  if (isInside(home, entry, deps.pathApi)) return true;
  const homeIdentity = deps.identity(home);
  if (homeIdentity === null) return false;
  const { root } = deps.pathApi.parse(home);
  const segments = home.slice(root.length).split(deps.pathApi.sep).filter((segment) => segment !== "");
  for (let start = 0; start <= segments.length; start += 1) {
    if (deps.identity(deps.pathApi.join(entry, ...segments.slice(start))) === homeIdentity) return true;
  }
  return false;
}

class EntryRefused extends Error {}

function checkEntry(entry: string, index: number, homes: string[], deps: ProjectDirsDeps): string {
  const { pathApi } = deps;
  if (!pathApi.isAbsolute(entry)) {
    throw new EntryRefused(`entry ${index} is not an absolute path`);
  }
  let real: string;
  try {
    real = deps.realpath(entry);
  } catch {
    throw new EntryRefused(`entry ${index} does not exist or cannot be read`);
  }
  if (!deps.isDirectory(real)) {
    throw new EntryRefused(`entry ${index} is not a folder`);
  }
  if (isRoot(real, pathApi)) {
    throw new EntryRefused(`entry ${index} is the root of a drive`);
  }
  if (homes.some((home) => holdsHome(real, home, deps))) {
    throw new EntryRefused(`entry ${index} is the home folder or a folder that contains it`);
  }
  return real;
}

export function readProjectDirs(env: NodeJS.ProcessEnv, deps: ProjectDirsDeps = nodeProjectDirsDeps): ProjectDirs {
  const value = env[PROJECT_DIRS_VARIABLE];
  if (value === undefined || value.trim() === "") {
    return { state: "unset" };
  }
  try {
    const entries = value
      .split(deps.pathApi.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "");
    if (entries.length > MAX_PROJECT_DIRS) {
      return { state: "disabled", reason: `it lists more than ${MAX_PROJECT_DIRS} folders` };
    }
    const homes = homeRealpaths(deps);
    const dirs = entries.map((entry, index) => checkEntry(entry, index + 1, homes, deps));
    return { state: "enabled", dirs, entries };
  } catch (error) {
    return { state: "disabled", reason: error instanceof EntryRefused ? error.message : "it could not be checked" };
  }
}

export function projectDirsNotice(dirs: ProjectDirs): string | null {
  if (dirs.state !== "disabled") return null;
  return `${PROJECT_DIRS_VARIABLE} is ignored because ${dirs.reason}; check_project and plan_release are off. The other tools still work.`;
}
