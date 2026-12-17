// 엔진 인터페이스. Paseo 같은 실제 실행기는 이 뒤에 숨고, 다른 모듈은 이 파일만 안다.

import type { NetworkGrant } from "../network/domains.js";

export type { NetworkGrant };

/** 일의 상태. 공급자별 상태 이름은 어댑터가 이 다섯 가지로 바꾼다. */
export type JobState = "running" | "needs_permission" | "done" | "failed" | "cancelled";

/** 공급자가 되는 기능. 지휘자가 steer 같은 요청을 보내기 전에 확인한다. */
export interface EngineCapabilities {
  /** 진행 중인 턴에 지시를 바로 넣을 수 있는지. false면 steer는 턴이 끝난 뒤 처리된다. */
  liveSteer: boolean;
  cancel: boolean;
}

export interface StartJobInput {
  /** 공급자 이름. 예: "codex", "claude", "gemini" */
  provider: string;
  /** 생략하면 공급자 기본 모델 */
  model?: string;
  /** 사고 수준. 생략하면 공급자 기본값 */
  thinking?: string;
  /** 권한 모드. 생략하면 어댑터가 무인 실행에 맞는 안전한 모드를 고른다 */
  mode?: string;
  /** 작업 폴더 (절대 경로) */
  cwd: string;
  prompt: string;
  /** 역할의 기본 지시문. 공급자가 시스템 프롬프트를 받지 못하면 어댑터가 prompt 앞에 붙인다 */
  systemPrompt?: string;
  title?: string;
  /** 열어 줄 도메인. 꺼짐은 { domains: [] }. 공급자가 이 권한을 지킬 수 없으면 start가 invalid_input으로 거절한다 */
  network: NetworkGrant;
}

/** 진행 상황. 지휘자가 일이 움직이고 있는지 볼 때 쓴다. */
export interface Progress {
  lastTool: string | null;
  toolCalls: number;
  lastActivityAt: string | null;
}

/** 거절된 요청. target은 파일 경로(read, write), 명령(command), 도메인(network), 도구 이름(other)이다 */
export interface Refusal {
  kind: "read" | "write" | "command" | "network" | "other";
  target: string;
  /** 지휘자가 거절했거나 시한이 지난 승인 요청에만 있다 */
  reason?: string;
}

/** 일꾼이 허락을 기다리는 일. 공급자마다 다른 모양은 드라이버가 이 형식으로 바꾼다. */
export interface ApprovalRequest {
  kind: "command" | "file_change";
  /** 실행하려는 명령 전체. 자르지 않는다 */
  command: string | null;
  /** 명령을 실행할 폴더 */
  cwd: string | null;
  /** 고치려는 파일의 절대 경로 */
  files: { path: string; change: "add" | "update" | "delete" }[];
  /** 접속하려는 호스트. CLI가 알려 줄 때만 있다 */
  host: string | null;
  /** 일꾼이 밝힌 이유 */
  reason: string | null;
}

export interface PendingApproval extends ApprovalRequest {
  /** 이 요청 하나만 가리킨다. 턴이 바뀌어도 다시 쓰지 않는다 */
  id: string;
  requestedAt: string;
  /** 이때까지 답이 없으면 거절한다 */
  expiresAt: string;
}

export interface ApprovalAnswer {
  requestId: string;
  decision: "allow" | "deny";
  /** 거절한 이유. 일꾼에게 전한다 */
  reason: string | null;
}

export interface AnswerOutcome {
  /** 이 호출이 넣은 답이 실제로 처리됐는지 */
  applied: boolean;
  /** 다른 서버의 답과 시한 만료를 포함한 실제 결정. 확인하지 못하면 null */
  decision: ApprovalAnswer["decision"] | null;
  /** 답이 처리된 뒤의 상태 */
  state: JobState;
  /** 아직 답을 기다리는 나머지 요청 */
  approvals: PendingApproval[];
}

/** 작업 폴더 밖으로 열어 준 것 */
export interface Grants {
  folders: { path: string; access: "read" | "write" }[];
  domains: string[];
}

export interface JobStatus {
  jobId: string;
  state: JobState;
  provider: string;
  model: string | null;
  mode: string | null;
  cwd: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  error: string | null;
  /** 답을 기다리는 승인 요청. state가 needs_permission이 아니면 빈 배열 */
  approvals: PendingApproval[];
  capabilities: EngineCapabilities;
  /** 열어 준 도메인. null은 기록이 없는 일(M4 이전에 맡긴 일) */
  network: NetworkGrant | null;
  /** 아래 넷은 엔진이 기록하지 않으면 null */
  progress: Progress | null;
  refusals: Refusal[] | null;
  grants: Grants | null;
  /** 일꾼이 파일 도구로 고친 파일의 절대 경로. 셸로 고친 파일은 들어가지 않는다 */
  edited: string[] | null;
}

export interface JobResult {
  jobId: string;
  state: JobState;
  /** 일꾼의 마지막 답변. 아직 진행 중이거나 중단되었으면 null */
  text: string | null;
  error: string | null;
  network: NetworkGrant | null;
  refusals: Refusal[] | null;
}

/** 중단을 요청한 뒤의 실제 상태. 그 사이 일이 끝났으면 done일 수 있다. */
export interface CancelOutcome {
  state: JobState;
  /** 중단하면서 버린, 아직 시작하지 않은 지시의 수. 엔진이 모르면 null */
  droppedInstructions: number | null;
}

export type SteerDelivery = "applied" | "queued";

/** 권한 모드 검사 결과. 일을 시작하지 않고 start와 같은 기준으로 판정한다. */
export type ModeCheck = { ok: true; mode: string } | { ok: false; reason: string };

export interface Engine {
  start(input: StartJobInput): Promise<{ jobId: string }>;
  /** 공급자와 권한 모드를 start가 받아 줄지 미리 본다. mode를 생략하면 기본으로 골라질 모드를 돌려준다. */
  checkMode(provider: string, mode?: string): Promise<ModeCheck>;
  steer(jobId: string, text: string): Promise<{ delivery: SteerDelivery }>;
  /** 끝난 일에 폴더와 도메인을 더 열어 주고 같은 대화로 잇는다. 지금까지 열린 것 전체를 돌려준다. */
  grant(jobId: string, grants: Grants, text: string): Promise<Grants>;
  /** 도는 일의 승인 요청 하나에 답한다. 허용은 그 요청에만 적용된다. 이미 끝난 요청이면 invalid_input */
  answer(jobId: string, answer: ApprovalAnswer): Promise<AnswerOutcome>;
  cancel(jobId: string): Promise<CancelOutcome>;
  status(jobId: string): Promise<JobStatus>;
  result(jobId: string): Promise<JobResult>;
  close(): Promise<void>;
}

export type EngineErrorCode =
  "engine_unavailable" | "job_not_found" | "invalid_input" | "provider_error";

/** 사용자에게 그대로 보이는 오류. message에는 원인과 다음 할 일을 한 문장씩 담는다. */
export class EngineError extends Error {
  readonly code: EngineErrorCode;

  constructor(code: EngineErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "EngineError";
    this.code = code;
  }
}
