// M15 테스트가 함께 쓰는 도우미. 명세(docs/m15-spec.md)만 보고 썼다.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import type { JobState } from "../src/engine/types.js";
import { FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";
import { pendingApproval } from "./m9-fixtures.js";

export type Call = Awaited<ReturnType<typeof connectTools>>;
export type Data = Record<string, unknown>;

export interface JobSpec {
  provider?: string;
  model?: string;
  role?: string;
  title?: string;
  cliVersion?: string | null;
  state?: JobState;
  updatedAt?: string;
}

export async function setup(engine = new FakeEngine()) {
  const root = await temporaryDir();
  const home = join(root, "company");
  const rolesDir = join(root, "roles");
  await mkdir(home);
  await mkdir(rolesDir);
  const call = await connectTools(engine, { companyHome: home, rolesDir });
  const file = join(home, "records.jsonl");

  async function job(spec: JobSpec = {}) {
    const { jobId } = await engine.start({
      provider: spec.provider ?? "codex",
      ...(spec.model !== undefined ? { model: spec.model } : {}),
      ...(spec.role !== undefined ? { role: spec.role } : {}),
      ...(spec.title !== undefined ? { title: spec.title } : {}),
      cwd: root,
      prompt: "work",
      network: { domains: [] },
    });
    const state = spec.state ?? "done";
    if (state === "done") engine.finish(jobId, "ok");
    else if (state === "failed") engine.fail(jobId, "boom");
    else if (state === "needs_permission") engine.ask(jobId, [pendingApproval()]);
    else if (state === "cancelled") engine.setState(jobId, "cancelled");
    engine.setStatus(jobId, {
      cliVersion: spec.cliVersion ?? null,
      updatedAt: spec.updatedAt ?? new Date().toISOString(),
    });
    return jobId;
  }

  async function evaluate(jobId: string, grade: string, byKind = "conductor", comment?: string) {
    const response = await call("evaluate", {
      job_id: jobId,
      grade,
      by: byKind === "user" ? "하루" : "테토",
      by_kind: byKind,
      ...(comment !== undefined ? { comment } : {}),
    });
    expect(response, JSON.stringify(response.data)).toMatchObject({ isError: false });
    return response.data as Data;
  }

  async function lines(): Promise<Data[]> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      return [];
    }
    return text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Data);
  }

  async function raw(...entries: (Data | string)[]) {
    await appendFile(
      file,
      entries.map((e) => `${typeof e === "string" ? e : JSON.stringify(e)}\n`).join(""),
    );
  }

  async function records(args: Data = {}) {
    const response = await call("records", args);
    expect(response, JSON.stringify(response.data)).toMatchObject({ isError: false });
    return response.data as {
      groups: Data[];
      unevaluated: Data[];
      unevaluated_count: number;
      skipped_lines: number;
    };
  }

  return { engine, root, home, rolesDir, call, file, job, evaluate, lines, raw, records };
}

export function snapshot(patch: Partial<Record<string, string | null>> = {}) {
  return {
    provider: "gemini",
    model: "gemini-4-neon",
    cli_version: "1.5.32",
    role: "engineer",
    title: "pdf2md 표 수정",
    ...patch,
  };
}

export function gradeLine(
  jobId: string,
  grade: string,
  options: {
    at?: string;
    byKind?: string;
    comment?: string | null;
    job?: ReturnType<typeof snapshot>;
  } = {},
) {
  return {
    type: "grade",
    job_id: jobId,
    grade,
    by: "테토",
    by_kind: options.byKind ?? "conductor",
    comment: options.comment ?? null,
    at: options.at ?? new Date().toISOString(),
    job: options.job ?? snapshot(),
  };
}

export function adoptedLine(jobId: string, job = snapshot(), at = new Date().toISOString()) {
  return { type: "adopted", job_id: jobId, commit: "80aa1dc", files: 3, at, job };
}

/** job_grade가 판정 글자인지 판정 줄인지 명세가 정하지 않아서 둘 다 받는다. */
export function gradeOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  return (value as { grade: string }).grade;
}

export function zero() {
  return { A: 0, B: 0, C: 0, F: 0 };
}

export function findGroup(groups: Data[], key: Data): Data | undefined {
  return groups.find((group) => Object.entries(key).every(([k, v]) => group[k] === v));
}
