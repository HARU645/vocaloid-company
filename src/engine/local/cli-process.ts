// 일꾼 CLI의 환경 변수와 프로세스. 어디에서 실행기가 떠도 같게 돌고, 끝나면 자식까지 남지 않게 한다.
import type { ChildProcessWithoutNullStreams } from "node:child_process";

export type CliProcess = ChildProcessWithoutNullStreams;

export interface LaunchInput {
  exe: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export type LaunchCli = (input: LaunchInput) => CliProcess;

/**
 * 부모(Claude 앱, ChatGPT 앱, 다른 일꾼)가 남긴 값. 로그인이나 동작을 바꾸므로 일꾼에게 넘기지 않는다.
 * Windows의 환경 변수 이름은 대소문자를 가리지 않는다.
 */
export const INHERITED_ENV =
  /^(CLAUDECODE|AI_AGENT|ELECTRON_RUN_AS_NODE|NODE_OPTIONS|(CLAUDE|ANTHROPIC|CODEX|OPENAI|GEMINI|AGY|PASEO|VOCALOID)_.*)$/i;

/** INHERITED_ENV에 맞는 이름을 뺀 환경에 extra를 더한다. */
export function workerEnv(
  _extra: Readonly<Record<string, string>>,
  _base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  throw new Error("구현되지 않음: workerEnv");
}

/** stdin, stdout, stderr를 파이프로 열고 창 없이 띄운다. killTree가 자식까지 찾을 수 있게 띄운다. */
export const launchCli: LaunchCli = (_input) => {
  throw new Error("구현되지 않음: launchCli");
};

/**
 * launchCli로 띄운 프로세스와 그 자식을 모두 끄고, 끝난 것을 확인한 뒤 돌아온다(최대 5초). 던지지 않는다.
 * 부모가 먼저 죽으면 자식을 찾을 수 없으므로 CLI가 살아 있을 때 부른다(실측).
 */
export async function killTree(_child: CliProcess): Promise<void> {
  throw new Error("구현되지 않음: killTree");
}
