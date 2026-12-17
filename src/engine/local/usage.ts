import { open } from "node:fs/promises";
import { join } from "node:path";
import type { TokenUsage, UsageQuery, UsageReport } from "../types.js";
import type { WorkerDriver } from "./driver.js";
import type { JobStore } from "./job-store.js";

export function emptyUsage(): TokenUsage {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
}

function add(total: TokenUsage, delta: TokenUsage): void {
  total.input += delta.input;
  total.cacheRead += delta.cacheRead;
  total.cacheWrite += delta.cacheWrite;
  total.output += delta.output;
  if (delta.requests !== undefined) total.requests = (total.requests ?? 0) + delta.requests;
}

async function readUsage(path: string, driver: WorkerDriver): Promise<TokenUsage> {
  const file = await open(path, "r");
  try {
    const total = emptyUsage();
    const readLine = driver.usageReader();
    for await (const line of file.readLines()) {
      const delta = readLine(line);
      if (delta) add(total, delta);
    }
    return total;
  } finally {
    await file.close();
  }
}

export async function collectUsage(
  store: JobStore,
  drivers: readonly WorkerDriver[],
  { since, jobIds }: UsageQuery,
): Promise<UsageReport> {
  const groups: UsageReport["groups"] = [];
  const unknown: string[] = [];
  for (const id of new Set(jobIds ?? (await store.listJobIds()))) {
    try {
      const job = await store.readJob(id);
      if (!job) {
        if (jobIds) unknown.push(id);
        continue;
      }
      if (!jobIds && Date.parse(job.createdAt) < since.getTime()) {
        const state = await store.readState(id);
        if (!state || Date.parse(state.updatedAt) < since.getTime()) continue;
      }
      const provider = job.provider;
      const model = job.model ?? null;
      const driver = drivers.find((item) => item.provider === provider);
      if (!driver) continue;
      const usage = await readUsage(join(store.dir(id), "events.jsonl"), driver);
      const group = groups.find((item) => item.provider === provider && item.model === model);
      if (group) {
        group.jobs++;
        add(group.usage, usage);
      } else {
        groups.push({ provider, model, jobs: 1, usage });
      }
    } catch {
      // 읽는 도중 지워졌거나 손상된 작업은 전체를 건너뛴다.
    }
  }
  return { since: since.toISOString(), groups, unknown };
}
