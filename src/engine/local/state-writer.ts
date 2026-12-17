// 도는 턴의 state.json을 쓴다. 쓰기를 한 줄로 세워 늦게 끝난 쓰기가 새 내용을 덮지 않게 한다.
import type { Progress } from "../types.js";
import type { JobStateFile, JobStore } from "./job-store.js";

export class StateWriter {
  private writing = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private latest: Progress | null = null;
  private stopped = false;

  constructor(
    private readonly store: JobStore,
    private readonly jobId: string,
    private state: JobStateFile,
  ) {}

  /** 자주 바뀌므로 1초씩 모아 쓴다. 실패해도 일은 계속한다. */
  progress(progress: Progress): void {
    if (this.stopped) return;
    this.latest = { ...progress };
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      if (this.latest) void this.update({ progress: this.latest }).catch(() => undefined);
    }, 1000);
  }

  /** 마지막으로 저장한 상태에 아직 모으고 있는 진행 상황을 얹은 것. */
  current(): JobStateFile {
    return { ...this.state, progress: this.latest ?? this.state.progress };
  }

  /** 앞 쓰기가 성공한 뒤에만 그 값을 다음 쓰기의 바탕으로 삼는다. */
  update(patch: Partial<JobStateFile>): Promise<void> {
    if (this.stopped) return Promise.reject(new Error("턴이 끝나 상태를 저장할 수 없습니다."));
    const write = this.writing.then(async () => {
      const next = { ...this.state, ...patch, updatedAt: new Date().toISOString() };
      await this.store.writeState(this.jobId, next);
      this.state = next;
    });
    this.writing = write.catch(() => undefined);
    return write;
  }

  /** 아직 모으고 있던 진행 상황은 실행기가 최종 상태에 함께 쓴다. */
  async stop(): Promise<JobStateFile> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.writing;
    return { ...this.state, progress: this.latest ?? this.state.progress };
  }
}
