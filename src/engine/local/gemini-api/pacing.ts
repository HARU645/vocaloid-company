// 무료 등급 한도에 맞춰 속도를 맞춘다. 한도는 키가 아니라 프로젝트와 model 단위라 작업끼리 나눠 쓴다.
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readJson, writeWhole } from "../job-store.js";

/** 다시 만들기 상한. 하루 요청 한도(무료 약 20회)를 지키려고 작게 둔다 */
export const MAX_RECREATIONS = 3;
/** 한 턴에서 다시 만들려고 기다리는 시간의 합 상한 */
export const MAX_WAIT_MS = 10 * 60_000;
const BASE_DELAY_MS = 30_000;
const MAX_DELAY_MS = 5 * 60_000;
const JITTER = 0.2;

/** 서버가 대기 시간을 주지 않았을 때: 30초에서 두 배씩, 최대 5분, ±20% */
export function backoffMs(retry: number, random: () => number): number {
  const base = Math.min(BASE_DELAY_MS * 2 ** retry, MAX_DELAY_MS);
  return Math.round(base * (1 + JITTER * (2 * random() - 1)));
}

function safeName(model: string): string {
  return model.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * 같은 model의 interaction은 한 번에 하나만 돈다. interaction 하나가 분당 한도를 혼자 다 쓸 수 있어서다.
 * 잠금 이름에 회사 폴더를 넣어 시험용 폴더끼리 서로 막지 않게 한다.
 */
export function modelLockName(companyHome: string, model: string): string {
  const home = createHash("sha256").update(companyHome).digest("hex").slice(0, 8);
  return `vc-gemini-api-${home}-${safeName(model)}`;
}

/** 한도에 걸린 뒤 이 시각까지는 같은 model로 만들지 않는다. 다음 작업도 같은 파일을 본다 */
export class Cooldown {
  private readonly path: string;

  constructor(companyHome: string, model: string) {
    this.path = join(companyHome, "gemini-api", "cooldown", `${safeName(model)}.json`);
  }

  async until(): Promise<number | null> {
    const saved = await readJson<{ until?: unknown }>(this.path).catch(() => null);
    const until = typeof saved?.until === "string" ? Date.parse(saved.until) : Number.NaN;
    return Number.isFinite(until) ? until : null;
  }

  async extend(untilMs: number): Promise<void> {
    if (((await this.until()) ?? 0) >= untilMs) return;
    await mkdir(dirname(this.path), { recursive: true });
    await writeWhole(this.path, JSON.stringify({ until: new Date(untilMs).toISOString() }));
  }
}
