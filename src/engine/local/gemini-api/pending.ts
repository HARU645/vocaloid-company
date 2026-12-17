// 아직 답을 받지 못한 요청. 실패한 interaction은 이어 받을 수 없어서, 다음 턴이 이 요청으로 새로 만든다.
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeWhole } from "../job-store.js";

export class PendingRequests {
  private readonly dir: string;

  constructor(companyHome: string) {
    this.dir = join(companyHome, "gemini-api", "pending");
  }

  async read(jobId: string): Promise<string | null> {
    const saved = await readJson<{ prompt?: unknown }>(this.path(jobId)).catch(() => null);
    return typeof saved?.prompt === "string" ? saved.prompt : null;
  }

  async save(jobId: string, prompt: string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeWhole(this.path(jobId), JSON.stringify({ prompt }));
  }

  async clear(jobId: string): Promise<void> {
    await rm(this.path(jobId), { force: true });
  }

  private path(jobId: string): string {
    return join(this.dir, `${jobId}.json`);
  }
}
