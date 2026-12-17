// 일꾼 전용 CLI의 버전 폴더와 지금 쓸 버전. 버전마다 폴더를 나눠 도는 작업의 실행 파일을 바꾸지 않는다.
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeWhole } from "./job-store.js";

const VERSION = /^[0-9][\w.-]*$/;

/** 버전이 폴더 이름이 되므로 형식이 맞는 것만 받는다. */
export function isVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION.test(value);
}

export interface CliSpec {
  /** clis 아래의 폴더 이름. 설치와 업데이트 명령의 이름으로도 쓴다 */
  readonly name: string;
  /** 버전 폴더 기준 실행 파일의 경로 */
  readonly exe: string;
}

export interface CurrentVersion {
  version: string;
  /** 바로 앞에 쓰던 버전. 되돌릴 수 있게 지우지 않는다 */
  previous?: string;
  /** 시험에서 격리가 풀린 것을 봤으면 그 이유. 있으면 새 일을 시작하지 않는다 */
  blocked?: string;
}

/** 격리가 풀린 버전으로 일을 시작하지 않게 하는 안내. 시험용 드라이버는 부르지 않는다. */
export function blockedReason(cli: string, worker: string, current: CurrentVersion): string | null {
  if (current.blocked === undefined) return null;
  return `${cli} ${current.version}의 격리가 시험에서 풀려 ${worker}을 멈췄습니다(${current.blocked}). 이 일은 다른 공급자에게 맡기고 하루에게 알리세요.`;
}

export class CliVersions {
  readonly dir: string;

  constructor(
    companyHome: string,
    private readonly cli: CliSpec,
  ) {
    this.dir = join(companyHome, "clis", cli.name);
  }

  exePath(version: string): string {
    return join(this.dir, version, this.cli.exe);
  }

  async has(version: string): Promise<boolean> {
    return (await stat(this.exePath(version)).catch(() => null))?.isFile() ?? false;
  }

  /** 정한 버전이 없거나 실행 파일이 지워졌으면 null. */
  async current(): Promise<CurrentVersion | null> {
    const current = await readJson<CurrentVersion>(this.currentFile()).catch(() => null);
    return isVersion(current?.version) && (await this.has(current.version)) ? current : null;
  }

  /** 작업은 맡길 때의 버전으로 끝까지 돈다. 그 버전이 지워졌으면 지금 버전을 쓴다. */
  async forJob(version: string | null): Promise<CurrentVersion | null> {
    const current = await this.current();
    if (version === null || current?.version === version) return current;
    return (await this.has(version)) ? { version } : current;
  }

  async setCurrent(current: CurrentVersion): Promise<void> {
    await writeWhole(this.currentFile(), `${JSON.stringify(current, null, 2)}\n`);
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
