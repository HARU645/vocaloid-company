// 열기 전에 하루에게 물어야 하는 폴더. 나머지 판단은 지휘자에게 맡긴다.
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

/** 하루에게 물어야 하는 이유. 물을 필요가 없으면 null. folder는 실제 경로(realpath)여야 한다. */
export function sensitiveReason(folder: string, home: string = homedir()): string | null {
  if (parse(folder).root === folder) return "드라이브 전체";
  if (isInside(folder, home)) return "사용자 폴더 전체";
  for (const name of PRIVATE) {
    const secret = join(home, name);
    if (isInside(secret, folder) || isInside(folder, secret)) {
      return `로그인 정보나 개인 기록이 있는 폴더(${secret})`;
    }
  }
  return null;
}
