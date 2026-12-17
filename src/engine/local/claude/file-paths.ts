import { lstat, readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { isInside, realTarget } from "../../../paths.js";
import type { PermissionScope } from "./permissions.js";

function network(path: string): boolean {
  return /^[\\/]{2}/.test(path);
}

// UNC는 존재 확인만으로도 서버에 로그인 정보를 보낼 수 있다.
function guard(path: string, scope: PermissionScope): void {
  if (!network(path)) return;
  const roots = [scope.cwd, ...scope.grants.folders.map((f) => f.path)];
  if (sep !== "\\" || !roots.some((root) => network(root) && isInside(root, path)))
    throw new Error("허용되지 않은 네트워크 경로");
}

export function absolute(path: string, scope: PermissionScope, base: string): string {
  if (!path || path.includes("\0")) throw new Error("잘못된 경로");
  guard(path, scope);
  if (sep === "\\") {
    path = path.replace(/^\/([a-z])(?:\/|$)/i, "$1:/");
    if (
      /^[a-z]:(?![\\/])/i.test(path) ||
      path.replace(/^[a-z]:/i, "").includes(":") ||
      path.split(/[\\/]/).some((part) => part !== "." && part !== ".." && /[. ]$/.test(part))
    )
      throw new Error("잘못된 Windows 경로");
  }
  if (path === "~" || path.startsWith("~/") || (sep === "\\" && path.startsWith("~\\"))) {
    base = homedir();
    path = `.${path.slice(1)}`;
  }
  const full = resolve(base, path);
  guard(full, scope);
  return full;
}

// realpath가 상위 폴더의 링크를 타고 원격 서버로 가기 전에 목적지를 확인한다.
async function checkLinks(path: string, scope: PermissionScope, depth = 0): Promise<string | null> {
  if (depth >= 40) throw new Error("링크가 너무 깊습니다");
  guard(path, scope);
  const { root } = parse(path);
  let current = root;
  for (const part of path.slice(root.length).split(sep)) {
    current = join(current, part);
    const entry = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!entry) return current;
    if (!entry.isSymbolicLink()) continue;
    const link = await readlink(current);
    guard(link, scope);
    current = resolve(dirname(current), link);
    if (await checkLinks(current, scope, depth + 1)) throw new Error("끊어진 링크입니다");
  }
  return null;
}

export async function checkedTarget(path: string, scope: PermissionScope): Promise<string> {
  const missing = await checkLinks(path, scope);
  // 승인된 공유 폴더까지 없는 경우 realTarget은 공유 루트 위로 올라갈 수 없다.
  // 링크 없이 없는 지점에 닿았을 때만 승인 당시의 실제 경로를 기준으로 삼는다.
  if (
    missing &&
    network(path) &&
    isInside(missing, path) &&
    [scope.cwd, ...scope.grants.folders.map((f) => f.path)].some(
      (root) => isInside(missing, root) && isInside(root, path),
    )
  )
    return path;
  const target = await realTarget(path);
  guard(target, scope);
  return target;
}

// POSIX에서는 링크를 지난 뒤의 ..가 resolve로 먼저 줄인 경로와 다를 수 있다.
export async function physicalParent(
  path: string,
  scope: PermissionScope,
  base: string,
): Promise<string | null> {
  if (sep !== "/" || !path.split("/").includes("..")) return null;
  const parts = path.split("/");
  let current = isAbsolute(path) ? "/" : base;
  if (parts[0] === "~") {
    current = homedir();
    parts.shift();
  }
  for (const part of parts) {
    if (part === "..") current = dirname(await checkedTarget(current, scope));
    else current = join(current, part);
  }
  return checkedTarget(current, scope);
}

// 중첩된 중괄호를 안쪽부터 풀되 조합 수가 폭증하는 패턴은 거절한다.
export function globFolders(pattern: string): string[] {
  const branches = [pattern];
  const folders = new Set<string>();
  for (let i = 0; i < branches.length; i++) {
    const branch = branches[i];
    if (!branch) throw new Error("빈 검색 패턴");
    const group = /\{([^{}]*,[^{}]*)\}/.exec(branch);
    if (group) {
      for (const choice of (group[1] ?? "").split(",")) {
        if (branches.length >= 1024) throw new Error("검색 패턴의 갈래가 너무 많습니다");
        branches.push(
          branch.slice(0, group.index) + choice + branch.slice(group.index + group[0].length),
        );
      }
      continue;
    }
    const wildcard = branch.search(/[*?[]/);
    const prefix = wildcard < 0 ? branch : branch.slice(0, wildcard);
    if (wildcard >= 0 && /[\\/]\.\.(?:$|[\\/])/.test(branch.slice(wildcard)))
      throw new Error("검색 범위를 확인할 수 없습니다");
    const folder =
      wildcard < 0 || prefix.endsWith(sep) || prefix.endsWith("/") ? prefix : dirname(prefix);
    if (network(branch) && !network(folder))
      throw new Error("네트워크 검색 범위를 확인할 수 없습니다");
    if (folder && folder !== ".") folders.add(folder);
  }
  return [...folders];
}
