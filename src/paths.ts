// 경로 비교. 두 경로 모두 realpath를 거친 절대 경로여야 한다.
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** target이 root이거나 그 안에 있으면 true. */
export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !/^\.\.[\\/]/.test(rel));
}

/** 링크를 따라간 실제 위치. 아직 없는 파일은 있는 상위 폴더까지만 따라가고 나머지 이름을 붙인다. */
export async function realTarget(path: string): Promise<string> {
  const missing: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    try {
      return join(await realpath(current), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(current) === current)
        throw error;
      // 끊어진 링크를 새 파일로 보면 링크 밖에 쓰기를 허용할 수 있다.
      const entry = await lstat(current).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause;
        return null;
      });
      if (entry?.isSymbolicLink()) throw error;
      missing.push(basename(current));
    }
  }
}
