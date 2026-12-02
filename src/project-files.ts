import { constants as fsConstants, promises as fsp } from "fs";
import * as path from "path";

import { isInside, PathApi } from "./project-dirs";

export const FILE_LIMITS = {
  maxFileBytes: 256 * 1024,
  walkEntries: 5_000,
  callEntries: 20_000,
  callBudgetMs: 3_000,
  projectDirLength: 1024,
};

export const PROJECT_DIR_REFUSAL =
  "projectDir must be the absolute path of an existing folder inside one of the folders listed in AETHER_MCP_PROJECT_DIRS.";

const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,64}$/;
const SKIPPED_FOLDERS = new Set(["node_modules", "Pods", "build", "DerivedData", ".git", ".gradle", ".cxx", ".expo"]);
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

export class ProjectRefused extends Error {}

export type ReadResult = { state: "found"; text: string } | { state: "absent" } | { state: "unreadable" };
export type PackageLookup = { state: "found"; version: string | null } | { state: "linked" } | { state: "missing" } | { state: "unreadable" };

export interface WalkResult {
  matches: string[];
  complete: boolean;
}

export interface ProjectAccess {
  dirs: readonly string[];
  entries: readonly string[];
  pathApi?: PathApi;
  platform?: NodeJS.Platform;
}

function caseInsensitive(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32";
}

function lexicallyInside(candidate: string, roots: readonly string[], pathApi: PathApi, platform: NodeJS.Platform): boolean {
  const fold = (value: string): string => (caseInsensitive(platform) ? value.toLowerCase() : value);
  const normalized = fold(pathApi.normalize(candidate));
  return roots.some((root) => isInside(normalized, fold(pathApi.normalize(root)), pathApi));
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : undefined;
}

export function safeAbsolutePath(absolute: string, pathApi: PathApi = path): string | null {
  const { root } = pathApi.parse(absolute);
  const segments = absolute.slice(root.length).split(pathApi.sep).filter((segment) => segment !== "");
  if (!/^(\/|[A-Za-z]:\\)$/.test(root) || segments.length > 16 || !segments.every((segment) => SAFE_SEGMENT.test(segment))) {
    return null;
  }
  return absolute;
}

export class Project {
  private entriesSeen = 0;
  private readonly deadline: number;

  constructor(
    readonly root: string,
    readonly bound: string,
    private readonly now: () => number,
    private readonly pathApi: PathApi = path
  ) {
    this.deadline = now() + FILE_LIMITS.callBudgetMs;
  }

  private absolute(relative: string): string {
    return this.pathApi.join(this.root, ...relative.split("/"));
  }

  private withinBudget(): boolean {
    return this.entriesSeen < FILE_LIMITS.callEntries && this.now() < this.deadline;
  }

  private async containedRealpath(target: string): Promise<string | "absent" | "outside"> {
    try {
      const real = await fsp.realpath(target);
      return isInside(real, this.bound, this.pathApi) ? real : "outside";
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return "absent";
      throw error;
    }
  }

  async isStrictlyInsideRoot(relative: string): Promise<boolean> {
    try {
      const real = await this.containedRealpath(this.absolute(relative));
      return real !== "absent" && real !== "outside" && real !== this.root && isInside(real, this.root, this.pathApi);
    } catch {
      return false;
    }
  }

  async kind(relative: string): Promise<"file" | "folder" | "absent" | "unreadable"> {
    try {
      const real = await this.containedRealpath(this.absolute(relative));
      if (real === "absent") return "absent";
      if (real === "outside") return "unreadable";
      const stats = await fsp.stat(real);
      return stats.isDirectory() ? "folder" : stats.isFile() ? "file" : "unreadable";
    } catch {
      return "unreadable";
    }
  }

  async read(relative: string): Promise<ReadResult> {
    return this.readAbsolute(this.absolute(relative));
  }

  private async readAbsolute(target: string): Promise<ReadResult> {
    let handle: fsp.FileHandle | undefined;
    try {
      const real = await this.containedRealpath(target);
      if (real === "absent") return { state: "absent" };
      if (real === "outside") return { state: "unreadable" };
      handle = await fsp.open(real, OPEN_FLAGS);
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size > FILE_LIMITS.maxFileBytes) return { state: "unreadable" };
      const buffer = Buffer.alloc(FILE_LIMITS.maxFileBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > FILE_LIMITS.maxFileBytes) return { state: "unreadable" };
      return { state: "found", text: buffer.subarray(0, length).toString("utf8") };
    } catch {
      return { state: "unreadable" };
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async listNames(relative: string): Promise<string[] | null> {
    try {
      const real = await this.containedRealpath(this.absolute(relative));
      if (real === "absent") return [];
      if (real === "outside") return null;
      const names: string[] = [];
      const dir = await fsp.opendir(real);
      for await (const entry of dir) {
        this.entriesSeen += 1;
        if (names.length >= FILE_LIMITS.walkEntries || !this.withinBudget()) {
          return null;
        }
        names.push(entry.name);
      }
      return names;
    } catch {
      return null;
    }
  }

  async walk(
    start: string,
    maxDepth: number,
    matches: (relative: string, name: string) => boolean,
    options: { folders?: boolean; strict?: boolean } = {}
  ): Promise<WalkResult> {
    const found: string[] = [];
    const visited = new Set<string>();
    let seen = 0;
    const queue: Array<{ relative: string; depth: number }> = [{ relative: start, depth: 0 }];
    while (queue.length > 0) {
      const { relative, depth } = queue.shift()!;
      let real: string | "absent" | "outside";
      try {
        real = await this.containedRealpath(this.absolute(relative));
      } catch {
        return { matches: found, complete: false };
      }
      if (real === "absent" || (real !== "outside" && visited.has(real))) continue;
      if (real === "outside") return { matches: found, complete: false };
      visited.add(real);
      try {
        const dir = await fsp.opendir(real);
        for await (const entry of dir) {
          seen += 1;
          this.entriesSeen += 1;
          if (seen > FILE_LIMITS.walkEntries || !this.withinBudget()) {
            return { matches: found, complete: false };
          }
          const child = `${relative}/${entry.name}`;
          let isFolder = entry.isDirectory();
          let isFile = entry.isFile();
          if (!options.strict && SKIPPED_FOLDERS.has(entry.name)) continue;
          if (entry.isSymbolicLink()) {
            if (options.strict) return { matches: found, complete: false };
            const target = await this.containedRealpath(this.pathApi.join(real, entry.name)).catch(() => "outside" as const);
            if (target === "absent") continue;
            if (target === "outside") return { matches: found, complete: false };
            const stats = await fsp.stat(target).catch(() => null);
            isFolder = stats?.isDirectory() ?? false;
            isFile = stats?.isFile() ?? false;
          }
          if (isFolder) {
            if (options.folders && matches(child, entry.name)) {
              found.push(child);
            } else if (depth + 1 > maxDepth) {
              if (options.strict) return { matches: found, complete: false };
            } else {
              queue.push({ relative: child, depth: depth + 1 });
            }
          } else if (isFile && matches(child, entry.name)) {
            found.push(child);
          }
        }
      } catch {
        return { matches: found, complete: false };
      }
    }
    return { matches: found.sort(), complete: true };
  }

  async findPackage(name: string): Promise<PackageLookup> {
    let dir = this.root;
    for (;;) {
      const manifest = this.pathApi.join(dir, "node_modules", ...name.split("/"), "package.json");
      let real: string | "absent" | "outside";
      try {
        real = await this.containedRealpath(manifest);
      } catch {
        return { state: "unreadable" };
      }
      if (real === "outside") return { state: "linked" };
      if (real !== "absent") {
        const read = await this.readAbsolute(real);
        if (read.state !== "found") return { state: "unreadable" };
        return { state: "found", version: packageVersion(read.text) };
      }
      if (dir === this.bound) return { state: "missing" };
      const parent = this.pathApi.dirname(dir);
      if (parent === dir || !isInside(parent, this.bound, this.pathApi)) return { state: "missing" };
      dir = parent;
    }
  }
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?$/;

export function packageVersion(manifestText: string): string | null {
  try {
    const parsed: unknown = JSON.parse(manifestText);
    const version = parsed !== null && typeof parsed === "object" ? (parsed as { version?: unknown }).version : undefined;
    return typeof version === "string" && VERSION.test(version) ? version : null;
  } catch {
    return null;
  }
}

export async function openProject(projectDir: string, access: ProjectAccess, now: () => number): Promise<Project> {
  const pathApi = access.pathApi ?? path;
  const platform = access.platform ?? process.platform;
  if (projectDir.length > FILE_LIMITS.projectDirLength || !pathApi.isAbsolute(projectDir)) {
    throw new ProjectRefused(PROJECT_DIR_REFUSAL);
  }
  if (!lexicallyInside(projectDir, [...access.dirs, ...access.entries], pathApi, platform)) {
    throw new ProjectRefused(PROJECT_DIR_REFUSAL);
  }
  let real: string;
  try {
    real = await fsp.realpath(projectDir);
    if (!(await fsp.stat(real)).isDirectory()) throw new ProjectRefused(PROJECT_DIR_REFUSAL);
  } catch {
    throw new ProjectRefused(PROJECT_DIR_REFUSAL);
  }
  const bound = access.dirs.find((dir) => isInside(real, dir, pathApi));
  if (!bound) {
    throw new ProjectRefused(PROJECT_DIR_REFUSAL);
  }
  return new Project(real, bound, now, pathApi);
}
