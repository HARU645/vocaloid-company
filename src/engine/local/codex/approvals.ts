// 서버의 승인 요청을 공통 형식으로 바꾸고, 지휘자의 결정을 서버가 아는 답으로 바꾼다.
import type { ApprovalRequest } from "../../types.js";
import type { ApprovalDecision } from "../driver.js";
import type { ApprovalReply, FileChange } from "./protocol.js";

/** 모르는 요청이면 null. filesOf는 같은 itemId로 먼저 온 fileChange의 파일 목록이다(요청에는 경로가 없다). */
export function toApprovalRequest(
  _method: string,
  _params: unknown,
  _filesOf: (itemId: string) => readonly FileChange[],
): ApprovalRequest | null {
  throw new Error("구현되지 않음: toApprovalRequest");
}

export function toReply(_decision: ApprovalDecision): ApprovalReply {
  throw new Error("구현되지 않음: toReply");
}
