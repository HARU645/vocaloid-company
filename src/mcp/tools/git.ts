// 작업 폴더의 변경을 보고 커밋하는 도구. 폰의 지휘자는 PC의 git을 직접 쓸 수 없다.
import { relative, sep } from "node:path";
import * as z from "zod";
import { type Engine, EngineError } from "../../engine/types.js";
import { commitFiles } from "../../git/commit.js";
import { pushBranch } from "../../git/push.js";
import { openRepository, type Repository } from "../../git/repository.js";
import { MAX_DIFF_CHARS, MAX_FILES, readDiffPage, reviewChanges } from "../../git/review.js";
import type { RecordBook } from "../../records/book.js";
import { jobSnapshot } from "../../records/summary.js";
import { errorPayload, run, ToolError } from "../tool-result.js";
import type { RegisterTools } from "./context.js";

const folderShape = {
  job_id: z
    .string()
    .min(1)
    .optional()
    .describe("일을 맡긴 작업의 ID. 그 작업의 폴더를 본다. job_id와 cwd 중 하나만 넣는다"),
  cwd: z.string().min(1).optional().describe("볼 폴더의 절대 경로. 작업 ID가 없을 때 쓴다"),
};

interface Folder {
  cwd: string;
  /** 일꾼이 파일 도구로 고친 파일. 모르면 null */
  edited: string[] | null;
}

async function resolveFolder(
  engine: Engine,
  jobId: string | undefined,
  cwd: string | undefined,
): Promise<Folder> {
  if ((jobId === undefined) === (cwd === undefined)) {
    throw new ToolError("invalid_input", "job_id와 cwd 중 하나만 넣으세요.");
  }
  if (jobId === undefined) return { cwd: cwd ?? "", edited: null };
  const status = await engine.status(jobId);
  if (status.cwd === null) {
    throw new EngineError(
      "invalid_input",
      `작업 "${jobId}"에 작업 폴더 기록이 없습니다. 폴더의 절대 경로를 cwd로 넣으세요.`,
    );
  }
  return { cwd: status.cwd, edited: status.edited };
}

/** 커밋은 이미 됐으므로 기록 실패는 이유만 돌려준다. */
async function recordAdoption(
  engine: Engine,
  records: RecordBook,
  jobId: string,
  commit: string,
  files: number,
): Promise<string | null> {
  try {
    const status = await engine.status(jobId);
    await records.append({
      type: "adopted",
      job_id: jobId,
      commit,
      files,
      at: new Date().toISOString(),
      job: jobSnapshot(status),
    });
    return null;
  } catch (error) {
    return `채택 기록을 남기지 못했습니다: ${error instanceof Error ? error.message : String(error)}. 커밋은 됐으니 그대로 진행하세요.`;
  }
}

function describeRepository(repo: Repository) {
  return { root: repo.root, branch: repo.branch, head: repo.head };
}

export const registerGitTools: RegisterTools = (server, { engine, git, snapshots, records }) => {
  server.registerTool(
    "changes",
    {
      title: "변경 보기",
      description: `작업 폴더에서 마지막 커밋(HEAD)과 달라진 파일과 diff를 본다. commit을 부르기 전에 반드시 부른다. path는 저장소 최상위(root) 기준이다. 누가 바꿨는지는 git으로 알 수 없다. edited_by_worker가 true면 job_id의 일꾼이 파일 도구로 고친 파일이고, false여도 셸로 고쳤을 수 있으며, null은 기록 없음이다. autorun이 true인 파일은 나중에 저절로 실행될 수 있으니 내용을 꼭 확인한다. diff는 한 번에 ${MAX_DIFF_CHARS}자까지 담는다. diff_omitted가 read_separately인 파일은 같은 폴더와 snapshot, file을 넣어 따로 읽고, next_offset이 있으면 offset에 넣어 이어 읽는다. 파일은 ${MAX_FILES}개까지 보여 주며, total_files가 더 크면 cwd를 하위 폴더로 좁힌다. git 저장소에서만 된다.`,
      inputSchema: z.object({
        ...folderShape,
        snapshot: z
          .string()
          .min(1)
          .optional()
          .describe("파일 하나를 따로 읽을 때, 앞서 changes가 준 값. file과 함께 넣는다"),
        file: z
          .string()
          .min(1)
          .optional()
          .describe("따로 읽을 파일의 path. snapshot과 함께 넣는다"),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("이어 읽을 위치. 앞 응답의 next_offset"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ job_id, cwd, snapshot, file, offset }) =>
      run(async () => {
        if ((snapshot === undefined) !== (file === undefined)) {
          throw new ToolError(
            "invalid_input",
            "snapshot과 file은 함께 넣어야 합니다. 전체를 처음 볼 때는 둘 다 빼세요.",
          );
        }
        const folder = await resolveFolder(engine, job_id, cwd);
        const repo = await openRepository(git, folder.cwd);
        if (snapshot !== undefined && file !== undefined) {
          const page = await readDiffPage(repo, await snapshots.load(snapshot), file, offset ?? 0);
          return {
            snapshot,
            path: page.path,
            diff: page.diff,
            diff_omitted: page.diffOmitted,
            next_offset: page.nextOffset,
          };
        }
        const review = await reviewChanges(repo, snapshots);
        const edited =
          folder.edited &&
          new Set(folder.edited.map((path) => relative(repo.root, path).split(sep).join("/")));
        return {
          ...describeRepository(repo),
          snapshot: review.snapshot,
          total_files: review.totalFiles,
          autorun_files: review.files.filter((f) => f.autorun).map((f) => f.path),
          files: review.files.map((f) => ({
            path: f.path,
            kind: f.kind,
            untracked: f.untracked,
            committable: f.committable,
            additions: f.additions,
            deletions: f.deletions,
            edited_by_worker: edited?.has(f.path) ?? null,
            autorun: f.autorun,
            diff: f.diff,
            diff_omitted: f.diffOmitted,
          })),
        };
      }),
  );

  server.registerTool(
    "commit",
    {
      title: "커밋과 push",
      description:
        "changes로 본 파일 중 files에 적은 것만 지금 브랜치에 커밋한다. changes를 본 뒤 커밋이나 고른 파일이 바뀌었으면 snapshot_changed로 거절하므로 changes부터 다시 부른다. 미리 스테이징된 다른 파일은 건드리지 않는다. 저장소의 git 훅은 돌지 않으므로 검사는 커밋 전에 일꾼에게 시킨다. push가 true면 커밋한 뒤 지금 브랜치를 같은 이름으로 원격에 올린다. 강제 push는 없다. 커밋은 됐는데 push만 실패하면 push_error에 이유가 나온다. 이때나 이미 한 커밋을 올릴 때는 files 없이 push만 true로 부른다. 올리면 바로 배포되는 저장소는 push하기 전에 하루에게 묻는다. job_id로 커밋하면 그 일의 채택이 인사 기록부에 남는다.",
      inputSchema: z.object({
        ...folderShape,
        files: z
          .array(z.string().min(1))
          .max(MAX_FILES)
          .optional()
          .describe(
            "커밋할 파일의 path 목록. changes가 준 값을 그대로 넣는다. push만 할 때는 뺀다",
          ),
        message: z.string().trim().min(1).max(10_000).optional().describe("커밋 메시지"),
        snapshot: z.string().min(1).optional().describe("changes가 준 snapshot"),
        push: z.boolean().optional().describe("true면 push까지 한다. 생략하면 하지 않는다"),
      }),
    },
    async ({ job_id, cwd, files = [], message, snapshot, push = false }) =>
      run(async () => {
        const wantsCommit = files.length > 0;
        if (!wantsCommit && !(push && message === undefined)) {
          throw new ToolError(
            "invalid_input",
            "커밋할 파일이 없습니다. changes의 path를 files에 넣거나, push만 하려면 files와 message를 빼고 push를 true로 넣으세요.",
          );
        }
        if (wantsCommit && (message === undefined || snapshot === undefined)) {
          throw new ToolError(
            "invalid_input",
            "커밋하려면 message와 snapshot이 필요합니다. changes를 부르고 받은 snapshot을 넣으세요.",
          );
        }
        const folder = await resolveFolder(engine, job_id, cwd);
        const repo = await openRepository(git, folder.cwd);
        if (message === undefined || snapshot === undefined || !wantsCommit) {
          return {
            ...describeRepository(repo),
            commit: null,
            files: [],
            push: await pushBranch(repo),
          };
        }
        const done = await commitFiles(repo, await snapshots.load(snapshot), files, message);
        const recordError =
          job_id === undefined
            ? null
            : await recordAdoption(engine, records, job_id, done.commit, done.files.length);
        const result = {
          ...describeRepository(repo),
          head: done.commit,
          ...done,
          ...(recordError && { record_error: recordError }),
        };
        if (!push) return { ...result, push: null };
        try {
          return { ...result, push: await pushBranch(repo) };
        } catch (error) {
          // 커밋은 이미 됐으므로 전체를 실패로 알리지 않는다.
          return { ...result, push: null, push_error: errorPayload(error) };
        }
      }),
  );
};
