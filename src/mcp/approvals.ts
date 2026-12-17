// 승인 요청을 지휘자에게 보여 주는 모양과, 허용하기 전에 하루에게 물어야 하는지의 판정. wait, gather, status, approve가 함께 쓴다.
import type { ApprovalRequest, PendingApproval } from "../engine/types.js";

export interface ApprovalView {
  request_id: string;
  kind: ApprovalRequest["kind"];
  command: string | null;
  cwd: string | null;
  files: ApprovalRequest["files"];
  host: string | null;
  reason: string | null;
  requested_at: string;
  expires_at: string;
}

export function approvalView(_approval: PendingApproval): ApprovalView {
  throw new Error("구현되지 않음: approvalView");
}

/** 고치려는 파일이 로그인 정보나 개인 기록이 있는 곳이면 그 이유. 명령은 글자로 판정하지 않는다. */
export function sensitiveRequestReason(
  _request: ApprovalRequest,
  _home?: string,
): Promise<string | null> {
  throw new Error("구현되지 않음: sensitiveRequestReason");
}
