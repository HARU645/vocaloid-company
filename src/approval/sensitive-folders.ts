// 열기 전에 하루에게 물어야 하는 폴더. 나머지 판단은 지휘자에게 맡긴다.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse } from "node:path";
import { isInside } from "../paths.js";

/** 로그인 정보나 브라우저 기록이 있는 곳. 홈 폴더 기준 */
const PRIVATE = [
  ".ssh",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".gnupg",
  ".codex",
  ".claude",
  ".gemini",
  ".paseo",
  ".cloudflared",
  ".vocaloid-company",
  ".config/gcloud",
  ".config/gh",
  "AppData/Roaming/gcloud",
  "AppData/Roaming/GitHub CLI",
  "AppData/Roaming/Mozilla",
  "AppData/Roaming/Microsoft/Credentials",
  "AppData/Roaming/Microsoft/Protect",
  "AppData/Local/Microsoft/Credentials",
  "AppData/Local/Microsoft/Edge",
  "AppData/Local/Google/Chrome",
  "AppData/Local/BraveSoftware",
];

function actual(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** 홈의 짧은 이름과 민감 폴더 링크를 모두 고려한다. 대상 파일은 아직 없을 수 있다. */
export function sensitiveReason(folder: string, home: string = homedir()): string | null {
  if (parse(folder).root === folder) return "드라이브 전체";
  const homes = new Set([home, actual(home)]);
  for (const root of homes) {
    if (isInside(folder, root)) return "사용자 폴더 전체";
  }
  for (const name of PRIVATE) {
    const secret = join(home, name);
    const locations = [actual(secret), ...Array.from(homes, (root) => join(root, name))];
    if (locations.some((dir) => isInside(dir, folder) || isInside(folder, dir))) {
      return `로그인 정보나 개인 기록이 있는 폴더(${secret})`;
    }
  }
  return null;
}
