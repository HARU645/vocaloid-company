// 역할 목록 도구.
import * as z from "zod";
import type { Engine, JobFacts } from "../../engine/types.js";
import type { RecordBook, RecordEntry } from "../../records/book.js";
import { knownJobs } from "../../records/jobs.js";
import { roleRecord } from "../../records/summary.js";
import { loadRoles, type RoleSet } from "../../roles/roles.js";
import { noticesField, run } from "../tool-result.js";
import type { RegisterTools } from "./context.js";

export const registerRoleTools: RegisterTools = (
  server,
  { engine, rolesDir, notices, records },
) => {
  server.registerTool(
    "roles",
    {
      title: "역할 목록",
      description:
        "when_to_use를 읽고 역할을 고른다. 역할마다 공급자, 모델, 사고 수준, 권한 모드를 보여 준다. record는 같은 역할·공급자·모델로 한 일의 판정 원자료 한 줄(A·B·C·F 수, 평가·미평가·채택 건수)이고 고를 때 참고만 한다. 자세한 것은 records로 본다. 호출할 때마다 역할 파일을 다시 읽고 쓸 수 없는 파일과 이유를 invalid에 담는다.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        const set = await loadRoles(rolesDir);
        const checked = await checkRoleModes(engine, set);
        const history = await readHistory(engine, records);
        return {
          dir: set.dir,
          roles: checked.roles.map((r) => ({
            name: r.name,
            provider: r.provider,
            model: r.model ?? null,
            thinking: r.thinking ?? null,
            mode: r.mode ?? null,
            when_to_use: r.whenToUse,
            record: history
              ? roleRecord(history.entries, history.jobs, {
                  name: r.name,
                  provider: r.provider,
                  model: r.model ?? null,
                })
              : null,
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

async function checkRoleModes(engine: Engine, set: RoleSet): Promise<CheckedRoles> {
  if (!set.dirExists) {
    return {
      roles: [],
      invalid: [],
      note: `역할 폴더 "${set.dir}"가 없습니다. 폴더를 만들고 저장소의 roles.example 안 파일을 복사해 넣으세요.`,
    };
  }
  const roles: RoleSet["roles"] = [];
  const invalid = [...set.invalid];
  for (const role of set.roles) {
    const result = await engine.checkMode(role.provider, role.mode);
    if (result.ok) {
      roles.push(role);
    } else {
      const file = `${role.name}.md`;
      invalid.push({ file, reason: `역할 파일 "${file}": ${result.reason}` });
    }
  }
  invalid.sort((a, b) => a.file.localeCompare(b.file));
  const note =
    roles.length === 0 && invalid.length === 0
      ? `역할 폴더 "${set.dir}"에 역할 파일(.md)이 없습니다. 저장소의 roles.example 안 파일을 복사해 넣으세요.`
      : null;
  return { roles, invalid, note };
}

/** 기록부를 읽지 못해도 역할 목록은 돌려준다. */
async function readHistory(
  engine: Engine,
  records: RecordBook,
): Promise<{ entries: RecordEntry[]; jobs: JobFacts[] } | null> {
  try {
    const [{ entries }, jobs] = await Promise.all([records.read(), knownJobs(engine)]);
    return { entries, jobs };
  } catch {
    return null;
  }
}
