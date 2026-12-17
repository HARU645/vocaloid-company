// 공급자와 작업 ID로 엔진을 고른다. 한쪽 엔진이 꺼져 있어도 다른 쪽 일에는 영향이 없다.
import { isLocalJobId } from "./local/job-store.js";
import type {
  AnswerOutcome,
  ApprovalAnswer,
  CancelOutcome,
  Engine,
  Grants,
  JobResult,
  JobStatus,
  ModeCheck,
  StartJobInput,
  SteerDelivery,
} from "./types.js";

export interface RouterOptions {
  local: Engine;
  /** local이 맡는 공급자. 나머지는 모두 fallback으로 간다 */
  localProviders: readonly string[];
  fallback: Engine;
}

export class RouterEngine implements Engine {
  constructor(private readonly options: RouterOptions) {}

  start(input: StartJobInput): Promise<{ jobId: string }> {
    return this.byProvider(input.provider).start(input);
  }

  checkMode(provider: string, mode?: string): Promise<ModeCheck> {
    return this.byProvider(provider).checkMode(provider, mode);
  }

  steer(jobId: string, text: string): Promise<{ delivery: SteerDelivery }> {
    return this.byJob(jobId).steer(jobId, text);
  }

  grant(jobId: string, grants: Grants, text: string): Promise<Grants> {
    return this.byJob(jobId).grant(jobId, grants, text);
  }

  answer(jobId: string, answer: ApprovalAnswer): Promise<AnswerOutcome> {
    return this.byJob(jobId).answer(jobId, answer);
  }

  cancel(jobId: string): Promise<CancelOutcome> {
    return this.byJob(jobId).cancel(jobId);
  }

  status(jobId: string): Promise<JobStatus> {
    return this.byJob(jobId).status(jobId);
  }

  result(jobId: string): Promise<JobResult> {
    return this.byJob(jobId).result(jobId);
  }

  async close(): Promise<void> {
    await Promise.all([this.options.local.close(), this.options.fallback.close()]);
  }

  private byProvider(provider: string): Engine {
    const { local, localProviders, fallback } = this.options;
    return localProviders.includes(provider) ? local : fallback;
  }

  private byJob(jobId: string): Engine {
    return isLocalJobId(jobId) ? this.options.local : this.options.fallback;
  }
}
