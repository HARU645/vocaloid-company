// 일꾼 CLI를 최신으로 바꾼다. 시험을 통과한 버전만 쓰고, 떨어지면 쓰던 버전을 그대로 둔다.
// CLI마다 다른 것(배포 목록, 받은 파일 배치, 시험)은 드라이버 폴더의 CliUpdater가 준다.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { NoticeStore } from "../../notices.js";
import type { CliVersions, CurrentVersion } from "./cli-versions.js";
import { JobStore, readJson, writeWhole } from "./job-store.js";
import { acquireLock, isLocked } from "./lock.js";
import type { SelftestReport } from "./selftest-kit.js";

export interface CliRelease {
  version: string;
}

export interface CliUpdater<R extends CliRelease = CliRelease> {
  /** clis와 notices 아래의 이름 */
  readonly cli: string;
  /** 알림 글에 쓰는 일꾼 이름 */
  readonly worker: string;
  /** 쓰던 버전도 떨어졌을 때 하루가 확인할 것 */
  readonly accountHint: string;
  /** 새 버전이 떨어졌을 때 고칠 곳 */
  readonly rejectedHint: string;
  versions(companyHome: string): CliVersions;
  latest(fetcher: typeof fetch): Promise<R>;
  /** 받아서 버전 폴더에 넣는다. 실패하면 버전 폴더와 임시 파일을 남기지 않고 던진다 */
  install(release: R, versions: CliVersions, fetcher: typeof fetch): Promise<void>;
  /** 진짜 CLI를 실제 작업과 같은 드라이버로 시험한다 */
  selftest(
    companyHome: string,
    version: string,
    onRaw: (line: string) => void,
  ): Promise<SelftestReport>;
}

export interface UpdateOptions {
  companyHome: string;
  notices: NoticeStore;
  /** 한 버전을 실제로 시험한다 */
  test: (version: string) => Promise<SelftestReport>;
  log: (message: string) => void;
  /** 전에 떨어진 버전도 다시 시험한다. 드라이버를 고친 뒤에 쓴다 */
  retry?: boolean;
  fetcher?: typeof fetch;
}

/** inconclusive: 쓰던 버전도 떨어져 새 버전 탓인지 알 수 없음. 다음에 다시 시험한다 */
export type UpdateOutcome = "busy" | "up_to_date" | "updated" | "rejected" | "inconclusive";

interface Rejected {
  version: string;
  problems: string[];
  at: string;
}

export async function updateCli<R extends CliRelease>(
  updater: CliUpdater<R>,
  options: UpdateOptions,
): Promise<UpdateOutcome> {
  const lock = await acquireLock(`vc-update-${updater.cli}`);
  if (!lock) return "busy";
  const { notices } = options;
  try {
    const { outcome, message } = await update(updater, options);
    await notices.write(updater.cli, {
      message,
      checkedAt: new Date().toISOString(),
      lastError: null,
    });
    return outcome;
  } catch (error) {
    const lastError = error instanceof Error ? error.message : String(error);
    const last = await notices.read(updater.cli).catch(() => null);
    await notices.write(updater.cli, {
      message: last?.message ?? null,
      checkedAt: last?.checkedAt ?? new Date().toISOString(),
      lastError,
    });
    throw error;
  } finally {
    await lock.release();
  }
}

async function update<R extends CliRelease>(
  updater: CliUpdater<R>,
  options: UpdateOptions,
): Promise<{ outcome: UpdateOutcome; message: string | null }> {
  const { companyHome, log, fetcher = fetch } = options;
  const { cli } = updater;
  const versions = updater.versions(companyHome);
  const rejectedFile = join(versions.dir, "rejected.json");
  const rejectedMessage = (entry: Rejected, kept: CurrentVersion | null) => {
    const now =
      kept === null
        ? `쓸 수 있는 버전이 없어 ${updater.worker}을 쓸 수 없습니다`
        : kept.blocked !== undefined
          ? `쓰던 ${kept.version}도 격리가 풀려 ${updater.worker}을 멈췄습니다`
          : `${updater.worker}은 ${kept.version}로 계속 일합니다`;
    return `${cli} ${entry.version}이 시험에서 떨어져 바꾸지 않았습니다(${summary(entry.problems)}). ${now}. ${updater.rejectedHint}고 하루에게 알리세요.`;
  };

  const release = await updater.latest(fetcher);
  const current = await versions.current();
  const isCurrent = current?.version === release.version;
  if (isCurrent && current.blocked === undefined) {
    log(`이미 최신입니다: ${release.version}`);
    return { outcome: "up_to_date", message: null };
  }
  const rejected = await readJson<Rejected>(rejectedFile).catch(() => null);
  if (rejected?.version === release.version && !options.retry) {
    log(`전에 시험에서 떨어진 버전이라 건너뜁니다: ${release.version}`);
    return { outcome: "rejected", message: rejectedMessage(rejected, current) };
  }

  if (!(await versions.has(release.version))) {
    log(`받습니다: ${release.version}`);
    await updater.install(release, versions, fetcher);
  }
  log(`시험합니다: ${release.version}`);
  const result = await options.test(release.version);
  if (result.ok) {
    const previous = isCurrent ? current.previous : current?.version;
    await versions.setCurrent({
      version: release.version,
      ...(previous !== undefined ? { previous } : {}),
    });
    await versions.prune(await versionsToKeep(versions, companyHome));
    log(`바꿨습니다: ${current?.version ?? "없음"} → ${release.version}`);
    return { outcome: "updated", message: null };
  }
  log(`${release.version}이 통과하지 못했습니다: ${result.problems.join(" / ")}`);

  // 대조군: 쓰던 버전도 지금 떨어지면 한도, 로그인, 인터넷 같은 바깥 문제일 수 있다.
  let kept = current;
  if (current) {
    const baseline = isCurrent ? result : await options.test(current.version);
    if (!baseline.ok) {
      log(`쓰던 ${current.version}도 통과하지 못했습니다: ${baseline.problems.join(" / ")}`);
    }
    kept = afterBaseline(current, baseline);
    await versions.setCurrent(kept);
    // 막혀야 할 일이 된 것은 바깥 문제로 생기지 않는다.
    if (!baseline.ok && !baseline.breach && !result.breach) {
      await rm(rejectedFile, { force: true });
      return {
        outcome: "inconclusive",
        message: `${cli} ${release.version} 업데이트 시험을 끝내지 못했습니다. 쓰던 ${current.version}도 같은 시험에서 떨어져 새 버전 탓인지 알 수 없습니다(${summary(baseline.problems)}). ${updater.accountHint}을 확인하라고 하루에게 알리세요. 다음 자동 업데이트 때 다시 시험합니다.`,
      };
    }
  }
  const entry = {
    version: release.version,
    problems: result.problems,
    at: new Date().toISOString(),
  };
  await writeWhole(rejectedFile, `${JSON.stringify(entry, null, 2)}\n`);
  // 배포한 쪽이 되돌린 버전이면 직전 버전이나 도는 작업의 버전일 수 있다.
  if (!(await versionsToKeep(versions, companyHome)).has(release.version)) {
    await versions.remove(release.version);
  }
  return { outcome: "rejected", message: rejectedMessage(entry, kept) };
}

/** 쓰던 버전의 격리가 풀렸으면 멈추고, 멈췄던 버전이 다시 통과하면 푼다. */
function afterBaseline(current: CurrentVersion, baseline: SelftestReport): CurrentVersion {
  if (baseline.breach) return { ...current, blocked: summary(baseline.problems) };
  if (!baseline.ok) return current;
  const { blocked: _, ...open } = current;
  return open;
}

function summary(problems: readonly string[]): string {
  const rest = problems.length > 3 ? ` 외 ${problems.length - 3}건` : "";
  return `${problems.slice(0, 3).join(" / ")}${rest}`;
}

/**
 * 쓰는 버전, 직전 버전, 이 CLI로 도는 작업의 버전. 끝난 작업은 이어 할 때 지금 버전을 쓰면 된다.
 * 다른 CLI의 작업은 버전 이름이 겹쳐도 상관없지만, 남겨도 해가 없어 공급자는 가리지 않는다.
 */
async function versionsToKeep(versions: CliVersions, companyHome: string): Promise<Set<string>> {
  const current = await versions.current();
  const store = new JobStore(companyHome);
  const keep = new Set<string>();
  for (const id of await store.listJobIds()) {
    if (!(await isLocked(id))) continue;
    const version = (await store.readJob(id).catch(() => null))?.cliVersion;
    if (version) keep.add(version);
  }
  for (const version of [current?.version, current?.previous]) if (version) keep.add(version);
  return keep;
}
