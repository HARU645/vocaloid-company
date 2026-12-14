// Paseo 값을 엔진 값으로 바꾸는 순수 함수. 데몬 없이 단위 테스트한다.
import type { EngineCapabilities, JobState } from "../types.js";

/** Paseo가 우리 일꾼에 붙이는 라벨. 이 라벨이 없는 에이전트는 다루지 않는다. */
export const OWNER_LABEL_KEY = "vocaloid-company";
export const OWNER_LABEL_VALUE = "job";
/** 중단한 일에 붙이는 라벨. 데몬에 남아서 서버를 다시 시작해도 읽힌다 (2026-12-14 실측). */
export const CANCELLED_LABEL_KEY = "vocaloid-company-cancelled";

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

/** 중단 라벨을 켜거나 끈 라벨 전체. 데몬이 라벨을 합치든 바꾸든 소유 라벨이 남도록 기존 라벨을 함께 보낸다. */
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
 * 권한 모드를 고른다. 위험 단계(네트워크 전체 + 쓰기, 확인 없는 실행)는 M4의 권한 검사가 생길 때까지 거절한다.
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
