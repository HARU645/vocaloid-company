// 턴이 도는 동안 inbox를 본다. 중단, 승인 답, 도는 중 지시를 순서대로 처리한다.
import type { ApprovalDesk } from "./approval-desk.js";
import type { SteerTurn } from "./driver.js";
import type { JobStore } from "./job-store.js";

export interface InboxWatcherOptions {
  store: JobStore;
  jobId: string;
  /** 턴을 시작할 때 가져간 지시. 이보다 뒤의 중단만 이 턴의 것이다 */
  initial: readonly string[];
  pollMs: number;
  desk: ApprovalDesk;
  /** 한 번만 부른다. 실행기가 signal을 abort한다 */
  onCancel: () => void;
  /** 이 턴이 가져간 지시 전체를 state.json에 쓴다. 쓰지 못하면 던진다 */
  saveTaken: (names: string[]) => Promise<void>;
}

export class InboxWatcher {
  constructor(_options: InboxWatcherOptions) {}

  /** 이 턴이 가져간 지시. initial과 도는 중에 넘긴 것을 합친 값이다 */
  get taken(): readonly string[] {
    throw new Error("구현되지 않음: InboxWatcher.taken");
  }

  start(): void {
    throw new Error("구현되지 않음: InboxWatcher.start");
  }

  /** TurnInput.onSteerable로 넘긴다. */
  setSteer(_steer: SteerTurn | null): void {
    throw new Error("구현되지 않음: InboxWatcher.setSteer");
  }

  /** 하던 처리를 마치고 멈춘다. 돌아온 뒤에는 state.json과 inbox를 건드리지 않는다. */
  stop(): Promise<void> {
    throw new Error("구현되지 않음: InboxWatcher.stop");
  }
}
