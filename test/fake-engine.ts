import {
  type Engine,
  EngineError,
  type JobResult,
  type JobState,
  type JobStatus,
  type StartJobInput,
} from "../src/engine/types.js";

interface FakeJob {
  input: StartJobInput;
  state: JobState;
  text: string | null;
}

/** 테스트용 엔진. finish()로 일을 끝낸다. */
export class FakeEngine implements Engine {
  readonly jobs = new Map<string, FakeJob>();
  available = true;
  private next = 1;

  finish(jobId: string, text: string): void {
    const job = this.get(jobId);
    job.state = "done";
    job.text = text;
  }

  async start(input: StartJobInput): Promise<{ jobId: string }> {
    this.assertAvailable();
    const jobId = `job-${this.next++}`;
    this.jobs.set(jobId, { input, state: "running", text: null });
    return { jobId };
  }

  async steer(jobId: string): Promise<{ delivery: "applied" }> {
    this.get(jobId);
    return { delivery: "applied" };
  }

  async cancel(jobId: string): Promise<void> {
    this.get(jobId).state = "cancelled";
  }

  async status(jobId: string): Promise<JobStatus> {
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
      error: null,
      capabilities: { liveSteer: true, cancel: true },
    };
  }

  async result(jobId: string): Promise<JobResult> {
    const job = this.get(jobId);
    return { jobId, state: job.state, text: job.state === "done" ? job.text : null, error: null };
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
