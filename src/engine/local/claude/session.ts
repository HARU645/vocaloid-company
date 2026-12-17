// 턴 하나 동안의 claude. 띄우고, 메시지를 읽고, 입력을 닫고, 자식까지 정리한다.
import type { Options, Query } from "@anthropic-ai/claude-agent-sdk";
import type { LaunchCli } from "../cli-process.js";
import type { TurnInput, TurnOutcome } from "../driver.js";
import type { UserInput } from "./user-input.js";

export type QueryFn = (params: { prompt: UserInput; options: Options }) => Query;

export interface SessionOptions {
  exe: string;
  /** CLAUDE_CONFIG_DIR */
  home: string;
  launch: LaunchCli;
  /** 생략하면 SDK의 query. SDK가 커서 턴을 돌릴 때 불러온다 */
  query?: QueryFn;
}

/** 검사를 마친 입력을 받는다. 던지지 않고 실패는 failed로 돌려준다. */
export async function runSession(
  _input: TurnInput,
  _options: SessionOptions,
): Promise<TurnOutcome> {
  throw new Error("구현되지 않음: claude runSession");
}
