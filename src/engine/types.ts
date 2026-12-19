// MCP 도구와 테스트용 엔진이 공유하는 인터페이스.

import type { NetworkGrant } from "../network/domains.js";

export type { NetworkGrant };

/** 지휘자에게 보이는 작업 상태. */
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
  /** 권한 모드. 생략하면 드라이버의 기본 모드를 쓴다 */
  mode?: string;
  /** 작업 폴더 (절대 경로) */
  cwd: string;
  prompt: string;
  /** 역할의 기본 지시문 */
  systemPrompt?: string;
  title?: string;
  /** 역할로 맡겼으면 역할 이름. 알림과 보통 걸리는 시간을 나누는 데 쓴다 */
  role?: string;
  /** assign_many나 assign_same으로 함께 맡긴 일의 묶음 ID. 같은 묶음은 다 끝난 뒤 한 번에 알린다 */
  batch?: string;
  /** 열어 줄 도메인. 꺼짐은 { domains: [] }. 공급자가 이 권한을 지킬 수 없으면 start가 invalid_input으로 거절한다 */
  network: NetworkGrant;
}

/** 일꾼이 지금 무엇을 하고 있는지. state는 그대로 running이고 이것으로 나눠 본다 */
export type Phase = "queued" | "running" | "waiting_api" | "retrying";

/** 진행 상황. 지휘자가 일이 움직이고 있는지 볼 때 쓴다. 물음표 칸은 채우는 드라이버만 채운다 */
export interface Progress {
  lastTool: string | null;
  toolCalls: number;
  /** 모델이 실제로 무언가를 한 마지막 시각. 상태를 묻기만 한 것은 넣지 않는다 */
  lastActivityAt: string | null;
  phase?: Phase;
  /** 이 턴에 보낸 모델 요청 수. 상태 조회는 세지 않는다 */
  requests?: number;
  /** 이 턴에 자동으로 다시 한 횟수 */
  retries?: number;
  /** 다시 한 마지막 이유 */
  retryReason?: string | null;
  lastHttpStatus?: number | null;
  /** 마지막 정상 응답 시각. 상태 조회도 넣는다 */
  lastOkAt?: string | null;
  nextRetryAt?: string | null;
  /** 이 턴에 다시 하려고 기다린 시간의 합 */
  waitedMs?: number;
  /** 이 턴의 최근 도구 호출. 오래된 것부터 최대 5개 */
  recent?: Step[];
  /** 모델이 이 턴에 마지막으로 쓴 글(300자까지) */
  message?: string | null;
}

/** 도구 호출 하나. target은 명령이나 경로처럼 무엇에 대한 호출인지(120자까지) */
export interface Step {
  tool: string;
  target: string | null;
  at: string;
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

/**
 * 도는 일이 움직이는지. 끝난 일은 null이다.
 * runner_lost: 실행기 생존 신호가 끊겼다. waiting_approval: 승인 답을 기다린다. waiting: 차례나 한도 뒤 재시도를 기다린다.
 * stalled: 모델 활동이 공급자 기준 시간보다 오래 없다. quiet: 2분 넘게 모델 활동이 없다(긴 사고나 명령이면 정상). active: 그 밖
 */
export type Health =
  "active" | "quiet" | "waiting" | "waiting_approval" | "stalled" | "runner_lost";

/** 실행기가 하루에게 알리는 일. 채널은 엔진 밖에서 고른다 */
export interface JobNotice {
  event: "done" | "failed" | "needs_permission" | "stalled";
  jobId: string;
  provider: string;
  role: string | null;
  title: string | null;
  /** 턴 시작부터 알릴 때까지 */
  elapsedMs: number;
  error: string | null;
  lastActivityAt: string | null;
  at: string;
  /** 함께 맡긴 일 여럿을 한 번에 알릴 때 각 일. 일 하나만 알리면 없다 */
  group?: GroupMember[];
}

export interface GroupMember {
  jobId: string;
  provider: string;
  role: string | null;
  title: string | null;
  state: "done" | "failed";
}

export interface JobStatus {
  jobId: string;
  state: JobState;
  provider: string;
  role: string | null;
  title: string | null;
  model: string | null;
  /** 일을 시작할 때의 일꾼 CLI 버전. 모르면 null */
  cliVersion: string | null;
  mode: string | null;
  cwd: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  error: string | null;
  /** 답을 기다리는 승인 요청. state가 needs_permission이 아니면 빈 배열 */
  approvals: PendingApproval[];
  capabilities: EngineCapabilities;
  network: NetworkGrant;
  progress: Progress;
  refusals: Refusal[];
  grants: Grants;
  /** 일꾼이 파일 도구로 고친 파일의 절대 경로. 셸로 고친 파일은 들어가지 않는다 */
  edited: string[];
  /** 지금(또는 마지막) 턴을 시작한 시각. M14 이전 작업에는 null */
  turnStartedAt: string | null;
  /** 실행기 생존 신호. 모델 활동이 아니다 */
  heartbeatAt: string | null;
  /** 이 턴에서 멈춤으로 판정한 시각 */
  stalledAt: string | null;
  health: Health | null;
  /** 도는 일은 지금 턴의 경과, 끝난 일은 마지막 턴의 길이 */
  elapsedMs: number | null;
  /** 같은 공급자와 역할의 최근 완료 턴 길이 중앙값. 기록이 적으면 null. 추정치다 */
  typicalMs: number | null;
}

/** 기록부가 세는 데 쓰는 작업 정보. 지운 작업도 이 모양으로 남는다 */
export type JobFacts = Pick<
  JobStatus,
  "jobId" | "provider" | "model" | "cliVersion" | "role" | "title" | "updatedAt"
> & { state: JobStatus["state"] };

export interface JobResult {
  jobId: string;
  state: JobState;
  /** 진행 중이면 null. 중단돼도 앞 턴의 답변은 남는다. */
  text: string | null;
  error: string | null;
  network: NetworkGrant;
  refusals: Refusal[];
}

/** 중단을 요청한 뒤의 실제 상태. 그 사이 일이 끝났으면 done일 수 있다. */
export interface CancelOutcome {
  state: JobState;
  error: string | null;
  /** 중단하면서 버린, 아직 시작하지 않은 지시의 수 */
  droppedInstructions: number;
}

export type SteerDelivery = "applied" | "queued";

/** 권한 모드 검사 결과. 일을 시작하지 않고 start와 같은 기준으로 판정한다. */
export type ModeCheck = { ok: true; mode: string } | { ok: false; reason: string };

export interface TokenUsage {
  /** 캐시에서 읽지 않은 입력 */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  /** 사고 토큰을 포함한 출력 */
  output: number;
  /** 모델에 보낸 요청 수. 세는 공급자만 있다 */
  requests?: number;
}

export interface UsageQuery {
  since: Date;
  /** 지정하면 since와 관계없이 이 일들만 센다 */
  jobIds?: string[];
}

export interface UsageReport {
  since: string;
  groups: { provider: string; model: string | null; jobs: number; usage: TokenUsage }[];
  unknown: string[];
}

export interface Engine {
  usage(query: UsageQuery): Promise<UsageReport>;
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
  /** 도는 일, 승인을 기다리는 일, since 이후 상태가 바뀐 일 */
  recent(since: Date): Promise<JobStatus[]>;
  /** 끝난 일이면 지휘자가 결과를 받아 갔다고 남긴다. 받아 간 일은 알리지 않는다 */
  result(jobId: string): Promise<JobResult>;
  /** 오래돼 작업 폴더를 지운 일의 요약. status와 recent로는 더 보이지 않는다 */
  archived(): Promise<JobFacts[]>;
}

export type EngineErrorCode = "engine_unavailable" | "job_not_found" | "invalid_input";

/** 사용자에게 그대로 보이는 오류. message에는 원인과 다음 할 일을 한 문장씩 담는다. */
export class EngineError extends Error {
  readonly code: EngineErrorCode;

  constructor(code: EngineErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "EngineError";
    this.code = code;
  }
}
