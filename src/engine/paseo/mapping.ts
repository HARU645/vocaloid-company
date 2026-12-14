// Paseo 값을 엔진 값으로 바꾸는 순수 함수. 데몬 없이 단위 테스트한다.
import type { EngineCapabilities, JobState } from "../types.js";

/** Paseo가 우리 일꾼에 붙이는 라벨. 이 라벨이 없는 에이전트는 다루지 않는다. */
export const OWNER_LABEL_KEY = "vocaloid-company";
export const OWNER_LABEL_VALUE = "job";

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

// Paseo는 중단된 에이전트도 idle로 보고한다(2026-12-14 실측). 그래서 중단 여부는 어댑터가 따로 기억한다.
export function toJobState(snapshot: PaseoSnapshotLike, cancelled: boolean): JobState {
  if (cancelled) return "cancelled";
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
