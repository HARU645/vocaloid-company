// Gemini API 키 찾기. 일꾼 CLI에는 GEMINI_* 환경 변수가 넘어가지 않는다(INHERITED_ENV).
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const KEY_ENV = "GEMINI_API_KEY";
export const KEY_FILE = "gemini-api-key.txt";

export async function findApiKey(
  companyHome: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const fromEnv = env[KEY_ENV]?.trim();
  if (fromEnv) return fromEnv;
  const file = await readFile(join(companyHome, KEY_FILE), "utf8").catch(() => "");
  return file.split(/\r?\n/, 1)[0]?.trim() || null;
}

/** 키를 어디에 두는지. 키가 없을 때와 거절됐을 때 함께 쓴다. */
export function keyPlaceHint(companyHome: string): string {
  return `AI Studio(aistudio.google.com/apikey)에서 키를 만들어 환경 변수 ${KEY_ENV}에 넣거나 ${join(companyHome, KEY_FILE)}의 첫 줄에 적으세요.`;
}

export function missingKeyReason(companyHome: string): string {
  return `Gemini API 키를 찾지 못했습니다. ${keyPlaceHint(companyHome)}`;
}
