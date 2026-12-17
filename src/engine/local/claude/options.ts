// Claude Agent SDK에 넘기는 옵션과 지시문. 이어 할 때 빠뜨린 권한 옵션은 풀리므로(실측) 턴마다 전부 만든다.
import type { EffortLevel, Options } from "@anthropic-ai/claude-agent-sdk";
import type { Grants } from "../../types.js";
import type { JobRecord } from "../job-store.js";
import type { permissionHandlers } from "./permissions.js";

/** 모델을 생략했을 때 쓴다. CLI의 기본값에 맡기면 버전마다 바뀔 수 있다 */
export const DEFAULT_MODEL = "claude-opus-5-5";

export interface OptionsInput {
  job: JobRecord;
  grants: Grants;
  /** 첫 턴에도 우리가 ID를 정한다. 권한 판정이 이 일의 기록 폴더를 처음부터 알아야 하기 때문이다 */
  conversation: { id: string; resume: boolean };
  effort: EffortLevel | undefined;
  exe: string;
  env: NodeJS.ProcessEnv;
  permissions: ReturnType<typeof permissionHandlers>;
  spawn: NonNullable<Options["spawnClaudeCodeProcess"]>;
}

export function buildOptions(input: OptionsInput): Options {
  const { job, grants, conversation, effort, exe, env, permissions, spawn } = input;
  const open = grants.domains.length > 0;
  const files = ["Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep"];
  return {
    cwd: job.cwd,
    env,
    pathToClaudeCodeExecutable: exe,
    spawnClaudeCodeProcess: spawn,
    model: job.model ?? DEFAULT_MODEL,
    ...(effort === undefined ? {} : { effort }),
    ...(conversation.resume ? { resume: conversation.id } : { sessionId: conversation.id }),
    systemPrompt: { type: "preset", preset: "claude_code", append: job.systemPrompt ?? "" },
    permissionMode: "acceptEdits",
    settingSources: ["project"],
    strictMcpConfig: true,
    mcpServers: {},
    settingsDelivery: "initialize",
    settings: {
      autoMemoryEnabled: false,
      ...(open ? { disableAllHooks: true, disableSkillShellExecution: true } : {}),
    },
    tools: open
      ? ["Task", ...files, "WebFetch"]
      : ["Task", "TaskStop", "Bash", "PowerShell", ...files, "Skill"],
    disallowedTools: open
      ? ["Bash", "PowerShell", "Monitor", "WebSearch"]
      : ["WebFetch", "WebSearch"],
    allowedTools: open ? [] : ["Bash", "PowerShell"],
    additionalDirectories: grants.folders.filter((f) => f.access === "write").map((f) => f.path),
    ...permissions,
  };
}

/** 틀린 값을 주면 CLI가 조용히 medium으로 돌기 때문에(실측) 먼저 거른다. null은 값을 주지 않은 것이다. */
export function parseEffort(
  thinking: string | null,
): { ok: true; effort: EffortLevel | undefined } | { ok: false; reason: string } {
  switch (thinking) {
    case null:
      return { ok: true, effort: undefined };
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return { ok: true, effort: thinking };
    default:
      return {
        ok: false,
        reason: `Claude의 사고 수준 "${thinking}"은 지원하지 않습니다. low, medium, high, xhigh, max 중 하나를 고르세요.`,
      };
  }
}

/** 도메인을 연 턴에만 웹을 읽는 방법을 지시문 앞에 붙인다. 시스템 프롬프트는 첫 턴의 것이 계속 쓰여 나중에 연 도메인을 알릴 수 없다(실측). */
export function turnPrompt(prompt: string, grants: Grants): string {
  if (!grants.domains.length) return prompt;
  return `[웹 페이지는 Agent 도구로 web-fetch 서브에이전트에게 맡겨 읽는다. 직접 WebFetch를 부르면 실패한다. 열린 도메인: ${grants.domains.join(", ")}]\n\n${prompt}`;
}
