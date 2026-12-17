// Claude의 도구 호출을 허용할지 정한다. 규칙은 judgeTool 하나에 두고 훅과 콜백이 함께 쓴다.
// 콜백만 쓰면 내장 허용 사이트와 settings의 허용 규칙이 빠져나간다(실측).
import type { CanUseTool, Options } from "@anthropic-ai/claude-agent-sdk";
import type { Grants, Refusal } from "../../types.js";

export interface PermissionScope {
  /** 실제 경로 */
  cwd: string;
  grants: Grants;
  /** CLAUDE_CONFIG_DIR의 실제 경로 */
  configDir: string;
  /** 이 일의 대화 ID. claude가 긴 도구 결과를 설정 폴더의 이 이름 아래에 두고 다시 읽는다 */
  conversationId: string;
  /** 로그인 정보 폴더를 찾을 사용자 폴더. 생략하면 이 PC의 홈 */
  userHome?: string;
}

export interface ToolCall {
  /** 훅과 콜백이 주는 이름. 서브에이전트는 Task가 아니라 Agent로 온다(실측) */
  tool: string;
  input: Record<string, unknown>;
}

/** reason은 일꾼이 읽는 글이다 */
export type Verdict = { allow: true } | { allow: false; reason: string; refusal: Refusal };

export function judgeTool(_call: ToolCall, _scope: PermissionScope): Promise<Verdict> {
  throw new Error("구현되지 않음: judgeTool");
}

/** judgeTool을 SDK에 넘길 모양으로 감싼다. 거절할 때마다 onRefusal을 부른다. */
export function permissionHandlers(
  _scope: PermissionScope,
  _onRefusal: (refusal: Refusal) => void,
): { hooks: NonNullable<Options["hooks"]>; canUseTool: CanUseTool } {
  throw new Error("구현되지 않음: permissionHandlers");
}
