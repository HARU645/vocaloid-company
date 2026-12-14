import { describe, expect, it } from "vitest";
import {
  chooseMode,
  isOwnedAgent,
  pickDefaultModel,
  toCapabilities,
  toJobState,
} from "../src/engine/paseo/mapping.js";

// 2026-12-14 Paseo 데몬에서 실측한 모드 목록
const codexModes = [
  { id: "auto", permissionTier: "moderate" },
  { id: "auto-review", permissionTier: "moderate" },
  { id: "full-access", permissionTier: "dangerous", isUnattended: true },
];
const claudeModes = [
  { id: "plan", permissionTier: "planning" },
  { id: "default", permissionTier: "safe" },
  { id: "acceptEdits", permissionTier: "moderate" },
  { id: "auto", permissionTier: "moderate" },
  { id: "bypassPermissions", permissionTier: "dangerous", isUnattended: true },
];
const geminiModes = [
  { id: "default", permissionTier: "safe" },
  { id: "accept-edits", permissionTier: "moderate" },
  { id: "auto", permissionTier: "dangerous" },
  { id: "plan", permissionTier: "safe" },
  { id: "full-access", permissionTier: "dangerous", isUnattended: true },
];

describe("toJobState", () => {
  it("maps Paseo statuses", () => {
    expect(toJobState({ status: "initializing" }, false)).toBe("running");
    expect(toJobState({ status: "running", pendingPermissions: [] }, false)).toBe("running");
    expect(toJobState({ status: "running", pendingPermissions: [{}] }, false)).toBe(
      "needs_permission",
    );
    expect(toJobState({ status: "idle" }, false)).toBe("done");
    expect(toJobState({ status: "error" }, false)).toBe("failed");
    expect(toJobState({ status: "closed" }, false)).toBe("failed");
    expect(toJobState({ status: "something-new" }, false)).toBe("failed");
  });

  it("reports cancelled even though Paseo says idle", () => {
    expect(toJobState({ status: "idle" }, true)).toBe("cancelled");
  });
});

describe("chooseMode", () => {
  it("defaults to the first moderate mode", () => {
    expect(chooseMode(codexModes, undefined)).toEqual({ ok: true, modeId: "auto" });
    expect(chooseMode(claudeModes, undefined)).toEqual({ ok: true, modeId: "acceptEdits" });
    expect(chooseMode(geminiModes, undefined)).toEqual({ ok: true, modeId: "accept-edits" });
  });

  it("falls back to a safe mode when no moderate mode exists", () => {
    expect(chooseMode([{ id: "ro", permissionTier: "safe" }], undefined)).toEqual({
      ok: true,
      modeId: "ro",
    });
  });

  it("refuses dangerous modes, requested or as the only option", () => {
    expect(chooseMode(codexModes, "full-access").ok).toBe(false);
    expect(chooseMode(geminiModes, "auto").ok).toBe(false);
    expect(chooseMode(claudeModes, "bypassPermissions").ok).toBe(false);
    expect(chooseMode([{ id: "yolo", permissionTier: "dangerous" }], undefined).ok).toBe(false);
  });

  it("accepts an existing non-dangerous mode and rejects unknown ones", () => {
    expect(chooseMode(claudeModes, "plan")).toEqual({ ok: true, modeId: "plan" });
    const unknown = chooseMode(codexModes, "nope");
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.reason).toContain("auto, auto-review, full-access");
  });
});

describe("helpers", () => {
  it("picks the default model, else the first", () => {
    expect(pickDefaultModel([{ id: "a" }, { id: "b", isDefault: true }])).toBe("b");
    expect(pickDefaultModel([{ id: "a", isDefault: null }])).toBe("a");
    expect(pickDefaultModel([])).toBeNull();
  });

  it("recognises only agents this server created", () => {
    expect(isOwnedAgent({ status: "idle", labels: { "vocaloid-company": "job" } })).toBe(true);
    expect(isOwnedAgent({ status: "idle", labels: {} })).toBe(false);
    expect(isOwnedAgent({ status: "idle" })).toBe(false);
  });

  it("reports live steering only when the provider says so", () => {
    expect(toCapabilities({ supportsActiveTurnSteering: true }).liveSteer).toBe(true);
    expect(toCapabilities({}).liveSteer).toBe(false);
    expect(toCapabilities(undefined).cancel).toBe(true);
  });
});
