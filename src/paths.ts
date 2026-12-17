// 경로 비교. 두 경로 모두 realpath를 거친 절대 경로여야 한다.
import { isAbsolute, relative } from "node:path";

/** target이 root이거나 그 안에 있으면 true. */
export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !/^\.\.[\\/]/.test(rel));
}

/** 링크를 따라간 실제 위치. 아직 없는 파일은 있는 상위 폴더까지만 따라가고 나머지 이름을 붙인다. */
export function realTarget(_path: string): Promise<string> {
  throw new Error("구현되지 않음: realTarget");
}
