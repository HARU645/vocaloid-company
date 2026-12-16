// 작업 폴더에 심긴 설정이 샌드박스 밖에서 실행되는 것을 막는다.
// agy는 아래 폴더의 훅, MCP 서버, 플러그인을 턴을 시작할 때 읽어 샌드박스 밖에서 실행한다(2026-12-16 실측).
import type { Dirent } from "node:fs";
import { mkdir, readdir, rmdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";

/** 이름 네 가지가 모두 같은 역할을 한다(실측). */
export const CONFIG_DIRS = [".agents", "_agents", ".agent", "_agent"] as const;

/** 글만 담는 항목. 나머지는 실행되거나 일꾼의 도구를 바꿀 수 있다고 본다. 모르는 이름도 막는 쪽에 둔다. */
const TEXT_ONLY = new Set(["skills", "rules", "workflows"]);

/** target이 root이거나 그 안에 있으면 true. */
export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !/^\.\.[\\/]/.test(rel));
}

/**
 * cwd부터 git 루트까지 실행될 수 있는 설정을 찾는다. 커밋된 파일도 믿지 않는다.
 * 린은 하위 폴더에 git 저장소를 새로 만들고 커밋까지 할 수 있어서, 커밋 여부로는 누가 만들었는지 알 수 없다(실측).
 */
export async function findExecutableConfig(cwd: string): Promise<string[]> {
  const found: string[] = [];
  for (const dir of await searchedDirs(cwd)) {
    for (const name of CONFIG_DIRS) {
      for (const entry of await list(join(dir, name))) {
        const key = entry.name.toLowerCase();
        if (!(TEXT_ONLY.has(key) || key.endsWith(".md"))) found.push(join(dir, name, entry.name));
      }
    }
  }
  return found;
}

/** 안쪽에 가짜 저장소가 있어도 속지 않게, 가장 바깥의 git 루트까지 본다. */
async function searchedDirs(cwd: string): Promise<string[]> {
  const chain: string[] = [];
  let end = 1;
  for (let dir = cwd; ; dir = dirname(dir)) {
    chain.push(dir);
    if (await stat(join(dir, ".git")).catch(() => null)) end = chain.length;
    if (dirname(dir) === dir) return chain.slice(0, end);
  }
}

async function list(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

/**
 * 쓰기 금지 규칙은 폴더가 있을 때만 걸리므로(실측) 턴 동안 만들어 둔다. 돌려준 함수가 새로 만든 빈 폴더를 치운다.
 * inUse가 true면 같은 폴더에서 다른 린이 도는 중이라 남겨 둔다.
 */
export async function holdConfigDirs(
  cwd: string,
  inUse: () => Promise<boolean> = async () => false,
): Promise<() => Promise<void>> {
  const dirs = CONFIG_DIRS.map((name) => join(cwd, name));
  const created: string[] = [];
  for (const dir of dirs) {
    try {
      // recursive를 쓰면 사라진 작업 폴더까지 새로 만든다.
      await mkdir(dir);
      created.push(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return async () => {
    if (created.length === 0 || (await inUse())) return;
    for (const dir of created) {
      // rmdir은 빈 폴더만 지운다.
      await rmdir(dir).catch(() => undefined);
    }
  };
}
