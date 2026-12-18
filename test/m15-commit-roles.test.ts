// M15 명세(docs/m15-spec.md) 기반 테스트: commit의 채택 기록과 roles의 record 칸.
// 명세만 보고 썼다.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { JobStatus } from "../src/engine/types.js";
import { FakeEngine } from "./fake-engine.js";
import { put, repository } from "./m7-fixtures.js";
import { type Data, setup } from "./m15-fixtures.js";

vi.setConfig({ testTimeout: 20_000 });

async function recordLines(companyHome: string): Promise<Data[]> {
  let text: string;
  try {
    text = await readFile(join(companyHome, "records.jsonl"), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Data);
}

async function finishedJob(repo: Awaited<ReturnType<typeof repository>>) {
  const { jobId } = await repo.engine.start({
    provider: "codex",
    model: "gpt-x",
    role: "engineer",
    title: "고치기",
    cwd: repo.cwd,
    prompt: "edit",
    network: { domains: [] },
  });
  repo.engine.finish(jobId, "ok");
  repo.engine.setStatus(jobId, { cliVersion: "0.9.1" });
  return jobId;
}

describe("commit adoption", () => {
  it("records an adopted line when committing by job_id", async () => {
    const repo = await repository();
    const { cwd, changes, call, companyHome, git } = repo;
    await put(cwd, "base");
    repo.save();
    const jobId = await finishedJob(repo);
    await put(cwd, "a.txt");
    await put(cwd, "b.txt");
    const { snapshot } = await changes({ job_id: jobId });
    const before = Date.now();
    const response = await call("commit", {
      job_id: jobId,
      snapshot,
      files: ["a.txt", "b.txt"],
      message: "채택",
    });
    expect(response, JSON.stringify(response.data)).toMatchObject({ isError: false });
    expect(response.data).not.toHaveProperty("record_error");
    const head = git("rev-parse", "HEAD");
    const lines = await recordLines(companyHome);
    expect(lines).toEqual([
      {
        type: "adopted",
        job_id: jobId,
        commit: expect.any(String),
        files: 2,
        at: expect.any(String),
        job: {
          provider: "codex",
          model: "gpt-x",
          cli_version: "0.9.1",
          role: "engineer",
          title: "고치기",
        },
      },
    ]);
    const commit = lines[0]?.commit as string;
    expect(commit.length).toBeGreaterThanOrEqual(7);
    expect(head.startsWith(commit)).toBe(true);
    expect(Date.parse(lines[0]?.at as string)).toBeGreaterThanOrEqual(before - 1000);

    const listed = await call("records", {});
    expect(listed.data?.groups).toEqual([
      expect.objectContaining({ provider: "codex", role: "engineer", adopted: 1, unevaluated: 1 }),
    ]);

    await put(cwd, "c.txt");
    const second = await changes({ job_id: jobId });
    expect(
      (
        await call("commit", {
          job_id: jobId,
          snapshot: second.snapshot,
          files: ["c.txt"],
          message: "한 번 더",
        })
      ).isError,
    ).toBe(false);
    expect(await recordLines(companyHome)).toHaveLength(2);
    expect((await call("records", {})).data?.groups).toEqual([
      expect.objectContaining({ adopted: 1 }),
    ]);
  });

  it("does not record a commit by cwd or a push-only call", async () => {
    const repo = await repository();
    const { cwd, changes, call, companyHome, remote, save } = repo;
    await put(cwd, "base");
    save();
    await remote();
    const jobId = await finishedJob(repo);
    await put(cwd, "chosen");
    const { snapshot } = await changes();
    const committed = await call("commit", {
      cwd,
      snapshot,
      files: ["chosen"],
      message: "직접",
      push: true,
    });
    expect(committed, JSON.stringify(committed.data)).toMatchObject({ isError: false });
    expect(await recordLines(companyHome)).toEqual([]);

    await put(cwd, "later");
    save("later");
    expect((await call("commit", { cwd, push: true })).isError).toBe(false);
    await put(cwd, "more");
    save("more");
    await call("commit", { job_id: jobId, push: true });
    expect(await recordLines(companyHome)).toEqual([]);
  });

  it("keeps the commit result and adds record_error when recording fails", async () => {
    const repo = await repository();
    const { cwd, changes, call, companyHome, git } = repo;
    await put(cwd, "base");
    repo.save();
    const jobId = await finishedJob(repo);
    await mkdir(join(companyHome, "records.jsonl"));
    await put(cwd, "chosen");
    const { snapshot } = await changes({ job_id: jobId });
    const response = await call("commit", {
      job_id: jobId,
      snapshot,
      files: ["chosen"],
      message: "기록 실패",
    });
    const head = git("rev-parse", "HEAD");
    expect(response, JSON.stringify(response.data)).toMatchObject({
      isError: false,
      data: { commit: head, files: ["chosen"] },
    });
    expect(response.data?.record_error).toBeTruthy();
    expect(git("log", "-1", "--format=%s")).toBe("기록 실패");
  });
});

describe("roles record", () => {
  async function role(rolesDir: string, name: string, provider: string, model?: string) {
    await writeFile(
      join(rolesDir, `${name}.md`),
      `---\nprovider: ${provider}\nwhen_to_use: ${name} 일\n${model ? `model: ${model}\n` : ""}---\n지시문\n`,
    );
  }

  function recordOf(data: Data | undefined, name: string) {
    const roles = (data?.roles ?? []) as Data[];
    const found = roles.find((r) => r.name === name);
    expect(found, JSON.stringify(data)).toBeDefined();
    return found?.record;
  }

  it("counts only jobs with the same role, provider and model, merging CLI versions", async () => {
    const t = await setup();
    await role(t.rolesDir, "engineer", "codex", "m1");
    await role(t.rolesDir, "reviewer", "claude");
    await role(t.rolesDir, "idle", "gemini", "g1");

    const e1 = await t.job({ role: "engineer", model: "m1", cliVersion: "1.0" });
    const e2 = await t.job({ role: "engineer", model: "m1", cliVersion: "1.1" });
    await t.job({ role: "engineer", model: "m1", cliVersion: "1.1" });
    const otherModel = await t.job({ role: "engineer", model: "m2" });
    const noModel = await t.job({ role: "engineer" });
    const otherProvider = await t.job({ provider: "claude", role: "engineer", model: "m1" });
    await t.evaluate(e1, "A");
    await t.evaluate(e2, "C", "user", "다시");
    await t.evaluate(e2, "B", "self");
    for (const id of [otherModel, noModel, otherProvider]) await t.evaluate(id, "F", "user", "x");

    const r1 = await t.job({ provider: "claude", role: "reviewer" });
    await t.job({ provider: "claude", role: "reviewer", model: "c-big" });
    await t.evaluate(r1, "B");

    const { isError, data } = await t.call("roles", {});
    expect(isError).toBe(false);
    expect(recordOf(data, "engineer")).toBe(
      "A 1 · B 0 · C 1 · F 0 | 평가 2건 · 미평가 1건 · 채택 0건 · 자기평가 1건",
    );
    expect(recordOf(data, "reviewer")).toBe(
      "A 0 · B 1 · C 0 · F 0 | 평가 1건 · 미평가 0건 · 채택 0건",
    );
    expect(recordOf(data, "idle")).toBe("기록 없음");
  });

  it("sets record to null without failing when the record file cannot be read", async () => {
    const t = await setup();
    await role(t.rolesDir, "engineer", "codex");
    await mkdir(t.file);
    const response = await t.call("roles", {});
    expect(response.isError).toBe(false);
    expect(recordOf(response.data, "engineer")).toBeNull();
  });

  it("sets record to null without failing when the job list cannot be read", async () => {
    class BrokenRecent extends FakeEngine {
      override async recent(): Promise<JobStatus[]> {
        throw new Error("작업 목록을 읽지 못했습니다.");
      }
    }
    const t = await setup(new BrokenRecent());
    await role(t.rolesDir, "engineer", "codex");
    const response = await t.call("roles", {});
    expect(response.isError).toBe(false);
    expect(recordOf(response.data, "engineer")).toBeNull();
  });
});
