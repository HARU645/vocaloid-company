// 지운 작업의 요약. 작업 폴더는 30일 뒤 지우지만, 몇 건이 끝났는지는 기록부의 분모라 남긴다.
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { JobFacts } from "../types.js";
import { isMissing, type JobRecord, type JobStateFile } from "./job-store.js";

export function archivePath(home: string): string {
  return join(home, "archive.jsonl");
}

export function factsOf(job: JobRecord, state: JobStateFile): JobFacts {
  return {
    jobId: job.id,
    state: state.state,
    provider: job.provider,
    model: job.model,
    cliVersion: job.cliVersion ?? null,
    role: job.role ?? null,
    title: job.title,
    updatedAt: state.updatedAt,
  };
}

export async function archiveJob(home: string, facts: JobFacts): Promise<void> {
  await appendFile(archivePath(home), `${JSON.stringify(facts)}\n`);
}

/** 지우기가 실패해 같은 작업이 두 번 남았으면 나중 줄을 쓴다. 깨진 줄은 건너뛴다. */
export async function readArchive(home: string): Promise<JobFacts[]> {
  let text: string;
  try {
    text = await readFile(archivePath(home), "utf8");
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const byId = new Map<string, JobFacts>();
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      const facts = JSON.parse(line) as JobFacts;
      if (typeof facts?.jobId === "string" && typeof facts.provider === "string") {
        byId.set(facts.jobId, facts);
      }
    } catch {
      // 반쯤 쓴 줄
    }
  }
  return [...byId.values()];
}
