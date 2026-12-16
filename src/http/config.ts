// 원격 연결 설정. 주소와 이메일은 저장소에 남기지 않도록 홈 폴더의 파일에서 읽는다.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod";

export const HTTP_CONFIG_ENV = "VOCALOID_HTTP_CONFIG";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);
const TEAM_DOMAIN = new RegExp(`^${LABEL}\\.cloudflareaccess\\.com$`);

const configSchema = z.strictObject({
  port: z.number().int().min(1).max(65535).default(8734),
  public_hostname: z.string().regex(HOSTNAME, "https://나 경로 없이 소문자 호스트 이름만 적습니다"),
  access_team_domain: z
    .string()
    .regex(TEAM_DOMAIN, "<팀 이름>.cloudflareaccess.com 형식으로 적습니다"),
  access_audience: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "Access 애플리케이션의 AUD 태그(64자리 16진수)를 적습니다"),
  allowed_email: z.email("로그인에 쓰는 이메일 하나를 적습니다"),
});

export type HttpConfig = z.infer<typeof configSchema>;

export function resolveHttpConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env[HTTP_CONFIG_ENV] || join(homedir(), ".vocaloid-company", "http.json");
}

/** 값이 하나라도 비거나 틀리면 던진다. 인증이 빠진 채로 서버가 뜨는 경로를 만들지 않기 위해서다. */
export function parseHttpConfig(text: string, source: string): HttpConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw new Error(`설정 파일 "${source}"이 올바른 JSON이 아닙니다. 따옴표와 쉼표를 확인하세요.`);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(전체)"}: ${i.message}`)
      .join(", ");
    throw new Error(
      `설정 파일 "${source}"의 값이 잘못됐습니다 (${problems}). README의 "웹과 폰에서 쓰기"를 보고 고치세요.`,
    );
  }
  return parsed.data;
}

export async function loadHttpConfig(path: string = resolveHttpConfigPath()): Promise<HttpConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error(
      `설정 파일 "${path}"을 읽지 못했습니다. README의 "웹과 폰에서 쓰기"를 보고 만드세요.`,
    );
  }
  return parseHttpConfig(text, path);
}
