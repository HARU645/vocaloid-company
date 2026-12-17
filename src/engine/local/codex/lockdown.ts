// Codex 일꾼의 잠금 설정. 새 대화와 이어 하기에 똑같이 쓴다. 이어 할 때 빠뜨린 값은 풀린다(실측).
import type { Grants } from "../../types.js";
import type { JobRecord } from "../job-store.js";
import type { ThreadResponse, ThreadSettings } from "./protocol.js";

export function threadSettings(_job: JobRecord, _model: string, _grants: Grants): ThreadSettings {
  throw new Error("구현되지 않음: threadSettings");
}

/** 응답에 적힌 실제 값이 요청과 다르면 무엇이 다른지. 다르면 턴을 시작하지 않는다. */
export function lockdownMismatch(
  _requested: ThreadSettings,
  _applied: ThreadResponse,
): string | null {
  throw new Error("구현되지 않음: lockdownMismatch");
}
