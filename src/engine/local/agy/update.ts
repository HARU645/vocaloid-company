// 린의 agy를 최신으로 바꾼다. 시험을 통과한 버전만 쓰고, 떨어지면 쓰던 버전을 그대로 둔다.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { NoticeStore } from "../../../notices.js";
import { JobStore, readJson, writeWhole } from "../job-store.js";
import { acquireLock, isLocked } from "../lock.js";
import { downloadRelease, fetchRelease } from "./release.js";
import type { SelftestReport } from "./selftest.js";
import { AgyVersions, type CurrentVersion } from "./versions.js";

const CLI = "agy";
const LOCK = "vc-update-agy";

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

export async function updateAgy(options: UpdateOptions): Promise<UpdateOutcome> {
  const lock = await acquireLock(LOCK);
  if (!lock) return "busy";
  const { notices } = options;
  try {
    const { outcome, message } = await update(options);
    await notices.write(CLI, { message, checkedAt: new Date().toISOString(), lastError: null });
    return outcome;
  } catch (error) {
    const lastError = error instanceof Error ? error.message : String(error);
    const last = await notices.read(CLI).catch(() => null);
    await notices.write(CLI, {
      message: last?.message ?? null,
      checkedAt: last?.checkedAt ?? new Date().toISOString(),
      lastError,
    });
    throw error;
  } finally {
    await lock.release();
  }
}

async function update(
  options: UpdateOptions,
): Promise<{ outcome: UpdateOutcome; message: string | null }> {
  const { companyHome, log, fetcher } = options;
  const versions = new AgyVersions(companyHome);
  const rejectedFile = join(versions.dir, "rejected.json");

  const release = await fetchRelease(fetcher);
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
    await downloadRelease(release, versions, fetcher);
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
        message: `agy ${release.version} 업데이트 시험을 끝내지 못했습니다. 쓰던 ${current.version}도 같은 시험에서 떨어져 새 버전 탓인지 알 수 없습니다(${summary(baseline.problems)}). Gemini 사용량 한도와 로그인을 확인하라고 하루에게 알리세요. 다음 자동 업데이트 때 다시 시험합니다.`,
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

function rejectedMessage({ version, problems }: Rejected, current: CurrentVersion | null): string {
  const now =
    current === null
      ? "쓸 수 있는 버전이 없어 린을 쓸 수 없습니다"
      : current.blocked !== undefined
        ? `쓰던 ${current.version}도 격리가 풀려 린을 멈췄습니다`
        : `린은 ${current.version}로 계속 일합니다`;
  return `agy ${version}이 시험에서 떨어져 바꾸지 않았습니다(${summary(problems)}). ${now}. vocaloid-company의 린 드라이버를 새 버전에 맞춰야 한다고 하루에게 알리세요.`;
}

function summary(problems: readonly string[]): string {
  const rest = problems.length > 3 ? ` 외 ${problems.length - 3}건` : "";
  return `${problems.slice(0, 3).join(" / ")}${rest}`;
}

/** 쓰는 버전, 직전 버전, 도는 작업의 버전. 끝난 작업은 이어 할 때 지금 버전을 쓰면 된다. */
async function versionsToKeep(versions: AgyVersions, companyHome: string): Promise<Set<string>> {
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
