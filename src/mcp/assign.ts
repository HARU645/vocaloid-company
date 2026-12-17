// assign과 assign_many가 함께 쓰는 입력 형식과, 역할을 엔진 입력으로 푸는 규칙.
import * as z from "zod";
import type { StartJobInput } from "../engine/types.js";
import { MAX_DOMAINS, parseDomains } from "../network/domains.js";
import type { RoleSet } from "../roles/roles.js";
import { ToolError } from "./tool-result.js";

export const networkInput = z
  .object({
    domains: z
      .array(z.string())
      // 개수 상한은 parseDomains가 정규화 뒤에 검사한다. 스키마에서 걸면 assign_many 전체가 실패한다.
      .describe(
        `열어 줄 도메인 이름 목록. 최대 ${MAX_DOMAINS}개. 빈 배열이면 도메인을 열지 않는다`,
      ),
  })
  .optional()
  .describe(
    "docs.python.org처럼 도메인 이름만 넣는다. 와일드카드와 IP는 쓸 수 없다. claude는 지정한 호스트만 웹 도구로 읽고 셸을 쓸 수 없다. gemini는 샌드박스 안의 셸에서 하위 도메인까지 접근한다. codex는 도메인을 받지 않는다.",
  );

export const assignItemShape = {
  role: z
    .string()
    .min(1)
    .optional()
    .describe("roles 도구가 돌려준 역할 이름. role과 provider 중 하나만 넣는다"),
  provider: z
    .string()
    .min(1)
    .optional()
    .describe('역할 없이 맡길 때의 공급자. "codex", "claude", "gemini"(린)'),
  prompt: z.string().min(1).describe("일꾼에게 줄 지시문 전체"),
  cwd: z.string().min(1).describe("일꾼이 작업할 폴더의 절대 경로 (하루의 Windows PC 기준)"),
  model: z.string().min(1).optional().describe("모델 ID. 넣으면 역할의 모델보다 우선한다"),
  thinking: z
    .string()
    .min(1)
    .optional()
    .describe('사고 수준. 예: "low", "medium", "high". 넣으면 역할의 값보다 우선한다'),
  mode: z
    .string()
    .min(1)
    .optional()
    .describe(
      "권한 모드는 보통 생략한다. 역할의 설정을 바꾸려면 codex는 auto, claude는 acceptEdits, gemini는 sandbox를 넣는다.",
    ),
  title: z.string().min(1).max(80).optional().describe("작업을 구분할 짧은 제목"),
  network: networkInput,
};

export const assignItemSchema = z.object(assignItemShape);
export type AssignItem = z.infer<typeof assignItemSchema>;

export function usesRole(item: AssignItem): boolean {
  return item.role !== undefined;
}

/**
 * 맡기기 입력 하나를 엔진 입력으로 바꾼다. 역할을 쓰면 역할 값이 바탕이 되고, 입력에 직접 적은 model·thinking·mode가 덮어쓴다.
 * 권한 모드가 위험 단계인지는 여기서 보지 않는다. 역할에서 왔든 입력에서 왔든 같은 mode 칸으로 엔진에 넘어가 같은 검사를 받는다.
 * 인터넷은 역할이 아니라 작업마다 지휘자가 정하므로 입력의 network만 본다.
 */
export function toStartInput(item: AssignItem, roles: RoleSet | null): StartJobInput {
  const network = parseDomains(item.network?.domains);
  if ((item.role === undefined) === (item.provider === undefined)) {
    throw new ToolError(
      "invalid_input",
      item.role === undefined
        ? "role과 provider가 둘 다 없습니다. roles 도구에서 고른 역할 이름을 role에 넣거나, provider를 직접 넣으세요."
        : "role과 provider를 함께 넣었습니다. 역할을 쓰려면 provider를 빼고, 공급자를 직접 고르려면 role을 빼세요.",
    );
  }
  const base = { prompt: item.prompt, cwd: item.cwd, network };
  const title = item.title !== undefined ? { title: item.title } : {};
  if (item.provider !== undefined) {
    return {
      ...base,
      provider: item.provider,
      ...(item.model !== undefined ? { model: item.model } : {}),
      ...(item.thinking !== undefined ? { thinking: item.thinking } : {}),
      ...(item.mode !== undefined ? { mode: item.mode } : {}),
      ...title,
    };
  }

  const role = roles?.roles.find((r) => r.name === item.role);
  if (!role) {
    const broken = roles?.invalid.find((f) => f.file.replace(/\.md$/i, "") === item.role);
    if (broken) throw new ToolError("role_invalid", broken.reason);
    const names = roles?.roles.map((r) => r.name) ?? [];
    throw new ToolError(
      "role_not_found",
      `역할 "${item.role}"이 없습니다 (읽은 폴더: ${roles?.dir ?? "없음"}, 있는 역할: ${names.length > 0 ? names.join(", ") : "없음"}). roles 도구로 목록을 확인하고 그 이름을 그대로 넣으세요.`,
    );
  }
  const model = item.model ?? role.model;
  const thinking = item.thinking ?? role.thinking;
  const mode = item.mode ?? role.mode;
  return {
    ...base,
    provider: role.provider,
    ...(model !== undefined ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(role.systemPrompt !== "" ? { systemPrompt: role.systemPrompt } : {}),
    role: role.name,
    ...title,
  };
}
