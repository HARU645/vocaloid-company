import { describe, expect, it } from "vitest";
import {
  applySystemPrompt,
  CANCELLED_LABEL_KEY,
  isOwnedAgent,
  toJobState,
  withCancelledLabel,
} from "../src/engine/paseo/mapping.js";

describe("Paseo labels", () => {
  it("maps idle to cancelled only when the persisted label is true", () => {
    expect(CANCELLED_LABEL_KEY).toBe("vocaloid-company-cancelled");
    const owned = { "vocaloid-company": "job", team: "reviewers" };
    const cancelled = withCancelledLabel(owned, true);
    expect(cancelled).toEqual({
      "vocaloid-company": "job",
      team: "reviewers",
      [CANCELLED_LABEL_KEY]: "true",
    });
    expect(toJobState({ status: "idle", labels: cancelled })).toBe("cancelled");
    const resumed = withCancelledLabel(cancelled, false);
    expect(resumed).toEqual({
      "vocaloid-company": "job",
      team: "reviewers",
      [CANCELLED_LABEL_KEY]: "false",
    });
    expect(toJobState({ status: "idle", labels: resumed })).toBe("done");
    expect(toJobState({ status: "idle" })).toBe("done");
  });

  it("requires the ownership label even on a cancelled agent", () => {
    const labels = { "vocaloid-company-cancelled": "true" };
    expect(isOwnedAgent({ status: "idle", labels })).toBe(false);
    expect(isOwnedAgent({ status: "idle", labels: { ...labels, "vocaloid-company": "job" } })).toBe(
      true,
    );
  });
});

describe("role system prompts", () => {
  const task = "Review this change.";
  const instruction = "Report findings in Korean.";
  it.each(["codex", "claude", "antigravity"])("passes separate instructions to %s", (provider) => {
    expect(applySystemPrompt(provider, task, instruction)).toEqual({
      prompt: task,
      systemPrompt: instruction,
    });
  });
  it("places instructions before the task for another provider", () => {
    const parts = applySystemPrompt("other-provider", task, instruction);
    expect(parts.prompt).toContain(task);
    expect(parts.prompt).toContain(instruction);
    expect(parts.prompt.indexOf(instruction)).toBeLessThan(parts.prompt.indexOf(task));
    expect(parts.systemPrompt).toBeUndefined();
  });
  it.each(["codex", "other-provider"])(
    "keeps the request unchanged without instructions for %s",
    (provider) => {
      for (const empty of ["", undefined]) {
        expect(applySystemPrompt(provider, task, empty).prompt).toBe(task);
      }
    },
  );
});
