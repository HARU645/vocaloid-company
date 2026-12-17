// SDK가 준 메시지를 모아 진행 상황, 고친 파일, 결과로 바꾸고 입력을 언제 닫을지 정한다. 프로세스를 모르는 순수한 기록이다.
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Progress } from "../../types.js";

/** 백그라운드 작업이 끝난 직후 claude가 모델을 다시 부르는지 기다리는 시간. 실측은 7ms였다 */
export const FOLLOW_UP_MS = 3000;
/** 넘긴 지시가 새 턴으로 시작되는지 기다리는 시간. 실측은 4ms였다 */
export const UNCONFIRMED_MS = 10_000;
/** 답변 뒤에 남은 셸을 기다리는 상한. 개발 서버처럼 끝나지 않는 명령이 일을 붙잡지 않게 한다 */
export const BACKGROUND_SHELL_MS = 10 * 60_000;

export type ClaudeResult = { ok: true; text: string } | { ok: false; error: string };

export class TurnEvents {
  conversationId: string | null = null;
  progress: Progress = { lastTool: null, toolCalls: 0, lastActivityAt: null };
  readonly edited = new Set<string>();

  constructor(readonly now: () => string = () => new Date().toISOString()) {}

  /** 스트림에 넣은 메시지. result의 user_message_uuids에 나오면 들어간 것으로 본다. */
  sent(_uuid: string): void {
    throw new Error("구현되지 않음: TurnEvents.sent");
  }

  accept(_message: SDKMessage): void {
    throw new Error("구현되지 않음: TurnEvents.accept");
  }

  /**
   * 새 메시지가 이만큼 오지 않으면 일을 끝내도 된다. 아직 끝낼 수 없으면 null.
   * 메시지를 받을 때마다 다시 묻고 타이머를 새로 건다.
   */
  quietMs(): number | null {
    throw new Error("구현되지 않음: TurnEvents.quietMs");
  }

  /** 넣었지만 들어갔는지 모르는 uuid */
  unconfirmed(): string[] {
    throw new Error("구현되지 않음: TurnEvents.unconfirmed");
  }

  /** 결과를 하나도 받지 못했으면 failure(반복자가 던진 오류나 stderr)로 이유를 만든다. */
  finish(_failure: string): ClaudeResult {
    throw new Error("구현되지 않음: TurnEvents.finish");
  }
}
