// 경로 비교. 두 경로 모두 realpath를 거친 절대 경로여야 한다.
import { isAbsolute, relative } from "node:path";

/** target이 root이거나 그 안에 있으면 true. */
export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !/^\.\.[\\/]/.test(rel));
}
