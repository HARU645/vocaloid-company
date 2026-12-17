// 도는 턴 하나의 승인 요청을 맡는다. 요청마다 ID와 시한을 붙이고, 답이 오면 기다리던 드라이버에게 돌려준다.
import type { ApprovalAnswer, ApprovalRequest, PendingApproval, Refusal } from "../types.js";
import type { ApprovalDecision } from "./driver.js";

export const APPROVAL_TIMEOUT_MS = 60 * 60 * 1000;

export interface ApprovalDeskOptions {
  timeoutMs?: number;
  now?: () => number;
  /** 기다리는 목록이 바뀔 때마다 state.json에 쓴다. 쓰지 못하면 던진다 */
  save: (pending: PendingApproval[]) => Promise<void>;
}

export class ApprovalDesk {
  /** 지휘자가 거절했거나 시한이 지난 요청 */
  readonly refusals: Refusal[] = [];

  constructor(_options: ApprovalDeskOptions) {}

  /** 목록에 올리고 답을 기다린다. TurnInput.requestApproval로 넘긴다. */
  request(_request: ApprovalRequest): Promise<ApprovalDecision> {
    throw new Error("구현되지 않음: ApprovalDesk.request");
  }

  /** 목록에서 뺀 것을 저장한 뒤 드라이버에게 답을 준다. 기다리는 요청이 아니면 아무것도 하지 않고 false. */
  answer(_answer: ApprovalAnswer): Promise<boolean> {
    throw new Error("구현되지 않음: ApprovalDesk.answer");
  }

  /** 시한이 지난 요청을 거절한다. 타이머를 두지 않고 InboxWatcher가 부를 때마다 시각을 본다. */
  expire(): Promise<void> {
    throw new Error("구현되지 않음: ApprovalDesk.expire");
  }

  /** 턴이 중단되거나 끝났다. 남은 요청과 그 뒤의 요청에 모두 aborted로 답한다. */
  close(): void {
    throw new Error("구현되지 않음: ApprovalDesk.close");
  }
}
