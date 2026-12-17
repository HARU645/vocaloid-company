// 끝난 턴의 길이 기록. "보통 n분"을 보여 주는 데만 쓰는 추정치라, 동시에 쓰다 하나를 잃어도 넘긴다.
import { join } from "node:path";
import { readJson, writeWhole } from "./job-store.js";

const KEEP = 20;
const MIN_SAMPLES = 3;

export interface DurationEntry {
  provider: string;
  role: string | null;
  ms: number;
  at: string;
}

export function durationsPath(home: string): string {
  return join(home, "durations.json");
}

async function readAll(home: string): Promise<DurationEntry[]> {
  const raw = await readJson<unknown>(durationsPath(home)).catch(() => null);
  return Array.isArray(raw) ? (raw as DurationEntry[]) : [];
}

const sameKind = (a: Pick<DurationEntry, "provider" | "role">) => (b: DurationEntry) =>
  b.provider === a.provider && (b.role ?? null) === (a.role ?? null);

export async function recordDuration(home: string, entry: DurationEntry): Promise<void> {
  const all = await readAll(home);
  const same = all.filter(sameKind(entry));
  const others = all.filter((item) => !sameKind(entry)(item));
  await writeWhole(
    durationsPath(home),
    JSON.stringify([...others, ...[...same, entry].slice(-KEEP)], null, 2),
  );
}

/** 같은 공급자와 역할의 최근 기록 중앙값. 기록이 3개보다 적으면 null. */
export async function typicalMs(
  home: string,
  kind: Pick<DurationEntry, "provider" | "role">,
): Promise<number | null> {
  const values = (await readAll(home))
    .filter(sameKind(kind))
    .slice(-KEEP)
    .map((item) => item.ms)
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => a - b);
  if (values.length < MIN_SAMPLES) return null;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1
    ? (values[middle] as number)
    : ((values[middle - 1] as number) + (values[middle] as number)) / 2;
}
