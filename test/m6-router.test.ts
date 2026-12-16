import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RouterEngine } from "../src/engine/router.js";
import {
  EngineError,
  type JobResult,
  type JobStatus,
  type Refusal,
  type StartJobInput,
} from "../src/engine/types.js";
import { FakeClock, FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";

const progress = { lastTool: "view_file", toolCalls: 4, lastActivityAt: "2026-12-16T01:00:00Z" };
const refusals: Refusal[] = [{ kind: "write", target: "outside.txt" }];
const grants = { folders: [], domains: ["example.org"] };

class FakeLocal extends FakeEngine {
  override readonly providers = new Set(["gemini"]);

  override async start(input: StartJobInput) {
    const { jobId: old } = await super.start(input);
    const job = this.jobs.get(old);
    if (!job) throw new Error("Missing fixture");
    const jobId = `vc-${randomUUID()}`;
    this.jobs.delete(old);
    this.jobs.set(jobId, job);
    return { jobId };
  }

  override async status(id: string): Promise<JobStatus> {
    return { ...(await super.status(id)), progress, refusals, grants };
  }

  override async result(id: string): Promise<JobResult> {
    return { ...(await super.result(id)), refusals };
  }
}

let local: FakeLocal;
let fallback: FakeEngine;
let router: RouterEngine;
let clock: FakeClock;
let rolesDir: string;
let call: Awaited<ReturnType<typeof connectTools>>;

beforeEach(async () => {
  local = new FakeLocal();
  fallback = new FakeEngine();
  router = new RouterEngine({ local, localProviders: ["gemini"], fallback });
  clock = new FakeClock();
  rolesDir = await temporaryDir();
  call = await connectTools(router, { clock, waitPollMs: 100, waitMaxSeconds: 2, rolesDir });
});

async function start(provider: string) {
  const network = { domains: provider === "gemini" ? grants.domains : [] };
  const { jobId } = await router.start({ provider, network, cwd: rolesDir, prompt: "검토" });
  return jobId;
}

const answer = "검토 완료\n" + "```findings\n[]\n```";

describe("RouterEngine", () => {
  it.each(["codex", "claude", "gemini"])(
    "routes %s by provider and then by ID",
    async (provider) => {
      const owner = provider === "gemini" ? local : fallback;
      const other = owner === local ? fallback : local;
      other.available = false;
      expect(await router.checkMode(provider, "mode-1")).toEqual({ ok: true, mode: "mode-1" });
      const id = await start(provider);
      expect(owner.jobs.has(id)).toBe(true);
      expect(other.startCalls).toBe(0);
      await router.steer(id, "후속");
      expect(owner.jobs.get(id)?.steers).toEqual(["후속"]);
      expect(await router.status(id)).toMatchObject({ jobId: id, provider, state: "running" });
      owner.finish(id, answer);
      expect(await router.result(id)).toMatchObject({ jobId: id, state: "done", text: answer });
      const cancelId = await start(provider);
      expect(await router.cancel(cancelId)).toMatchObject({ state: "cancelled" });
      expect(owner.jobs.get(cancelId)?.state).toBe("cancelled");
    },
  );

  it("keeps malformed vc- IDs on the local engine", async () => {
    fallback.available = false;
    await expect(router.status("vc-../x")).rejects.toMatchObject({ code: "job_not_found" });
    expect(fallback.statusCalls).toBe(0);
  });
});

describe.each(["wait", "gather"])("%s", (tool) => {
  const key = tool === "wait" ? "finished" : "workers";

  it.each(["status", "result"] as const)(
    "separates unavailable at %s from unknown and keeps the accessible result",
    async (method) => {
      const kept = await start("gemini");
      const down = await start("codex");
      const unknown = `vc-${randomUUID()}`;
      local.finish(kept, answer);
      fallback.finish(down, answer);
      if (method === "status") fallback.available = false;
      else
        vi.spyOn(fallback, "result").mockRejectedValue(
          new EngineError("engine_unavailable", "연결 종료"),
        );
      const response = await call(tool, { job_ids: [down, unknown, kept] });
      expect(response).toMatchObject({
        isError: false,
        data: {
          [key]: expect.arrayContaining([
            expect.objectContaining({ job_id: kept, state: "done", refusals }),
          ]),
          unknown: [{ job_id: unknown, error: "job_not_found" }],
          unavailable: [
            { job_id: down, error: "engine_unavailable", message: expect.stringMatching(/\S/) },
          ],
        },
      });
      expect(clock.now()).toBe(0);
    },
  );

  it("continues polling the working engine while the other is offline", async () => {
    const active = await start("claude");
    const down = await start("gemini");
    local.available = false;
    clock.at(200, () => fallback.finish(active, answer));
    expect(await call(tool, { job_ids: [active, down] })).toMatchObject({
      isError: false,
      data: {
        [key]: [{ job_id: active, state: "done", refusals: null }],
        unavailable: [{ job_id: down, error: "engine_unavailable" }],
        unknown: [],
        still_running: [],
      },
    });
    expect(clock.now()).toBe(200);
  });

  it("reports an engine error if nothing was found and any ID was unavailable", async () => {
    fallback.available = false;
    expect(await call(tool, { job_ids: [`vc-${randomUUID()}`, "job-offline"] })).toMatchObject({
      isError: true,
      data: { error: "engine_unavailable" },
    });
  });

  it("handles a missing result separately from an engine error", async () => {
    const lost = await start("gemini");
    const kept = await start("claude");
    local.finish(lost, answer);
    fallback.finish(kept, answer);
    vi.spyOn(local, "result").mockRejectedValue(new EngineError("job_not_found", "삭제된 작업"));
    expect(await call(tool, { job_ids: [lost, kept] })).toMatchObject({
      isError: false,
      data: {
        [key]: expect.arrayContaining([expect.objectContaining({ job_id: kept, state: "done" })]),
        unknown: [{ job_id: lost, error: "job_not_found" }],
        unavailable: [],
      },
    });
  });
});

describe("MCP", () => {
  it("retains valid and invalid role checks when one provider is unavailable", async () => {
    for (const [name, provider, mode] of [
      ["offline", "claude", "plan"],
      ["rin", "gemini", "sandbox"],
      ["unsafe", "gemini", "full-access"],
    ] as const) {
      await writeFile(
        join(rolesDir, `${name}.md`),
        `---\nprovider: ${provider}\nmode: ${mode}\nwhen_to_use: 테스트\n---\n`,
      );
    }
    fallback.available = false;
    const { isError, data } = await call("roles", {});
    expect(isError).toBe(false);
    expect(data?.invalid).toMatchObject([
      { file: "unsafe.md", reason: expect.stringMatching(/\S/) },
    ]);
    expect(data?.roles).toEqual(expect.arrayContaining([expect.objectContaining({ name: "rin" })]));
    expect(data?.message).toContain("offline");
    expect(data?.message).not.toMatch(/rin|unsafe/);
  });

  it.each([
    ["done", 0],
    ["cancelled", 0],
    ["cancelled", 3],
  ] as const)(
    "reports the actual cancel outcome %s and dropped count %i",
    async (state, droppedInstructions) => {
      const job_id = await start("gemini");
      vi.spyOn(local, "cancel").mockResolvedValue({ state, droppedInstructions });
      expect(await call("cancel", { job_id })).toMatchObject({
        isError: false,
        data: { job_id, state, dropped_instructions: droppedInstructions },
      });
    },
  );

  it("returns progress, grants and refusals on status and refusals on result", async () => {
    const job_id = await start("gemini");
    expect(await call("status", { job_id })).toMatchObject({
      isError: false,
      data: {
        job_id,
        state: "running",
        progress: {
          last_tool: progress.lastTool,
          tool_calls: progress.toolCalls,
          last_activity_at: progress.lastActivityAt,
        },
        grants,
        refusals,
      },
    });
    local.finish(job_id, answer);
    expect(await call("result", { job_id })).toMatchObject({
      isError: false,
      data: { job_id, state: "done", text: answer, refusals },
    });
  });

  it("reports null for fields not tracked by the fallback", async () => {
    const job_id = await start("codex");
    expect(await call("status", { job_id })).toMatchObject({
      isError: false,
      data: { job_id, progress: null, grants: null, refusals: null },
    });
    fallback.finish(job_id, answer);
    expect(await call("result", { job_id })).toMatchObject({
      isError: false,
      data: { job_id, refusals: null },
    });
  });
});
