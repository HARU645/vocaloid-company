// 역할 목록 도구.
import * as z from "zod";
import { type Engine, EngineError } from "../../engine/types.js";
import { loadRoles, type RoleSet } from "../../roles/roles.js";
import { FLOW } from "../instructions.js";
import { errorPayload, noticesField, run } from "../tool-result.js";
import type { RegisterTools } from "./context.js";

export const registerRoleTools: RegisterTools = (server, { engine, rolesDir, notices }) => {
  server.registerTool(
    "roles",
    {
      title: "역할 목록",
      description: `맡길 수 있는 역할을 보여 준다. 역할마다 공급자, 모델, 사고 수준, 권한 모드와 언제 쓰는지(when_to_use)가 있다. when_to_use를 읽고 일에 맞는 역할을 고른다. 형식이 잘못됐거나 쓸 수 없는 역할 파일은 invalid에 이유와 함께 따로 나온다. 역할 파일은 부를 때마다 새로 읽는다. ${FLOW}`,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        const set = await loadRoles(rolesDir);
        const checked = await checkRoleModes(engine, set);
        return {
          dir: set.dir,
          roles: checked.roles.map((r) => ({
            name: r.name,
            provider: r.provider,
            model: r.model ?? null,
            thinking: r.thinking ?? null,
            mode: r.mode ?? null,
            when_to_use: r.whenToUse,
          })),
          invalid: checked.invalid,
          ...(checked.note !== null ? { message: checked.note } : {}),
          ...(await noticesField(notices)),
        };
      }),
  );
};

interface CheckedRoles {
  roles: RoleSet["roles"];
  invalid: RoleSet["invalid"];
  note: string | null;
}

/**
 * 역할의 공급자와 권한 모드를 엔진에 물어, 맡겨도 거절될 역할(위험 단계 모드, 없는 모드, 없는 공급자)을 invalid로 옮긴다.
 * 엔진이 꺼져 있어 확인하지 못한 역할은 목록에 남기고 그 사실을 알린다. 이때도 assign은 같은 검사를 거치므로 위험 단계 모드가 통과하지는 않는다.
 */
async function checkRoleModes(engine: Engine, set: RoleSet): Promise<CheckedRoles> {
  if (!set.dirExists) {
    return {
      roles: [],
      invalid: [],
      note: `역할 폴더 "${set.dir}"가 없습니다. 폴더를 만들고 저장소의 roles.example 안 파일을 복사해 넣으세요.`,
    };
  }
  type Checked = { reason: string | null; unchecked?: string };
  const cache = new Map<string, Promise<Checked>>();
  const check = (provider: string, mode: string | undefined): Promise<Checked> => {
    const key = JSON.stringify([provider, mode ?? null]);
    let pending = cache.get(key);
    if (!pending) {
      pending = engine
        .checkMode(provider, mode)
        .then((r): Checked => ({ reason: r.ok ? null : r.reason }))
        .catch((error: unknown): Checked => {
          const { message } = errorPayload(error);
          return error instanceof EngineError && error.code === "engine_unavailable"
            ? { reason: null, unchecked: message }
            : { reason: message };
        });
      cache.set(key, pending);
    }
    return pending;
  };

  const roles: RoleSet["roles"] = [];
  const invalid = [...set.invalid];
  const unchecked: string[] = [];
  let cause = "";
  const results = await Promise.all(set.roles.map((r) => check(r.provider, r.mode)));
  set.roles.forEach((role, i) => {
    const result = results[i];
    if (result?.reason != null) {
      const reason = `역할 파일 "${role.name}.md": ${result.reason}`;
      invalid.push({ file: `${role.name}.md`, reason });
      return;
    }
    roles.push(role);
    if (result?.unchecked !== undefined) {
      unchecked.push(role.name);
      cause = result.unchecked;
    }
  });
  invalid.sort((a, b) => a.file.localeCompare(b.file));
  if (unchecked.length > 0) {
    const note = `엔진에 연결하지 못해 역할(${unchecked.join(", ")})의 공급자와 권한 모드는 확인하지 못했습니다. ${cause}`;
    return { roles, invalid, note };
  }
  const note =
    roles.length === 0 && invalid.length === 0
      ? `역할 폴더 "${set.dir}"에 역할 파일(.md)이 없습니다. 저장소의 roles.example 안 파일을 복사해 넣으세요.`
      : null;
  return { roles, invalid, note };
}
