// 지금 브랜치를 같은 이름으로 push한다. 강제 push는 없다.
import { ToolError } from "../mcp/tool-result.js";
import { gitFailed, type Repository } from "./repository.js";
import { redactUrl } from "./run-git.js";

/** 앱의 도구 호출 제한(60초)보다 먼저 끝나야 결과를 알릴 수 있다. */
const PUSH_TIMEOUT_MS = 45_000;

export interface PushOutcome {
  remote: string;
  url: string;
  branch: string;
}

export async function pushBranch(repo: Repository): Promise<PushOutcome> {
  const { branch } = repo;
  if (branch === null) {
    throw new ToolError(
      "invalid_input",
      "지금 브랜치 위에 있지 않아(detached HEAD) push할 수 없습니다. 어느 브랜치에 올릴지 하루에게 물어보세요.",
    );
  }
  // 훅을 끄고 push하므로 LFS의 pre-push 훅이 돌지 않아 파일 본체가 올라가지 않는다.
  const lfs = await repo.git([
    "--no-literal-pathspecs",
    "ls-files",
    "-z",
    ":(top,attr:filter=lfs)",
  ]);
  if (lfs.code !== 0 || lfs.stdout !== "") {
    throw new ToolError(
      "git_failed",
      "Git LFS 파일이 있는 저장소라 push하지 않았습니다(LFS 파일 본체가 빠짐). 하루에게 PC에서 git push를 실행해 달라고 하세요.",
    );
  }
  const value = async (key: string) => (await repo.git(["config", "--get", key])).stdout.trim();
  const upstream = await value(`branch.${branch}.remote`);
  const remotes = (await repo.must(["remote"])).split("\n").filter((name) => name !== "");
  const wanted = [
    await value(`branch.${branch}.pushRemote`),
    await value("remote.pushDefault"),
    upstream,
    "origin",
    ...(remotes.length === 1 ? remotes : []),
  ];
  // 설정값을 그대로 넘기면 -로 시작하는 값이 옵션이 된다. 등록된 이름만 쓴다.
  const remote = wanted.find((name) => remotes.includes(name));
  if (remote === undefined) {
    throw new ToolError(
      "invalid_input",
      "push할 원격 저장소를 정할 수 없습니다(등록된 원격이 없거나 여러 개). 하루에게 어디에 올릴지 물어보세요.",
    );
  }
  const ref = `refs/heads/${branch}`;
  const result = await repo.git(
    [
      "push",
      "--quiet",
      "--recurse-submodules=no",
      ...(upstream === "" ? ["--set-upstream"] : []),
      "--",
      remote,
      `${ref}:${ref}`,
    ],
    { timeoutMs: PUSH_TIMEOUT_MS },
  );
  if (result.code !== 0) throw gitFailed("push", result);
  const url = redactUrl((await repo.must(["remote", "get-url", "--push", "--", remote])).trim());
  return { remote, url, branch };
}
