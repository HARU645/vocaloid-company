import {
  type Engine,
  EngineError,
  type JobResult,
  type JobState,
  type JobStatus,
  type ModeCheck,
  type StartJobInput,
} from "../src/engine/types.js";

interface FakeJob {
  input: StartJobInput;
  state: JobState;
  text: string | null;
  error: string | null;
  steers: string[];
}

/** 테스트용 엔진. finish(), fail(), setState()로 일의 상태를 바꾼다. */
export class FakeEngine implements Engine {
  readonly jobs = new Map<string, FakeJob>();
  readonly providers = new Set(["codex", "claude", "antigravity"]);
  // 실제 어댑터의 chooseMode처럼, 역할에서 왔든 입력에서 왔든 위험 단계 모드는 start에서 거절한다.
  readonly dangerousModes = new Set(["full-access", "bypassPermissions"]);
  available = true;
  steerDelivery: "applied" | "queued" = "applied";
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

  async start(input: StartJobInput): Promise<{ jobId: string }> {
    const mode = await this.checkMode(input.provider, input.mode);
    if (!mode.ok) throw new EngineError("invalid_input", mode.reason);
    const jobId = `job-${this.next++}`;
    this.jobs.set(jobId, { input, state: "running", text: null, error: null, steers: [] });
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

  async cancel(jobId: string): Promise<void> {
    this.get(jobId).state = "cancelled";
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
      createdAt: null,
      updatedAt: null,
      error: job.error,
      capabilities: { liveSteer: true, cancel: true },
    };
  }

  async result(jobId: string): Promise<JobResult> {
    const job = this.get(jobId);
    return {
      jobId,
      state: job.state,
      text: job.state === "done" ? job.text : null,
      error: job.error,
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
