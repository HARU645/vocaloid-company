import {
  type AnswerOutcome,
  type ApprovalAnswer,
  type CancelOutcome,
  type Engine,
  EngineError,
  type Grants,
  type JobFacts,
  type JobResult,
  type JobState,
  type JobStatus,
  type ModeCheck,
  type PendingApproval,
  type StartJobInput,
  type UsageQuery,
  type UsageReport,
} from "../src/engine/types.js";

interface FakeJob {
  input: StartJobInput;
  state: JobState;
  text: string | null;
  error: string | null;
  steers: string[];
  approvals: PendingApproval[];
  /** 상태가 마지막으로 바뀐 시각(ms). recent가 쓴다 */
  changedAt: number;
  /** setStatus로 덮어쓴 칸 */
  overrides: Partial<JobStatus>;
}

/** 테스트용 엔진. finish(), fail(), setState()로 일의 상태를 바꾼다. */
export class FakeEngine implements Engine {
  async usage({ since }: UsageQuery): Promise<UsageReport> {
    return { since: since.toISOString(), groups: [], unknown: [] };
  }

  readonly jobs = new Map<string, FakeJob>();
  readonly grantCalls: { jobId: string; grants: Grants; text: string }[] = [];
  readonly answerCalls: { jobId: string; answer: ApprovalAnswer }[] = [];
  readonly providers = new Set(["codex", "claude", "gemini"]);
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
    job.changedAt = Date.now();
  }

  fail(jobId: string, error: string): void {
    const job = this.get(jobId);
    job.state = "failed";
    job.error = error;
    job.changedAt = Date.now();
  }

  setState(jobId: string, state: JobState): void {
    const job = this.get(jobId);
    job.state = state;
    job.changedAt = Date.now();
  }

  /** status가 돌려줄 칸을 덮어쓴다. health, elapsedMs 같은 M14 칸을 시험할 때 쓴다. */
  setStatus(jobId: string, patch: Partial<JobStatus>, changedAt?: number): void {
    const job = this.get(jobId);
    job.overrides = { ...job.overrides, ...patch };
    if (changedAt !== undefined) job.changedAt = changedAt;
  }

  /** 승인 요청을 걸어 needs_permission으로 만든다. */
  ask(jobId: string, approvals: PendingApproval[]): void {
    const job = this.get(jobId);
    job.state = "needs_permission";
    job.approvals = approvals;
  }

  async start(input: StartJobInput): Promise<{ jobId: string }> {
    this.startCalls++;
    const mode = await this.checkMode(input.provider, input.mode);
    if (!mode.ok) throw new EngineError("invalid_input", mode.reason);
    if (input.provider === "codex" && input.network.domains.length) {
      throw new EngineError(
        "invalid_input",
        "Codex 일꾼에게는 인터넷을 열 수 없습니다. 인터넷이 필요한 일은 claude에게 맡기세요.",
      );
    }
    const jobId = `job-${this.next++}`;
    this.jobs.set(jobId, {
      input,
      state: "running",
      text: null,
      error: null,
      steers: [],
      approvals: [],
      changedAt: Date.now(),
      overrides: {},
    });
    return { jobId };
  }

  async checkMode(provider: string, mode?: string): Promise<ModeCheck> {
    this.assertAvailable();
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
    const job = this.get(jobId);
    job.state = "cancelled";
    return { state: job.state, error: job.error, droppedInstructions: 0 };
  }

  async status(jobId: string): Promise<JobStatus> {
    this.statusCalls++;
    const job = this.get(jobId);
    return {
      jobId,
      state: job.state,
      provider: job.input.provider,
      model: job.input.model ?? null,
      cliVersion: null,
      mode: job.input.mode ?? null,
      cwd: job.input.cwd,
      network: job.input.network,
      createdAt: null,
      updatedAt: null,
      error: job.error,
      approvals: job.state === "needs_permission" ? job.approvals : [],
      capabilities: { liveSteer: true, cancel: true },
      progress: { lastTool: null, toolCalls: 0, lastActivityAt: null },
      refusals: [],
      grants: { folders: [], domains: job.input.network.domains },
      edited: [],
      role: job.input.role ?? null,
      title: job.input.title ?? null,
      turnStartedAt: null,
      heartbeatAt: null,
      stalledAt: null,
      health:
        job.state === "running"
          ? "active"
          : job.state === "needs_permission"
            ? "waiting_approval"
            : null,
      elapsedMs: null,
      typicalMs: null,
      ...job.overrides,
    };
  }

  /** 지운 작업의 요약. 테스트가 직접 채운다 */
  readonly archivedJobs: JobFacts[] = [];

  async archived(): Promise<JobFacts[]> {
    this.assertAvailable();
    return [...this.archivedJobs];
  }

  async recent(since: Date): Promise<JobStatus[]> {
    this.assertAvailable();
    const ids = [...this.jobs.entries()]
      .filter(
        ([, job]) =>
          job.state === "running" ||
          job.state === "needs_permission" ||
          job.changedAt >= since.getTime(),
      )
      .map(([id]) => id);
    return Promise.all(ids.map((id) => this.status(id)));
  }

  async result(jobId: string): Promise<JobResult> {
    const job = this.get(jobId);
    return {
      jobId,
      state: job.state,
      text: job.state === "done" ? job.text : null,
      network: job.input.network,
      error: job.error,
      refusals: [],
    };
  }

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
