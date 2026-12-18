// 인사 기록부 도구. 판정을 남기고 원자료 그대로 보여 준다. 점수나 순위는 내지 않는다.
import * as z from "zod";
import { EngineError } from "../../engine/types.js";
import { EVALUATOR_KINDS, GRADES, type GradeEntry } from "../../records/book.js";
import { knownJobs } from "../../records/jobs.js";
import {
  currentGrade,
  groupFor,
  jobSnapshot,
  summarize,
  unevaluatedJobs,
} from "../../records/summary.js";
import { run } from "../tool-result.js";
import type { RegisterTools } from "./context.js";

const MAX_UNEVALUATED = 20;

export const registerRecordTools: RegisterTools = (server, { engine, records }) => {
  server.registerTool(
    "evaluate",
    {
      title: "작업 판정 남기기",
      description:
        "끝난 일의 결과를 A(고치지 않고 씀), B(조금 고쳐 씀), C(많이 고치거나 다시 함), F(쓸 수 없음)로 판정해 인사 기록부에 남긴다. 다시 남기면 나중 판정이 쓰인다. by에는 판정한 이름(하루, 미쿠, 테토, auditor 등)을 적는다. by_kind는 user(하루가 판정), conductor(지휘자 판단), worker(다른 일꾼의 검토를 옮김), self(일한 일꾼의 자기평가)다. C와 F에는 comment로 사유를 짧게 적는다. 30일 안에 끝난 지난 일도 판정할 수 있다.",
      inputSchema: z.object({
        job_id: z.string().min(1).describe("판정할 작업 ID"),
        grade: z.enum(GRADES).describe("A, B, C, F"),
        by: z.string().trim().min(1).max(60).describe("판정한 사람이나 일꾼의 이름"),
        by_kind: z.enum(EVALUATOR_KINDS).describe("user, conductor, worker, self"),
        comment: z.string().trim().min(1).max(500).optional().describe("짧은 사유"),
      }),
    },
    async ({ job_id, grade, by, by_kind, comment }) =>
      run(async () => {
        const status = await engine.status(job_id);
        if (status.state === "running" || status.state === "needs_permission") {
          throw new EngineError(
            "invalid_input",
            `작업 "${job_id}"는 아직 돌고 있어 판정할 수 없습니다. wait로 끝난 것을 확인한 뒤 evaluate를 부르세요.`,
          );
        }
        const entry: GradeEntry = {
          type: "grade",
          job_id,
          grade,
          by,
          by_kind,
          comment: comment ?? null,
          at: new Date().toISOString(),
          job: jobSnapshot(status),
        };
        await records.append(entry);
        const { entries } = await records.read();
        const jobs = await knownJobs(engine);
        return {
          recorded: entry,
          job_grade: currentGrade(entries, job_id),
          group: groupFor(entries, jobs, entry.job),
        };
      }),
  );

  server.registerTool(
    "records",
    {
      title: "인사 기록부 보기",
      description:
        "일꾼별 판정 원자료다. 묶음마다 A·B·C·F 수(일 단위, 외부 평가의 나중 판정), 미평가 수, 채택(job_id로 commit한 일) 수, 자기평가 수, C·F 사유 최근 5개를 준다. group_by는 worker(공급자·모델·CLI 버전·역할), model(공급자·모델), role(역할 = 업무 유형). unevaluated는 판정이 없는 끝난 일이라 소급 평가할 때 고른다. 작업 폴더를 지운 오래된 일도 요약으로 남아 미평가에 센다. job_id를 넣으면 그 일의 기록 전체를 준다. 점수와 순위는 없다.",
      inputSchema: z.object({
        group_by: z.enum(["worker", "model", "role"]).default("worker").describe("묶는 기준"),
        role: z.string().min(1).optional().describe("이 역할만"),
        provider: z.string().min(1).optional().describe("이 공급자만"),
        job_id: z.string().min(1).optional().describe("이 일의 기록 전체"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ group_by, role, provider, job_id }) =>
      run(async () => {
        const { entries, skipped } = await records.read();
        if (job_id !== undefined) {
          return {
            job_id,
            entries: entries.filter((entry) => entry.job_id === job_id),
            job_grade: currentGrade(entries, job_id),
            skipped_lines: skipped,
          };
        }
        const jobs = (await knownJobs(engine)).filter(
          (job) =>
            (role === undefined || job.role === role) &&
            (provider === undefined || job.provider === provider),
        );
        const unevaluated = unevaluatedJobs(entries, jobs);
        return {
          groups: summarize(entries, jobs, {
            groupBy: group_by,
            ...(role !== undefined && { role }),
            ...(provider !== undefined && { provider }),
          }),
          unevaluated: unevaluated.slice(0, MAX_UNEVALUATED),
          unevaluated_count: unevaluated.length,
          skipped_lines: skipped,
        };
      }),
  );
};
