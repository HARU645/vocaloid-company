// 린 전용 agy의 버전 폴더와 지금 쓸 버전. 버전마다 폴더를 나눠 도는 작업의 실행 파일을 바꾸지 않는다.
import { execFile } from "node:child_process";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { readJson, writeWhole } from "../job-store.js";

const VERSION = /^[0-9][\w.-]*$/;

/** 버전이 폴더 이름이 되므로 형식이 맞는 것만 받는다. */
export function isVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION.test(value);
}

export interface CurrentVersion {
  version: string;
  /** 바로 앞에 쓰던 버전. 되돌릴 수 있게 지우지 않는다 */
  previous?: string;
  /** 시험에서 격리가 풀린 것을 봤으면 그 이유. 있으면 새 일을 시작하지 않는다 */
  blocked?: string;
}

export class AgyVersions {
  readonly dir: string;

  constructor(companyHome: string) {
    this.dir = join(companyHome, "clis", "agy");
  }

  exePath(version: string): string {
    return join(this.dir, version, "agy.exe");
  }

  async has(version: string): Promise<boolean> {
    return (await stat(this.exePath(version)).catch(() => null))?.isFile() ?? false;
  }

  /** 정한 버전이 없거나 실행 파일이 지워졌으면 null. */
  async current(): Promise<CurrentVersion | null> {
    const current = await readJson<CurrentVersion>(this.currentFile()).catch(() => null);
    return isVersion(current?.version) && (await this.has(current.version)) ? current : null;
  }

  async setCurrent(current: CurrentVersion): Promise<void> {
    await writeWhole(this.currentFile(), `${JSON.stringify(current, null, 2)}\n`);
  }

  /** 실행 파일이 스스로 밝히는 버전. 실행되지 않으면 던진다. */
  async reportedVersion(version: string): Promise<string> {
    const { stdout } = await promisify(execFile)(this.exePath(version), ["--version"], {
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      timeout: 60_000,
      windowsHide: true,
    });
    return stdout.trim();
  }

  /** keep에 없는 버전을 지운다. */
  async prune(keep: ReadonlySet<string>): Promise<void> {
    for (const entry of await readdir(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isVersion(entry.name) || keep.has(entry.name)) continue;
      await this.remove(entry.name);
    }
  }

  /** 실행 중이라 못 지우면 남겨 둔다. 다음 업데이트 때 다시 지운다. */
  async remove(version: string): Promise<void> {
    await rm(join(this.dir, version), { recursive: true, force: true }).catch(() => undefined);
  }

  private currentFile(): string {
    return join(this.dir, "current.json");
  }
}
