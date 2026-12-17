// 승인 요청을 지휘자에게 보여 주는 모양과, 허용하기 전에 하루에게 물어야 하는지의 판정. wait, gather, status, approve가 함께 쓴다.
import { sensitiveReason } from "../approval/sensitive-folders.js";
import type { ApprovalRequest, PendingApproval } from "../engine/types.js";
import { realTarget } from "../paths.js";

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

export function approvalView(approval: PendingApproval): ApprovalView {
  return {
    request_id: approval.id,
    kind: approval.kind,
    command: approval.command,
    cwd: approval.cwd,
    files: approval.files,
    host: approval.host,
    reason: approval.reason,
    requested_at: approval.requestedAt,
    expires_at: approval.expiresAt,
  };
}

/** 고치려는 파일이 로그인 정보나 개인 기록이 있는 곳이면 그 이유. 명령은 글자로 판정하지 않는다. */
export async function sensitiveRequestReason(
  request: ApprovalRequest,
  home?: string,
): Promise<string | null> {
  if (request.kind !== "file_change") return null;
  for (const { path } of request.files) {
    // 민감한 폴더 안의 링크 자체를 지우는 경우와 밖에서 링크를 따라 들어가는 경우를 모두 본다.
    const reason = sensitiveReason(path, home) ?? sensitiveReason(await realTarget(path), home);
    if (reason !== null) return reason;
  }
  return null;
}
