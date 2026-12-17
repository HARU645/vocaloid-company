// codex app-server가 주고받는 메시지 중 쓰는 칸만 적은 형식. codex-cli 0.177.4에서 확인했다(docs/m9-measured/codex.md).
// 전체 형식은 `codex app-server generate-ts`로 볼 수 있다. 모르는 칸이 늘어도 깨지지 않게 선택 칸으로 둔다.

export type RpcId = number | string;

export interface ThreadSettings {
  cwd: string;
  model: string;
  approvalPolicy: "on-request";
  approvalsReviewer: "user";
  sandbox: "workspace-write";
  config: {
    web_search: "disabled";
    features: { plugins: false; apps: false };
    sandbox_workspace_write: {
      network_access: false;
      writable_roots: string[];
      exclude_tmpdir_env_var: false;
      exclude_slash_tmp: false;
    };
  };
  developerInstructions?: string;
}

/** thread/start와 thread/resume의 응답. 실제로 적용된 값이 들어 있다 */
export interface ThreadResponse {
  thread: { id: string };
  model: string;
  approvalPolicy: unknown;
  approvalsReviewer: string;
  sandbox: { type: string; writableRoots?: string[]; networkAccess?: unknown };
}

export interface TurnStartParams {
  threadId: string;
  input: { type: "text"; text: string; text_elements: [] }[];
  model: string;
  effort?: string;
}

export interface FileChange {
  path: string;
  kind: { type: "add" | "delete" | "update" };
}

export type ThreadItem =
  | { type: "agentMessage"; id: string; text: string; phase: "commentary" | "final_answer" | null }
  | { type: "fileChange"; id: string; changes: FileChange[]; status: string }
  | { type: "commandExecution"; id: string; command: string; status: string }
  | { type: string; id: string };

export interface Turn {
  id: string;
  status: "completed" | "interrupted" | "failed" | "inProgress";
  items: ThreadItem[];
  error: { message: string; codexErrorInfo?: unknown } | null;
}

/** 쓰는 알림. 나머지 이름은 무시한다 */
export interface Notifications {
  "item/started": { threadId: string; turnId: string; item: ThreadItem };
  "item/completed": { threadId: string; turnId: string; item: ThreadItem };
  "turn/completed": { threadId: string; turn: Turn };
}

export interface CommandApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
  command?: string | null;
  cwd?: string | null;
  networkApprovalContext?: { host: string } | null;
}

export interface FileApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
}

export interface ApprovalReply {
  decision: "accept" | "decline" | "cancel";
}

export interface ModelList {
  data: { model: string; isDefault: boolean }[];
}
