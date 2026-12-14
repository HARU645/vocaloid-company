// 역할 파일 읽기와 형식 검증. 권한 모드가 공급자에 있는지, 위험 단계인지는 엔진만 알기 때문에 여기서 보지 않는다.
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import * as z from "zod";

export interface Role {
  name: string;
  provider: string;
  model?: string;
  thinking?: string;
  mode?: string;
  /** 지휘자가 역할을 고를 때 읽는 메모 */
  whenToUse: string;
  /** frontmatter 아래 본문. 비어 있을 수 있다 */
  systemPrompt: string;
}

export interface InvalidRoleFile {
  file: string;
  reason: string;
}

export interface RoleSet {
  dir: string;
  /** false면 폴더가 아직 없다는 뜻이다. 오류가 아니라 역할 0개로 다룬다 */
  dirExists: boolean;
  roles: Role[];
  invalid: InvalidRoleFile[];
}

export type RoleParse = { ok: true; role: Role } | { ok: false; reason: string };

export const ROLES_DIR_ENV = "VOCALOID_ROLES_DIR";

const ROLE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const FIELDS = ["provider", "model", "thinking", "mode", "when_to_use"] as const;

const text = z.string().trim().min(1);
const frontmatterSchema = z.strictObject({
  provider: text,
  model: text.optional(),
  thinking: text.optional(),
  mode: text.optional(),
  when_to_use: text,
});

export function resolveRolesDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[ROLES_DIR_ENV]?.trim();
  return override ? override : join(homedir(), ".vocaloid-company", "roles");
}

/** 폴더의 .md 파일을 모두 읽는다. 잘못된 파일 하나가 나머지를 가리지 않도록 파일별로 판정한다. */
export async function loadRoles(dir: string): Promise<RoleSet> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return { dir, dirExists: false, roles: [], invalid: [] };
    throw error;
  }
  const files = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"))
    .map((e) => e.name)
    .sort();
  const set: RoleSet = { dir, dirExists: true, roles: [], invalid: [] };
  for (const file of files) {
    let parsed: RoleParse;
    try {
      parsed = parseRoleFile(file, await readFile(join(dir, file), "utf8"));
    } catch (error) {
      parsed = {
        ok: false,
        reason: `역할 파일 "${file}"을 읽지 못했습니다 (${describe(error)}). 파일 권한과 인코딩(UTF-8)을 확인하세요.`,
      };
    }
    if (parsed.ok) set.roles.push(parsed.role);
    else set.invalid.push({ file, reason: parsed.reason });
  }
  return set;
}

export function parseRoleFile(file: string, content: string): RoleParse {
  const name = file.replace(/\.md$/i, "");
  if (!ROLE_NAME.test(name)) {
    return bad(
      file,
      "파일 이름이 역할 이름 규칙에 맞지 않습니다",
      "영어 소문자, 숫자, 하이픈만 써서 reviewer.md처럼 바꾸세요",
    );
  }
  const split = splitFrontmatter(content);
  if (!split) {
    return bad(
      file,
      "frontmatter가 없습니다",
      "첫 줄을 ---로 시작하고, 필드를 적은 뒤 ---로 닫으세요",
    );
  }
  let data: unknown;
  try {
    data = parseYaml(split.yaml);
  } catch (error) {
    return bad(
      file,
      `frontmatter의 YAML을 해석하지 못했습니다 (${describe(error).split("\n")[0]})`,
      "들여쓰기와 따옴표를 확인하세요",
    );
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return bad(
      file,
      "frontmatter가 '이름: 값' 목록이 아닙니다",
      `${FIELDS.join(", ")} 필드를 적으세요`,
    );
  }
  const result = frontmatterSchema.safeParse(data);
  if (!result.success) {
    const issue = result.error.issues[0];
    return describeIssue(file, data as Record<string, unknown>, issue);
  }
  const fm = result.data;
  return {
    ok: true,
    role: {
      name,
      provider: fm.provider,
      ...(fm.model !== undefined ? { model: fm.model } : {}),
      ...(fm.thinking !== undefined ? { thinking: fm.thinking } : {}),
      ...(fm.mode !== undefined ? { mode: fm.mode } : {}),
      whenToUse: fm.when_to_use,
      systemPrompt: split.body.trim(),
    },
  };
}

function describeIssue(
  file: string,
  data: Record<string, unknown>,
  issue: z.core.$ZodIssue | undefined,
): RoleParse {
  if (issue?.code === "unrecognized_keys") {
    return bad(
      file,
      `모르는 필드가 있습니다 (${issue.keys.join(", ")})`,
      `쓸 수 있는 필드는 ${FIELDS.join(", ")}입니다. 오타를 고치거나 지우세요`,
    );
  }
  const field = String(issue?.path[0] ?? "frontmatter");
  if (data[field] === undefined) {
    return bad(file, `${field} 필드가 없습니다`, `frontmatter에 ${field}를 적으세요`);
  }
  return bad(
    file,
    `${field} 필드 값이 비어 있거나 글자가 아닙니다`,
    `${field}: 값 형식으로 글자를 적으세요`,
  );
}

// Windows 메모장이 붙이는 BOM과 CRLF 줄바꿈을 받아 준다.
function splitFrontmatter(content: string): { yaml: string; body: string } | null {
  const lines = content.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trimEnd() !== "---") return null;
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
  if (end === -1) return null;
  return { yaml: lines.slice(1, end).join("\n"), body: lines.slice(end + 1).join("\n") };
}

function bad(file: string, cause: string, next: string): RoleParse {
  return { ok: false, reason: `역할 파일 "${file}": ${cause}. ${next}.` };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
