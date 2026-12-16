// 이미 연 것에 새로 연 것을 더한다. 폴더 경로는 실제 경로(realpath)로 맞춘 뒤에 넣는다.
import type { Grants } from "./types.js";

export function mergeGrants(current: Grants, added: Grants): Grants {
  const folders = new Map(current.folders.map((f) => [f.path, f.access]));
  for (const { path, access } of added.folders) {
    // 쓰기로 연 폴더를 읽기로 다시 열어도 쓰기가 남는다.
    if (folders.get(path) !== "write") folders.set(path, access);
  }
  return {
    folders: [...folders].map(([path, access]) => ({ path, access })),
    domains: [...new Set([...current.domains, ...added.domains])],
  };
}
