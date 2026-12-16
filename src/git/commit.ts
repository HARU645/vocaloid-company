// 고른 파일만 커밋한다. 하루가 미리 스테이징해 둔 다른 파일은 그대로 둔다.
import { ToolError } from "../mcp/tool-result.js";
import { isCommittable } from "./changed-files.js";
import { gitFailed, type Repository } from "./repository.js";
import { selectUnchanged } from "./review.js";
import type { Snapshot } from "./snapshots.js";

const FROM_STDIN = ["--pathspec-from-file=-", "--pathspec-file-nul"];

export interface CommitOutcome {
  commit: string;
  files: string[];
}

export async function commitFiles(
  repo: Repository,
  snapshot: Snapshot,
  paths: readonly string[],
  message: string,
): Promise<CommitOutcome> {
  const files = await selectUnchanged(repo, snapshot, paths);
  const blocked = files.filter((file) => !isCommittable(file));
  if (blocked.length > 0) {
    throw new ToolError(
      "invalid_input",
      `이 도구로 커밋할 수 없는 항목입니다(충돌, 서브모듈, 안에 든 다른 저장소, 링크 폴더): ${blocked.map((f) => f.path).join(", ")}. files에서 빼세요.`,
    );
  }
  const tracked = new Set((await repo.must(["ls-files", "-z"])).split("\0"));
  const fresh = files.filter((file) => file.untracked && !tracked.has(file.path));
  const list = (items: readonly { path: string }[]) => items.map((f) => f.path).join("\0");
  // commit --only는 git이 모르는 파일을 받지 않는다. 이름만 올리고 내용은 커밋할 때 담는다.
  if (fresh.length > 0) {
    await repo.must(["add", "--intent-to-add", ...FROM_STDIN], { stdin: list(fresh) });
  }
  const args = ["commit", "--only", "--quiet", "-m", message, ...FROM_STDIN];
  const result = await repo.git(args, { stdin: list(files) });
  if (result.code !== 0) {
    if (fresh.length > 0) {
      const undo = repo.head === null ? ["rm", "--cached", "--quiet"] : ["reset", "--quiet"];
      await repo.git([...undo, ...FROM_STDIN], { stdin: list(fresh) });
    }
    throw gitFailed("commit", result);
  }
  const commit = (await repo.must(["rev-parse", "HEAD"])).trim();
  const show = ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", commit];
  return { commit, files: (await repo.must(show)).split("\0").filter((path) => path !== "") };
}
