// Paseo 값을 엔진 값으로 바꾸는 순수 함수. 데몬 없이 단위 테스트한다.
import type { EngineCapabilities, JobState, NetworkGrant } from "../types.js";

/** Paseo가 우리 일꾼에 붙이는 라벨. 이 라벨이 없는 에이전트는 다루지 않는다. */
export const OWNER_LABEL_KEY = "vocaloid-company";
export const OWNER_LABEL_VALUE = "job";
/** 중단한 일에 붙이는 라벨. 데몬에 남아서 서버를 다시 시작해도 읽힌다 (2026-12-14 실측). */
export const CANCELLED_LABEL_KEY = "vocaloid-company-cancelled";

/** 연 도메인을 남기는 라벨. 값은 도메인을 ","로 이은 문자열이고, 꺼짐은 빈 문자열이다. */
export const NETWORK_LABEL_KEY = "vocaloid-company-network";

/**
 * 지휘자가 쓰는 공급자 이름 → Paseo에 보내는 일꾼 전용 공급자 이름.
 * 일꾼 전용 공급자는 MCP 서버와 플러그인이 없는 설정 폴더를 써서, 하루의 전역 도구가 일꾼에게 넘어가지 않는다 (2026-12-14 실측).
 */
export const WORKER_PROVIDERS: Readonly<Record<string, string>> = {
  codex: "vc-codex",
  claude: "vc-claude",
};

/**
 * 사람 대신 자동 판정이 권한 요청을 승인하는 모드. 샌드박스 밖 실행은 하루가 Paseo 앱에서 직접 승인해야 하므로 쓰지 않는다.
 * Codex auto-review는 네트워크 권한 상승을 자동 승인했다 (2026-12-14 실측). Claude auto는 실측하지 않았지만 같은 성격이다.
 */
const UNSUPERVISED_MODES: Readonly<Record<string, readonly string[]>> = {
  codex: ["auto-review"],
  claude: ["auto"],
};

/** 무인 승인 모드면 거절 사유, 아니면 null. provider는 지휘자가 쓰는 이름이다. */
export function unsupervisedModeRefusal(provider: string, modeId: string): string | null {
  if (
    !(Object.hasOwn(UNSUPERVISED_MODES, provider) && UNSUPERVISED_MODES[provider]?.includes(modeId))
  ) {
    return null;
  }
  return `권한 모드 "${modeId}"는 권한 요청을 사람 대신 자동으로 승인해서 쓸 수 없습니다. mode를 생략하거나 다른 모드를 고르세요.`;
}

// config.systemPrompt가 일꾼에게 닿는 것을 확인한 공급자 (2026-12-14 실측). 나머지는 prompt 앞에 붙인다.
const SYSTEM_PROMPT_PROVIDERS: ReadonlySet<string> = new Set(["codex", "claude", "antigravity"]);

export interface PaseoModeInfo {
  id: string;
  permissionTier?: string | undefined;
  isUnattended?: boolean | undefined;
}

export interface PaseoSnapshotLike {
  status: string;
  pendingPermissions?: readonly unknown[] | undefined;
  lastError?: string | undefined;
  labels?: Record<string, string> | undefined;
  capabilities?: Record<string, boolean | undefined> | undefined;
}

export function isOwnedAgent(snapshot: PaseoSnapshotLike): boolean {
  return snapshot.labels?.[OWNER_LABEL_KEY] === OWNER_LABEL_VALUE;
}

export function hasCancelledLabel(snapshot: PaseoSnapshotLike): boolean {
  return snapshot.labels?.[CANCELLED_LABEL_KEY] === "true";
}

/** 중단 라벨을 켜거나 끈 라벨 전체. 데몬이 라벨을 합치든 바꾸든 소유 라벨과 네트워크 라벨이 남도록 기존 라벨을 함께 보낸다. */
export function withCancelledLabel(
  labels: Record<string, string> | undefined,
  cancelled: boolean,
): Record<string, string> {
  return { ...labels, [CANCELLED_LABEL_KEY]: cancelled ? "true" : "false" };
}

// Paseo는 중단된 에이전트도 idle로 보고한다(2026-12-14 실측). 그래서 중단 여부는 라벨로 남기고 여기서 읽는다.
// cancelledInProcess는 라벨 쓰기가 실패했을 때를 대비해 어댑터가 메모리에 기억한 값이다.
export function toJobState(snapshot: PaseoSnapshotLike, cancelledInProcess = false): JobState {
  if (cancelledInProcess || hasCancelledLabel(snapshot)) return "cancelled";
  switch (snapshot.status) {
    case "initializing":
    case "running":
      return (snapshot.pendingPermissions?.length ?? 0) > 0 ? "needs_permission" : "running";
    case "idle":
      return "done";
    default:
      // "error", "closed", 그리고 앞으로 생길 모르는 상태
      return "failed";
  }
}

export function toCapabilities(flags: PaseoSnapshotLike["capabilities"]): EngineCapabilities {
  return {
    liveSteer: flags?.supportsActiveTurnSteering === true,
    cancel: true,
  };
}

export interface PromptParts {
  prompt: string;
  systemPrompt?: string;
}

/** 역할 지시문을 시스템 프롬프트로 넘길지, prompt 앞에 붙일지 공급자에 따라 정한다. */
export function applySystemPrompt(
  provider: string,
  prompt: string,
  systemPrompt: string | undefined,
): PromptParts {
  const role = systemPrompt?.trim();
  if (!role) return { prompt };
  if (SYSTEM_PROMPT_PROVIDERS.has(provider)) return { prompt, systemPrompt: role };
  return { prompt: `[역할 지시문 시작]\n${role}\n[역할 지시문 끝]\n\n${prompt}` };
}

export function isDangerousMode(mode: PaseoModeInfo): boolean {
  return mode.permissionTier === "dangerous" || mode.isUnattended === true;
}

/** SDK는 "공급자/모델" 형식만 받으므로, 모델을 생략하면 공급자가 기본으로 표시한 모델을 쓴다. */
export function pickDefaultModel(
  models: readonly { id: string; isDefault?: boolean | null | undefined }[],
): string | null {
  return (models.find((m) => m.isDefault === true) ?? models[0])?.id ?? null;
}

export type ModeChoice = { ok: true; modeId: string } | { ok: false; reason: string };

/**
 * 권한 모드를 고른다. 위험 단계(네트워크 전체 + 쓰기, 확인 없는 실행)는 거절한다.
 * 생략하면 무인 실행이 멈추지 않도록 moderate 단계를 먼저, 없으면 safe 단계를 고른다.
 */
export function chooseMode(
  modes: readonly PaseoModeInfo[],
  requested: string | undefined,
): ModeChoice {
  if (requested !== undefined) {
    const found = modes.find((m) => m.id === requested);
    if (!found) {
      return {
        ok: false,
        reason: `권한 모드 "${requested}"가 이 공급자에 없습니다. 사용할 수 있는 모드: ${modes.map((m) => m.id).join(", ")}.`,
      };
    }
    if (isDangerousMode(found)) {
      return {
        ok: false,
        reason: `권한 모드 "${requested}"는 위험 단계라서 지금은 쓸 수 없습니다. mode를 생략하거나 다른 모드를 고르세요.`,
      };
    }
    return { ok: true, modeId: found.id };
  }
  const usable = modes.filter((m) => !isDangerousMode(m));
  const pick =
    usable.find((m) => m.permissionTier === "moderate") ??
    usable.find((m) => m.permissionTier === "safe");
  if (!pick) {
    return {
      ok: false,
      reason: "이 공급자에는 무인 실행에 쓸 안전한 권한 모드가 없습니다. mode를 직접 지정하세요.",
    };
  }
  return { ok: true, modeId: pick.id };
}

export function toPaseoProvider(provider: string): string | null {
  return Object.hasOwn(WORKER_PROVIDERS, provider) ? (WORKER_PROVIDERS[provider] ?? null) : null;
}

export function fromPaseoProvider(paseoProvider: string): string {
  const found = Object.entries(WORKER_PROVIDERS).find(([, paseo]) => paseo === paseoProvider);
  return found ? found[0] : paseoProvider;
}

/** 일꾼 전용 설정이 없는 공급자(WORKER_PROVIDERS에 없는 이름)를 거절하는 사유. */
export function providerRefusal(provider: string): string {
  if (provider === "antigravity") {
    return "Paseo를 거치는 Gemini(antigravity)는 맡길 수 없습니다. 웹 검색을 끌 수 없고 파일 쓰기를 가둘 수 없기 때문입니다(2026-12-14 실측). 공급자를 gemini로 바꾸세요.";
  }
  return `공급자 "${provider}"는 일꾼 전용 설정이 없어 맡길 수 없습니다. codex, claude, gemini 중에서 고르세요.`;
}

export function networkLabelValue(grant: NetworkGrant): string {
  return grant.domains.join(",");
}

export function readNetworkLabel(labels: Record<string, string> | undefined): NetworkGrant | null {
  const value = labels?.[NETWORK_LABEL_KEY];
  if (value === undefined) return null;
  return { domains: value === "" ? [] : value.split(",") };
}

export interface PaseoToolPolicy {
  preapproved: ({ kind: "mcp"; server: string; tool: string } | { kind: "tool"; name: string })[];
  unmatched?: "deny" | "ask";
  denyMessage?: string;
}

/** Claude의 셸 도구. Windows에서는 Claude 샌드박스가 동작하지 않아 셸의 네트워크를 막을 수 없다. */
const CLAUDE_SHELL_TOOLS = ["Bash", "PowerShell"] as const;

const CLAUDE_DENY_MESSAGE =
  "이 작업에 허용되지 않은 요청이라 자동으로 거절했습니다. 승인을 기다리지 말고 허용된 방법으로 계속하세요. 마지막 답변에 거절된 요청과 그 때문에 하지 못한 일을 적으세요.";

export type NetworkPlan =
  | { ok: true; providerOptions: Record<string, unknown>; toolPolicy?: PaseoToolPolicy }
  | { ok: false; reason: string };

/**
 * 공급자별 잠금 설정을 만든다. provider는 지휘자가 쓰는 이름이다.
 * 절대 선(웹을 읽는 일꾼에게 셸을 주지 않음)을 지킬 수단이 실측으로 확인된 조합만 ok로 돌린다.
 * Claude의 허용 밖 요청은 자동으로 거절하고, Codex의 샌드박스 밖 실행만 사람의 승인으로 넘긴다.
 */
export function planWorker(provider: string, cwd: string, network: NetworkGrant): NetworkPlan {
  if (provider === "codex") {
    if (network.domains.length > 0) {
      return {
        ok: false,
        reason:
          "Codex 일꾼에게는 v1에서 인터넷을 열 수 없습니다. 도메인 제한 프록시를 거친 HTTPS 연결이 실패하기 때문입니다(2026-12-14 실측). 인터넷이 필요한 일은 claude에게 맡기세요.",
      };
    }
    return {
      ok: true,
      providerOptions: {
        web_search: "disabled",
        // 샌드박스 밖 권한 상승은 Paseo 앱의 승인 요청으로 하루에게 간다 (2026-12-15 실측, auto 모드).
        approval_policy: "on-request",
        // Paseo 경유 Codex는 이 값이 없으면 작업 폴더에도 쓰지 못한다 (2026-12-14 실측).
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: { writable_roots: [cwd], network_access: false },
      },
    };
  }
  if (provider === "claude") {
    // 묻는 요청을 남기지 않는다. 물으면 셸 명령마다 Paseo 알림이 떴다 (2026-12-16 실측).
    if (network.domains.length === 0) {
      return {
        ok: true,
        providerOptions: {},
        toolPolicy: {
          preapproved: CLAUDE_SHELL_TOOLS.map((name) => ({ kind: "tool", name })),
          unmatched: "deny",
          denyMessage: CLAUDE_DENY_MESSAGE,
        },
      };
    }
    // 웹 페이지 속 지시문에 속은 일꾼이 PC에서 명령을 실행하지 못하게 셸을 도구 목록에서 뺀다.
    return {
      ok: true,
      providerOptions: {
        disallowedTools: [...CLAUDE_SHELL_TOOLS, "Monitor"],
        settings: {
          permissions: { allow: network.domains.map((domain) => `WebFetch(domain:${domain})`) },
        },
      },
      toolPolicy: { preapproved: [], unmatched: "deny", denyMessage: CLAUDE_DENY_MESSAGE },
    };
  }
  return { ok: false, reason: providerRefusal(provider) };
}

/**
 * steer로 다시 돌려도 되는 일인지 본다. 거절 사유 또는 null.
 * M4 이전에 맡긴 일과 기본 공급자로 만든 일은 잠금 설정 없이 돌았으므로, 새 턴을 열면 절대 선을 지킬 수 없다.
 */
export function steerRefusal(agent: {
  provider: string;
  labels?: Record<string, string> | undefined;
  currentModeId?: string | null | undefined;
}): string | null {
  const provider = fromPaseoProvider(agent.provider);
  const locked =
    toPaseoProvider(provider) === agent.provider && readNetworkLabel(agent.labels) !== null;
  const mode = agent.currentModeId ?? null;
  if (locked && (mode === null || unsupervisedModeRefusal(provider, mode) === null)) return null;
  return "이 작업은 인터넷 잠금 설정 없이 시작된 작업(M4 이전 작업 등)이라 지시를 덧붙일 수 없습니다. 같은 지시로 새로 맡기세요.";
}
