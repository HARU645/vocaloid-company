// 도는 턴의 state.json을 쓴다. 쓰기를 한 줄로 세워 늦게 끝난 쓰기가 새 내용을 덮지 않게 한다.
import type { Progress } from "../types.js";
import type { JobStateFile, JobStore } from "./job-store.js";

export class StateWriter {
  constructor(
    _store: JobStore,
    _jobId: string,
    /** 턴을 시작할 때의 상태 */
    _state: JobStateFile,
  ) {}

  /** 자주 바뀌므로 1초씩 모아 쓴다. 실패해도 일은 계속한다. */
  progress(_progress: Progress): void {
    throw new Error("구현되지 않음: StateWriter.progress");
  }

  /** 바로 쓰고, 파일에 들어간 뒤 돌아온다. 쓰지 못하면 던진다. */
  update(_patch: Partial<JobStateFile>): Promise<void> {
    throw new Error("구현되지 않음: StateWriter.update");
  }

  /** 남은 쓰기를 기다리고 마지막 상태를 돌려준다. */
  stop(): Promise<JobStateFile> {
    throw new Error("구현되지 않음: StateWriter.stop");
  }
}
