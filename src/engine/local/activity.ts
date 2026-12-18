// 도는 일의 최근 활동을 짧게 남기는 공통 도우미. 무엇을 고를지는 드라이버가 정한다.
import type { Step } from "../types.js";

export const RECENT_STEPS = 5;
export const TARGET_CHARS = 120;
export const MESSAGE_CHARS = 300;

/** 공백을 하나로 모으고 max자로 줄인다. 남는 글이 없으면 null */
export function clip(text: string, max: number): string | null {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat === "") return null;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function addStep(recent: Step[] | undefined, step: Step): Step[] {
  return [...(recent ?? []), step].slice(-RECENT_STEPS);
}

/** keys 순서대로 처음 있는 문자열 값. 없으면 인자 객체의 첫 문자열 값 */
export function pickTarget(args: unknown, keys: readonly string[]): string | null {
  if (typeof args !== "object" || args === null) return null;
  const record = args as Record<string, unknown>;
  const value =
    keys.map((key) => record[key]).find((v) => typeof v === "string") ??
    Object.values(record).find((v) => typeof v === "string");
  return typeof value === "string" ? clip(value, TARGET_CHARS) : null;
}
