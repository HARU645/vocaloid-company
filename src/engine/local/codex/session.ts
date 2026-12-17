// 턴 하나 동안의 app-server. 띄우고, 잠그고, 돌리고, 자식까지 정리한다.
import type { LaunchCli } from "../cli-process.js";
import type { TurnInput, TurnOutcome } from "../driver.js";

export interface SessionOptions {
  exe: string;
  /** CODEX_HOME */
  home: string;
  launch: LaunchCli;
}

/** 검사를 마친 입력을 받는다. 던지지 않고 실패는 failed로 돌려준다. */
export async function runSession(
  _input: TurnInput,
  _options: SessionOptions,
): Promise<TurnOutcome> {
  throw new Error("구현되지 않음: codex runSession");
}
