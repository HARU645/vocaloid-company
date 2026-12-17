// 작업 폴더와 열어 줄 폴더의 검사 중 CLI와 상관없는 것. 문제가 있으면 이유를, 없으면 null을 돌려준다.
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isInside } from "../../paths.js";
import type { Grants } from "../types.js";

/** 맡긴 뒤 폴더가 없어지거나 다른 곳을 가리키게 됐는지. cwd는 맡길 때 realpath를 거쳤다. */
export async function movedReason(cwd: string): Promise<string | null> {
  if ((await realpath(cwd).catch(() => null)) === cwd) return null;
  return `작업 폴더 "${cwd}"가 없어졌거나 다른 곳으로 옮겨졌습니다. 지금 경로로 새로 맡기세요.`;
}

/**
 * 전용 설정과 실행 파일을 고칠 수 있으면 다음 작업이 격리 밖에서 실행된다.
 * 짧은 이름(RUNNER~1)이나 링크로 적은 경로도 같은 폴더로 알아보게 둘 다 실제 경로로 비교한다.
 */
export async function homeOverlapReason(companyHome: string, cwd: string): Promise<string | null> {
  const [home, folder] = (await Promise.all(
    [companyHome, cwd].map((path) => realpath(path).catch(() => path)),
  )) as [string, string];
  if (!isInside(folder, home) && !isInside(home, folder)) return null;
  return `작업 폴더 "${cwd}"에 이 서버의 설정 폴더(${home})가 들어 있거나 그 안에 있습니다. 실제로 일할 프로젝트 폴더를 cwd로 주세요.`;
}

/** 쓰기로 열면 일꾼이 격리 밖에서 도는 파일을 고칠 수 있는 곳. 읽기는 막지 않는다. */
export async function unsafeWriteReason(
  companyHome: string,
  grants: Grants,
  { protectsSubfolders = false } = {},
): Promise<string | null> {
  const home = await realpath(companyHome).catch(() => companyHome);
  const code = await ownCode();
  for (const { path, access } of grants.folders) {
    if (access !== "write") continue;
    const hit =
      isInside(path, home) || isInside(home, path)
        ? home
        : code.find((dir) => isInside(dir, path) || (!protectsSubfolders && isInside(path, dir)));
    if (hit !== undefined) {
      return `"${path}"를 쓰기로 열면 일꾼이 이 서버의 설정이나 실행 파일(${hit})을 고칠 수 있어 거절했습니다. 필요한 폴더만 좁혀서 열거나 읽기로 여세요.`;
    }
  }
  return null;
}

/** 서버와 실행기가 곧바로 실행하는 폴더. 이 저장소를 맡겨도 소스는 고칠 수 있다. */
export async function ownCode(): Promise<string[]> {
  const codeRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const paths = [codeRoot, join(dirname(codeRoot), "node_modules")];
  const real = await Promise.all(paths.map((path) => realpath(path).catch(() => null)));
  return real.filter((path) => path !== null);
}
