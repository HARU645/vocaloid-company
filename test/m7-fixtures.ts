import { execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, onTestFinished, vi } from "vitest";
import { FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";

export const special = "문서/작업 [1].txt";
export const sibling = "문서/작업 1.txt";

export async function put(cwd: string, path: string, body = "new\n") {
  const file = join(cwd, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, body);
}

// Git for Windows는 shebang의 실행 파일 이름을 PATH에서 찾는다.
export async function markerScript(file: string, marker: string) {
  const node = process.platform === "win32" ? "/usr/bin/node" : "/usr/bin/env node";
  await writeFile(
    file,
    `#!${node}\nimport("node:fs").then(fs => fs.writeFileSync(${JSON.stringify(marker)}, "yes"));\n`,
    { mode: 0o755 },
  );
}

export async function repository() {
  const root = await realpath(await temporaryDir());
  const cwd = join(root, "repo");
  const companyHome = join(root, "company");
  const globalConfig = join(root, "gitconfig");
  await mkdir(companyHome);
  await writeFile(globalConfig, "");
  vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_ATTR_NOSYSTEM", "1");
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_CONFIG_COUNT",
  ]) {
    vi.stubEnv(name, undefined);
  }
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  // Windows 샌드박스에서 Node의 자식 프로세스 파이프 대신 파일로 출력을 받는다.
  function gitAt(dir: string, ...args: string[]) {
    const output = join(root, "git-output");
    const fd = openSync(output, "w");
    try {
      execFileSync("git", args, { cwd: dir, windowsHide: true, stdio: ["ignore", fd, "inherit"] });
    } finally {
      closeSync(fd);
    }
    return readFileSync(output, "utf8").trimEnd();
  }

  async function init(dir: string, bare = false) {
    await mkdir(dir, { recursive: true });
    gitAt(dir, "init", "-q", "-b", "main", ...(bare ? ["--bare"] : []));
    gitAt(dir, "config", "user.name", "M7 Test");
    gitAt(dir, "config", "user.email", "m7@example.org");
    gitAt(dir, "config", "core.autocrlf", "false");
  }

  await init(cwd);
  const git = (...args: string[]) => gitAt(cwd, ...args);
  function save(message = "base") {
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  }

  async function remote() {
    const dir = join(root, "remote.git");
    await init(dir, true);
    const url = pathToFileURL(dir).href;
    git("remote", "add", "origin", url);
    return { dir, url, head: () => gitAt(dir, "rev-parse", "refs/heads/main") };
  }

  const engine = new FakeEngine();
  const call = await connectTools(engine, { companyHome, pushProtocols: ["file"] });
  async function changes(args: Record<string, unknown> = { cwd }) {
    const response = await call("changes", args);
    expect(response, JSON.stringify(response.data)).toMatchObject({
      isError: false,
      data: { snapshot: expect.any(String), files: expect.any(Array) },
    });
    return response.data as {
      snapshot: string;
      files: { path: string; diff: string | null; diff_omitted: string | null }[];
      autorun_files: string[];
      total_files: number;
    };
  }
  return {
    root,
    cwd,
    companyHome,
    globalConfig,
    git,
    gitAt,
    init,
    save,
    remote,
    engine,
    call,
    changes,
  };
}

export type Repo = Awaited<ReturnType<typeof repository>>;

export function failure(error: string) {
  return { isError: true, data: { error } };
}
