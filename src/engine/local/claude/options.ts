// Claude Agent SDK에 넘기는 옵션과 지시문. 이어 할 때 빠뜨린 권한 옵션은 풀리므로(실측) 턴마다 전부 만든다.
import type { EffortLevel, Options } from "@anthropic-ai/claude-agent-sdk";
import type { Grants } from "../../types.js";
import type { JobRecord } from "../job-store.js";
import type { permissionHandlers } from "./permissions.js";

/** 모델을 생략했을 때 쓴다. CLI의 기본값에 맡기면 버전마다 바뀔 수 있다 */
export const DEFAULT_MODEL = "claude-opus-5-5";

export interface OptionsInput {
  job: JobRecord;
  grants: Grants;
  /** 첫 턴에도 우리가 ID를 정한다. 권한 판정이 이 일의 기록 폴더를 처음부터 알아야 하기 때문이다 */
  conversation: { id: string; resume: boolean };
  effort: EffortLevel | undefined;
  exe: string;
  env: NodeJS.ProcessEnv;
  permissions: ReturnType<typeof permissionHandlers>;
  spawn: NonNullable<Options["spawnClaudeCodeProcess"]>;
}

export function buildOptions(_input: OptionsInput): Options {
  throw new Error("구현되지 않음: buildOptions");
}

/** 틀린 값을 주면 CLI가 조용히 medium으로 돌기 때문에(실측) 먼저 거른다. null은 값을 주지 않은 것이다. */
export function parseEffort(
  _thinking: string | null,
): { ok: true; effort: EffortLevel | undefined } | { ok: false; reason: string } {
  throw new Error("구현되지 않음: parseEffort");
}

/** 도메인을 연 턴에만 웹을 읽는 방법을 지시문 앞에 붙인다. 시스템 프롬프트는 첫 턴의 것이 계속 쓰여 나중에 연 도메인을 알릴 수 없다(실측). */
export function turnPrompt(_prompt: string, _grants: Grants): string {
  throw new Error("구현되지 않음: turnPrompt");
}
