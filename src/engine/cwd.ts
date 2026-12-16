// 작업 폴더 검사. 엔진마다 같은 오류를 돌려주려고 따로 둔다.
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { EngineError } from "./types.js";

export async function assertDirectory(cwd: string): Promise<void> {
  if (!isAbsolute(cwd)) {
    throw new EngineError(
      "invalid_input",
      `작업 폴더 "${cwd}"가 절대 경로가 아닙니다. C:\\ 또는 D:\\로 시작하는 전체 경로를 넣으세요.`,
    );
  }
  const info = await stat(cwd).catch(() => null);
  if (!info?.isDirectory()) {
    throw new EngineError(
      "invalid_input",
      `작업 폴더 "${cwd}"가 없거나 폴더가 아닙니다. 경로를 확인하세요.`,
    );
  }
}
