import {
  type AnswerOutcome,
  type ApprovalAnswer,
  type CancelOutcome,
  type Engine,
  EngineError,
  type Grants,
  type JobResult,
  type JobState,
  type JobStatus,
  type ModeCheck,
  type NetworkGrant,
  type PendingApproval,
  type StartJobInput,
} from "../src/engine/types.js";

interface FakeJob {
  input: StartJobInput;
  network: NetworkGrant | null;
  state: JobState;
  text: string | null;
  error: string | null;
  steers: string[];
  approvals: PendingApproval[];
}

/** 테스트용 엔진. finish(), fail(), setState()로 일의 상태를 바꾼다. */
export class FakeEngine implements Engine {
  readonly jobs = new Map<string, FakeJob>();
  readonly grantCalls: { jobId: string; grants: Grants; text: string }[] = [];
  readonly answerCalls: { jobId: string; answer: ApprovalAnswer }[] = [];
  readonly providers = new Set(["codex", "claude", "antigravity"]);
  // 실제 어댑터의 chooseMode처럼, 역할에서 왔든 입력에서 왔든 위험 단계 모드는 start에서 거절한다.
  readonly dangerousModes = new Set(["full-access", "bypassPermissions"]);
  available = true;
  steerDelivery: "applied" | "queued" = "applied";
  startCalls = 0;
  statusCalls = 0;
  private next = 1;

  finish(jobId: string, text: string): void {
    const job = this.get(jobId);
    job.state = "done";
    job.text = text;
  }

  fail(jobId: string, error: string): void {
    const job = this.get(jobId);
    job.state = "failed";
    job.error = error;
  }

  setState(jobId: string, state: JobState): void {
    this.get(jobId).state = state;
  }

  /** 승인 요청을 걸어 needs_permission으로 만든다. */
  ask(jobId: string, approvals: PendingApproval[]): void {
    const job = this.get(jobId);
    job.state = "needs_permission";
    job.approvals = approvals;
  }

  markLegacy(jobId: string): void {
    this.get(jobId).network = null;
  }

  async start(input: StartJobInput): Promise<{ jobId: string }> {
    this.startCalls++;
    const mode = await this.checkMode(input.provider, input.mode);
    if (!mode.ok) throw new EngineError("invalid_input", mode.reason);
    if (input.provider === "codex" && input.network?.domains.length) {
      throw new EngineError(
        "invalid_input",
        "Codex 일꾼에게는 인터넷을 열 수 없습니다. 인터넷이 필요한 일은 claude에게 맡기세요.",
      );
    }
    const jobId = `job-${this.next++}`;
    this.jobs.set(jobId, {
      input,
      network: input.network,
      state: "running",
      text: null,
      error: null,
      steers: [],
      approvals: [],
    });
    return { jobId };
  }

  async checkMode(provider: string, mode?: string): Promise<ModeCheck> {
    this.assertAvailable();
    if (provider === "antigravity") {
      return {
        ok: false,
        reason: "Gemini 일꾼은 v1에서 맡길 수 없습니다. 다른 공급자를 고르세요.",
      };
    }
    if (!this.providers.has(provider)) {
      return { ok: false, reason: `공급자 "${provider}"가 없습니다. 공급자 이름을 확인하세요.` };
    }
    if (mode !== undefined && this.dangerousModes.has(mode)) {
      return {
        ok: false,
        reason: `권한 모드 "${mode}"는 위험 단계라서 쓸 수 없습니다. 다른 모드를 고르세요.`,
      };
    }
    return { ok: true, mode: mode ?? "auto" };
  }

  async steer(jobId: string, text: string): Promise<{ delivery: "applied" | "queued" }> {
    this.get(jobId).steers.push(text);
    return { delivery: this.steerDelivery };
  }

  async grant(jobId: string, grants: Grants, text: string): Promise<Grants> {
    this.grantCalls.push({ jobId, grants, text });
    return grants;
  }

  async answer(jobId: string, answer: ApprovalAnswer): Promise<AnswerOutcome> {
    this.answerCalls.push({ jobId, answer });
    const job = this.get(jobId);
    const applied = job.approvals.some(({ id }) => id === answer.requestId);
    job.approvals = job.approvals.filter(({ id }) => id !== answer.requestId);
    if (applied && job.approvals.length === 0) job.state = "running";
    return {
      applied,
      decision: applied ? answer.decision : null,
      state: job.state,
      approvals: job.approvals,
    };
  }

  async cancel(jobId: string): Promise<CancelOutcome> {
    this.get(jobId).state = "cancelled";
    return { state: "cancelled", droppedInstructions: null };
  }

  async status(jobId: string): Promise<JobStatus> {
    this.statusCalls++;
    const job = this.get(jobId);
    return {
      jobId,
      state: job.state,
      provider: job.input.provider,
      model: job.input.model ?? null,
      mode: job.input.mode ?? null,
      cwd: job.input.cwd,
      network: job.network,
      createdAt: null,
      updatedAt: null,
      error: job.error,
      approvals: job.state === "needs_permission" ? job.approvals : [],
      capabilities: { liveSteer: true, cancel: true },
      progress: null,
      refusals: null,
      grants: null,
      edited: null,
    };
  }

  async result(jobId: string): Promise<JobResult> {
    const job = this.get(jobId);
    return {
      jobId,
      state: job.state,
      text: job.state === "done" ? job.text : null,
      network: job.network,
      error: job.error,
      refusals: null,
    };
  }

  async close(): Promise<void> {}

  private assertAvailable(): void {
    if (!this.available) {
      throw new EngineError(
        "engine_unavailable",
        "가짜 엔진이 꺼져 있습니다. 켜고 다시 시도하세요.",
      );
    }
  }

  private get(jobId: string): FakeJob {
    this.assertAvailable();
    const job = this.jobs.get(jobId);
    if (!job) throw new EngineError("job_not_found", `작업 "${jobId}"를 찾지 못했습니다.`);
    return job;
  }
}

/** sleep을 부르면 실제로 기다리지 않고 시각만 앞으로 옮기는 시계. at()으로 특정 시각에 일어날 일을 건다. */
export class FakeClock {
  t = 0;
  private readonly hooks: { at: number; fn: () => void }[] = [];

  at(ms: number, fn: () => void): void {
    this.hooks.push({ at: ms, fn });
  }

  now(): number {
    return this.t;
  }

  async sleep(ms: number): Promise<void> {
    this.t += ms;
    for (const hook of this.hooks.splice(0)) {
      if (hook.at <= this.t) hook.fn();
      else this.hooks.push(hook);
    }
  }
}
