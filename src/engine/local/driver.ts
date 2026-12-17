// CLI 드라이버 인터페이스. CLI마다 다른 내용은 드라이버 폴더 하나에만 둔다.
import type {
  ApprovalRequest,
  Grants,
  ModeCheck,
  Progress,
  Refusal,
  TokenUsage,
} from "../types.js";
import type { JobRecord } from "./job-store.js";

/** aborted는 중단 때문에 답을 기다리지 않게 된 것이다. 일꾼에게 거절로 전하지 않고 턴을 끝낸다 */
export type ApprovalDecision =
  { decision: "allow" } | { decision: "deny"; reason: string | null } | { decision: "aborted" };

export interface LiveInstruction {
  /** TurnOutcome.unconfirmed에 그대로 돌려줄 이름 */
  id: string;
  text: string;
}

/**
 * 도는 턴에 지시를 넘긴다.
 * false는 절대 들어가지 않았다는 뜻이다. 실행기가 다음 턴에 다시 보낸다.
 * true는 넘겼다는 뜻이다. 넘겼지만 들어갔는지 끝까지 확인하지 못했으면 unconfirmed에 담는다. 던지지 않는다.
 * 5초 안에 답한다. 기다리는 동안 실행기는 중단과 승인 답을 처리하지 못한다.
 */
export type SteerTurn = (instruction: LiveInstruction) => Promise<boolean>;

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
  /** 사용량 집계와 오류 확인에 쓰는 CLI 출력 원문 한 줄 */
  onRaw(line: string): void;
  /** 지휘자에게 묻고 답을 기다린다. 동시에 여러 번 불러도 된다. 시한과 기록은 실행기가 맡는다. 던지지 않는다 */
  requestApproval(request: ApprovalRequest): Promise<ApprovalDecision>;
  /** 도는 중 지시를 받을 수 있게 되면 함수를, 더 받을 수 없게 되면 null을 준다. 못 하는 CLI는 부르지 않는다 */
  onSteerable(steer: SteerTurn | null): void;
}

export interface TurnOutcome {
  outcome: "done" | "failed" | "cancelled";
  conversationId: string | null;
  text: string | null;
  error: string | null;
  /** 드라이버가 스스로 거절한 것. 지휘자가 거절한 승인 요청은 실행기가 더한다 */
  refusals: Refusal[];
  /** 파일 도구로 고친 파일의 절대 경로 */
  edited?: string[];
  /** 넘겼지만 일꾼에게 들어갔는지 확인하지 못한 지시의 id */
  unconfirmed?: string[];
}

export function parseEvent(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export interface WorkerDriver {
  /** 작업 기록마다 새로 만들어 첫 줄부터 읽는다. 깨졌거나 사용량이 없는 줄은 null */
  usageReader(): (line: string) => TokenUsage | null;
  readonly provider: string;
  /** 도는 턴에 지시를 넣을 수 있는지 */
  readonly liveSteer: boolean;
  /** 모델 활동이 이만큼 없으면 멈춤으로 본다. 알리기만 하고 중단하지 않는다. 생략하면 10분 */
  readonly stallAfterMs?: number;
  /** CLI를 쓸 수 있는지. version은 새 작업이 쓸 버전 */
  check(): Promise<{ ok: true; version: string } | { ok: false; reason: string }>;
  checkMode(mode?: string): ModeCheck;
  /** 이 폴더에서 일을 시작해도 안전한지. 아니면 이유를 돌려준다. runTurn도 턴마다 같은 검사를 한다 */
  checkWorkspace(cwd: string): Promise<string | null>;
  /** 이만큼 열어 줄 수 있는지. 격리가 풀리거나 이 CLI에서 열 수 없으면 이유를 돌려준다. 맡길 때의 도메인도 본다 */
  checkGrants(grants: Grants): Promise<string | null>;
  runTurn(input: TurnInput): Promise<TurnOutcome>;
}
