// CLI 드라이버 인터페이스. CLI마다 다른 내용은 드라이버 폴더 하나에만 둔다.
import type { Grants, ModeCheck, Progress, Refusal } from "../types.js";
import type { JobRecord } from "./job-store.js";

export interface TurnInput {
  job: JobRecord;
  prompt: string;
  /** 첫 턴이면 null */
  conversationId: string | null;
  grants: Grants;
  signal: AbortSignal;
  onProgress(progress: Progress): void;
  /** 대화 ID를 알게 되면 바로 부른다. 도중에 멈춘 일도 같은 대화로 잇기 위해서다 */
  onConversation(conversationId: string): void;
  /** CLI 출력 원문 한 줄. 문제를 볼 때만 쓴다 */
  onRaw(line: string): void;
}

export interface TurnOutcome {
  outcome: "done" | "failed" | "cancelled";
  conversationId: string | null;
  text: string | null;
  error: string | null;
  refusals: Refusal[];
  /** 파일 도구로 고친 파일의 절대 경로 */
  edited?: string[];
}

export interface WorkerDriver {
  readonly provider: string;
  /** CLI를 쓸 수 있는지. version은 새 작업이 쓸 버전 */
  check(): Promise<{ ok: true; version: string } | { ok: false; reason: string }>;
  checkMode(mode?: string): ModeCheck;
  /** 이 폴더에서 일을 시작해도 안전한지. 아니면 이유를 돌려준다. runTurn도 턴마다 같은 검사를 한다 */
  checkWorkspace(cwd: string): Promise<string | null>;
  /** 이만큼 열어 주면 격리가 풀리는지. 풀리면 이유를 돌려준다 */
  checkGrants(grants: Grants): Promise<string | null>;
  runTurn(input: TurnInput): Promise<TurnOutcome>;
}
