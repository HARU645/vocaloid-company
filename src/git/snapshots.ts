// changes가 보여 준 상태의 기록. commit이 "본 것만 담는지" 확인할 때 쓴다.
// 서버가 요청마다 새로 만들어지고 여러 개가 함께 돌아서 메모리 대신 파일에 둔다.
import { createHash } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeWhole } from "../engine/local/job-store.js";
import { ToolError } from "../mcp/tool-result.js";
import type { ChangedFile } from "./changed-files.js";

export interface SnapshotFile extends ChangedFile {
  fingerprint: string;
}

export interface Snapshot {
  root: string;
  head: string | null;
  branch: string | null;
  files: SnapshotFile[];
}

const ID = /^[0-9a-f]{20}$/;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export class SnapshotStore {
  private readonly dir: string;

  constructor(companyHome: string) {
    this.dir = join(companyHome, "snapshots");
  }

  /** 같은 상태면 같은 ID가 나온다. */
  async save(snapshot: Snapshot): Promise<string> {
    const content = JSON.stringify(snapshot);
    const id = createHash("sha256").update(content).digest("hex").slice(0, 20);
    await mkdir(this.dir, { recursive: true });
    await this.removeOld().catch(() => undefined);
    await writeWhole(join(this.dir, `${id}.json`), content);
    return id;
  }

  async load(id: string): Promise<Snapshot> {
    const snapshot = ID.test(id) ? await readJson<Snapshot>(join(this.dir, `${id}.json`)) : null;
    if (snapshot !== null) return snapshot;
    throw new ToolError(
      "invalid_input",
      `snapshot "${id}"를 찾지 못했습니다(7일이 지나면 지워집니다). changes를 다시 불러 받은 값을 그대로 넣으세요.`,
    );
  }

  private async removeOld(): Promise<void> {
    for (const name of await readdir(this.dir)) {
      const path = join(this.dir, name);
      if ((await stat(path)).mtimeMs < Date.now() - KEEP_MS) await rm(path, { force: true });
    }
  }
}
