// app-server의 알림을 모아 진행 상황, 고친 파일, 턴의 결과로 바꾼다. 프로세스를 모르는 순수한 기록이다.
import type { Progress } from "../../types.js";
import type { FileChange, Turn } from "./protocol.js";

export type TurnResult =
  { state: "done"; text: string } | { state: "interrupted" } | { state: "failed"; error: string };

export class TurnEvents {
  progress: Progress = { lastTool: null, toolCalls: 0, lastActivityAt: null };
  /** 성공한 fileChange의 절대 경로. 하위 에이전트가 고친 것도 들어간다 */
  readonly edited = new Set<string>();
  /** 우리 턴이 끝나면 채워진다 */
  completed: Turn | null = null;

  constructor(
    readonly threadId: string,
    readonly now: () => string = () => new Date().toISOString(),
  ) {}

  accept(_method: string, _params: unknown): void {
    throw new Error("구현되지 않음: TurnEvents.accept");
  }

  filesOf(_itemId: string): readonly FileChange[] {
    throw new Error("구현되지 않음: TurnEvents.filesOf");
  }

  /** completed가 null이면 app-server가 도중에 끝난 것이다. stderr는 이유를 덧붙일 때만 쓴다. */
  finish(_stderr: string): TurnResult {
    throw new Error("구현되지 않음: TurnEvents.finish");
  }
}
