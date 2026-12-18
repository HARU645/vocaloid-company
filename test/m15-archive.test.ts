// M15 명세(docs/m15-spec.md) "지운 작업의 요약" 테스트. 명세만 보고 썼다.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type JobRecord, type JobStateFile, JobStore } from "../src/engine/local/job-store.js";
import { LocalEngine } from "../src/engine/local/local-engine.js";
import type { JobFacts } from "../src/engine/types.js";
import { temporaryDir } from "./m2-fixtures.js";
import { fakeDriver } from "./m9-fixtures.js";
import { type Data, findGroup, gradeLine, setup, snapshot, zero } from "./m15-fixtures.js";

const DAY = 24 * 60 * 60 * 1000;

async function local() {
  const root = await realpath(await temporaryDir());
  const cwd = join(root, "project");
  const home = join(root, "company");
  await mkdir(cwd);
  await mkdir(home);
  const store = new JobStore(home);
  const spawnRunner = vi.fn();
  const engine = new LocalEngine({ store, drivers: [fakeDriver()], spawnRunner });

  /** 실행기 없이 작업 폴더를 만들고 상태 파일을 직접 쓴다. */
  async function seed(options: {
    state: JobStateFile["state"];
    updatedAt: string;
    role?: string | null;
    title?: string | null;
    model?: string | null;
    cliVersion?: string | null;
  }) {
    const job: JobRecord = {
      id: `vc-${randomUUID()}`,
      provider: "gemini",
      model: options.model ?? null,
      thinking: null,
      mode: "sandbox",
      cwd,
      systemPrompt: null,
      title: options.title ?? null,
      role: options.role ?? null,
      cliVersion: options.cliVersion ?? "1.5.0",
      createdAt: options.updatedAt,
      grants: { folders: [], domains: [] },
    };
    await store.create(job, "첫 지시");
    // 첫 지시를 처리한 것으로 옮겨야 남은 지시 없는 끝난 작업이 된다.
    const names = (await store.inbox(job.id)).map(({ name }) => name);
    await store.archive(job.id, names);
    await store.writeState(job.id, {
      state: options.state,
      conversationId: null,
      text: options.state === "done" ? "ok" : null,
      error: options.state === "failed" ? "boom" : null,
      progress: { lastTool: null, toolCalls: 0, lastActivityAt: null },
      refusals: [],
      grants: { folders: [], domains: [] },
      taken: [],
      droppedInstructions: 0,
      updatedAt: options.updatedAt,
    } as JobStateFile);
    return job.id;
  }

  async function startNew() {
    return engine.start({ provider: "gemini", cwd, prompt: "새 일", network: { domains: [] } });
  }

  async function exists(path: string) {
    return stat(path).then(
      () => true,
      () => false,
    );
  }

  const archiveFile = join(home, "archive.jsonl");

  async function archiveLines(): Promise<Data[]> {
    const text = await readFile(archiveFile, "utf8");
    return text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Data);
  }

  return { root, cwd, home, store, engine, seed, startNew, exists, archiveFile, archiveLines };
}

function facts(patch: Partial<JobFacts> = {}): JobFacts {
  return {
    jobId: `vc-${randomUUID()}`,
    state: "done",
    provider: "gemini",
    model: "gemini-4-neon",
    cliVersion: "1.5.32",
    role: "engineer",
    title: "지운 일",
    updatedAt: new Date(Date.now() - 40 * DAY).toISOString(),
    ...patch,
  };
}

describe("archiving old jobs", () => {
  it("writes a JobFacts line to <home>/archive.jsonl before deleting an old job", async () => {
    const l = await local();
    const updatedAt = new Date(Date.now() - 31 * DAY).toISOString();
    const oldId = await l.seed({
      state: "done",
      updatedAt,
      role: "engineer",
      title: "옛 일",
      model: "gemini-4-neon",
      cliVersion: "1.5.32",
    });
    const recentId = await l.seed({
      state: "done",
      updatedAt: new Date(Date.now() - 5 * DAY).toISOString(),
    });

    await l.startNew();

    expect(await l.exists(l.store.dir(oldId))).toBe(false);
    expect(await l.exists(l.store.dir(recentId))).toBe(true);
    expect(await l.archiveLines()).toEqual([
      {
        jobId: oldId,
        state: "done",
        provider: "gemini",
        model: "gemini-4-neon",
        cliVersion: "1.5.32",
        role: "engineer",
        title: "옛 일",
        updatedAt,
      },
    ]);
    expect(await l.engine.archived()).toEqual([
      {
        jobId: oldId,
        state: "done",
        provider: "gemini",
        model: "gemini-4-neon",
        cliVersion: "1.5.32",
        role: "engineer",
        title: "옛 일",
        updatedAt,
      },
    ]);
    await expect(l.engine.status(oldId)).rejects.toMatchObject({ code: "job_not_found" });
  });

  it("keeps the state of failed and cancelled jobs and null fields", async () => {
    const l = await local();
    const updatedAt = new Date(Date.now() - 60 * DAY).toISOString();
    const failed = await l.seed({ state: "failed", updatedAt });
    const cancelled = await l.seed({ state: "cancelled", updatedAt });
    await l.startNew();
    const lines = await l.archiveLines();
    expect(lines).toHaveLength(2);
    expect(lines).toEqual(
      expect.arrayContaining([
        {
          jobId: failed,
          state: "failed",
          provider: "gemini",
          model: null,
          cliVersion: "1.5.0",
          role: null,
          title: null,
          updatedAt,
        },
        expect.objectContaining({ jobId: cancelled, state: "cancelled" }),
      ]),
    );
  });

  it("does not archive or delete a running job, however old", async () => {
    const l = await local();
    const running = await l.seed({
      state: "running",
      updatedAt: new Date(Date.now() - 60 * DAY).toISOString(),
    });
    await l.startNew();
    expect(await l.exists(l.store.dir(running))).toBe(true);
    expect(await l.exists(l.archiveFile)).toBe(false);
    expect(await l.engine.archived()).toEqual([]);
  });

  it("keeps the job folder when the summary cannot be written", async () => {
    const l = await local();
    const oldId = await l.seed({
      state: "done",
      updatedAt: new Date(Date.now() - 31 * DAY).toISOString(),
    });
    await mkdir(l.archiveFile);

    const { jobId } = await l.startNew();

    expect(jobId).toMatch(/^vc-/);
    expect(await l.exists(l.store.dir(oldId))).toBe(true);
    expect(await l.store.listJobIds()).toEqual(expect.arrayContaining([oldId, jobId]));
    expect(await l.engine.status(oldId)).toMatchObject({ jobId: oldId, state: "done" });
  });
});

describe("Engine.archived", () => {
  it("returns [] when archive.jsonl is missing", async () => {
    const l = await local();
    expect(await l.engine.archived()).toEqual([]);
  });

  it("uses the later line for a repeated jobId and skips broken lines", async () => {
    const l = await local();
    const a1 = facts({ title: "처음" });
    const b = facts({ role: null, model: null, cliVersion: null, title: null });
    const a2 = { ...a1, state: "failed" as const, title: "나중" };
    await writeFile(
      l.archiveFile,
      [
        JSON.stringify(a1),
        "not json",
        JSON.stringify(b),
        '{"jobId":"vc-broken","state":"do',
        JSON.stringify(a2),
        "",
      ].join("\n"),
    );
    const listed = await l.engine.archived();
    expect(listed).toHaveLength(2);
    expect(listed).toEqual(expect.arrayContaining([a2, b]));
  });

  it("skips JSON lines that are not job summaries", async () => {
    const l = await local();
    const good = facts();
    await writeFile(
      l.archiveFile,
      ["{}", "null", "[1]", JSON.stringify({ state: "done" }), JSON.stringify(good), ""].join("\n"),
    );
    expect(await l.engine.archived()).toEqual([good]);
  });
});

describe("records with archived jobs", () => {
  it("counts archived done and failed jobs as unevaluated, but not cancelled ones", async () => {
    const t = await setup();
    const done = facts({ provider: "codex", model: "m1", cliVersion: "1.0", role: "engineer" });
    const failed = facts({
      provider: "codex",
      model: "m1",
      cliVersion: "1.0",
      role: "engineer",
      state: "failed",
      updatedAt: new Date(Date.now() - 50 * DAY).toISOString(),
    });
    const cancelled = facts({
      provider: "codex",
      model: "m1",
      cliVersion: "1.0",
      role: "engineer",
      state: "cancelled",
    });
    t.engine.archivedJobs.push(done, failed, cancelled);
    const live = await t.job({
      provider: "codex",
      model: "m1",
      cliVersion: "1.0",
      role: "engineer",
    });

    const data = await t.records();
    expect(data.unevaluated_count).toBe(3);
    expect(data.unevaluated.map((job) => job.job_id)).toEqual([live, done.jobId, failed.jobId]);
    expect(data.unevaluated[1]).toEqual({
      job_id: done.jobId,
      title: done.title,
      role: "engineer",
      provider: "codex",
      model: "m1",
      state: "done",
      finished_at: done.updatedAt,
    });
    expect(data.groups).toEqual([
      expect.objectContaining({
        provider: "codex",
        model: "m1",
        cli_version: "1.0",
        role: "engineer",
        grades: zero(),
        graded: 0,
        unevaluated: 3,
        adopted: 0,
      }),
    ]);
  });

  it("makes a group from archived jobs alone and filters them by role and provider", async () => {
    const t = await setup();
    t.engine.archivedJobs.push(
      facts({ provider: "gemini", role: "analyst" }),
      facts({ provider: "claude", model: null, cliVersion: "2.0", role: "reviewer" }),
    );
    const byRole = await t.records({ group_by: "role" });
    expect(findGroup(byRole.groups, { role: "analyst" })).toMatchObject({ unevaluated: 1 });
    expect(findGroup(byRole.groups, { role: "reviewer" })).toMatchObject({ unevaluated: 1 });

    const claude = await t.records({ provider: "claude" });
    expect(claude.unevaluated_count).toBe(1);
    expect(claude.unevaluated.map((job) => job.provider)).toEqual(["claude"]);
    expect(claude.groups).toHaveLength(1);

    const analyst = await t.records({ role: "analyst" });
    expect(analyst.unevaluated_count).toBe(1);
    expect(analyst.unevaluated[0]).toMatchObject({ role: "analyst", provider: "gemini" });
  });

  it("does not count an archived job with an external grade as unevaluated", async () => {
    const t = await setup();
    const graded = facts();
    const selfOnly = facts();
    t.engine.archivedJobs.push(graded, selfOnly);
    await t.raw(gradeLine(graded.jobId, "B"), gradeLine(selfOnly.jobId, "A", { byKind: "self" }));
    const data = await t.records();
    expect(data.unevaluated_count).toBe(1);
    expect(data.unevaluated.map((job) => job.job_id)).toEqual([selfOnly.jobId]);
    expect(
      findGroup(data.groups, {
        provider: "gemini",
        model: "gemini-4-neon",
        cli_version: "1.5.32",
        role: "engineer",
      }),
    ).toMatchObject({
      grades: { ...zero(), B: 1 },
      graded: 1,
      unevaluated: 1,
      self_grades: { ...zero(), A: 1 },
    });
  });

  it("counts a job that is both live and archived once, using the live job", async () => {
    const t = await setup();
    const live = await t.job({
      provider: "codex",
      model: "m1",
      cliVersion: "1.0",
      role: "engineer",
    });
    t.engine.archivedJobs.push(
      facts({
        jobId: live,
        provider: "claude",
        model: "c1",
        cliVersion: "9.9",
        role: "reviewer",
        state: "failed",
      }),
    );
    const data = await t.records();
    expect(data.unevaluated_count).toBe(1);
    expect(data.unevaluated).toEqual([
      expect.objectContaining({ job_id: live, provider: "codex" }),
    ]);
    expect(data.groups).toEqual([
      expect.objectContaining({ provider: "codex", role: "engineer", unevaluated: 1 }),
    ]);
  });
});

describe("roles record with archived jobs", () => {
  it("includes archived jobs of the same role, provider and model", async () => {
    const t = await setup();
    await writeFile(
      join(t.rolesDir, "engineer.md"),
      "---\nprovider: codex\nwhen_to_use: engineer 일\nmodel: m1\n---\n지시문\n",
    );
    const graded = facts({ provider: "codex", model: "m1", cliVersion: "1.0", role: "engineer" });
    t.engine.archivedJobs.push(
      graded,
      facts({ provider: "codex", model: "m1", cliVersion: "0.9", role: "engineer" }),
      facts({ provider: "codex", model: "m2", cliVersion: "1.0", role: "engineer" }),
    );
    await t.raw(
      gradeLine(graded.jobId, "A", {
        job: snapshot({ provider: "codex", model: "m1", cli_version: "1.0", role: "engineer" }),
      }),
    );
    await t.job({ provider: "codex", model: "m1", cliVersion: "1.1", role: "engineer" });

    const { isError, data } = await t.call("roles", {});
    expect(isError).toBe(false);
    const engineer = ((data?.roles ?? []) as Data[]).find((r) => r.name === "engineer");
    expect(engineer?.record).toBe("A 1 · B 0 · C 0 · F 0 | 평가 1건 · 미평가 2건 · 채택 0건");
  });
});
