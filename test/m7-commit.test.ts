import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectTools } from "./m2-fixtures.js";
import {
  failure,
  markerScript,
  put,
  type Repo,
  repository,
  sibling,
  special,
} from "./m7-fixtures.js";

vi.setConfig({ testTimeout: 20_000 });

let repo: Repo;

beforeEach(async () => {
  repo = await repository();
});

describe("commit", () => {
  it("commits only literal paths including an addition and deletion, preserving another staged blob", async () => {
    const { cwd, save, git, changes, call } = repo;
    for (const path of [special, sibling, "remove"]) await put(cwd, path, "base\n");
    save();
    await put(cwd, sibling, "staged\n");
    git("add", "-A");
    await put(cwd, sibling, "unstaged\n");
    await put(cwd, special, "reviewed\n");
    await put(cwd, "new file");
    await unlink(join(cwd, "remove"));
    const { snapshot } = await changes();
    await put(cwd, sibling, "later\n");
    const files = [special, "remove", "new file"];
    const response = await call("commit", { cwd, files, message: "선택한 변경", snapshot });
    const head = git("rev-parse", "HEAD");
    expect(response).toMatchObject({
      isError: false,
      data: { root: cwd, branch: "main", head, commit: head, push: null },
    });
    expect(response.data?.files).toHaveLength(files.length);
    expect(response.data?.files).toEqual(expect.arrayContaining(files));
    expect(
      git("-c", "core.quotePath=false", "diff", "--name-only", "HEAD^", "HEAD").split("\n").sort(),
    ).toEqual(files.sort());
    expect(git("log", "-1", "--format=%s")).toBe("선택한 변경");
    expect(git("show", `HEAD:${special}`)).toBe("reviewed");
    expect(git("show", `HEAD:${sibling}`)).toBe("base");
    expect(git("show", `:${sibling}`)).toBe("staged");
    expect(await readFile(join(cwd, sibling), "utf8")).toBe("later\n");
  });

  it("makes an initial commit by job_id with paths relative to the root", async () => {
    const { cwd, engine, git, changes, call } = repo;
    await put(cwd, special);
    await put(cwd, "outside");
    const { jobId: job_id } = await engine.start({
      provider: "codex",
      cwd: join(cwd, "문서"),
      prompt: "edit",
      network: { domains: [] },
    });
    engine.finish(job_id, "ok");
    const { snapshot } = await changes({ job_id });
    const result = await call("commit", { job_id, snapshot, files: [special], message: "first" });
    expect(result).toMatchObject({ isError: false, data: { files: [special] } });
    expect(git("-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", "HEAD")).toBe(special);
  });

  it("restores the index when updating the branch fails after staging", async () => {
    const { cwd, save, git, changes, call } = repo;
    await put(cwd, "chosen", "old\n");
    const head = save();
    await put(cwd, "chosen", "staged\n");
    await put(cwd, "other", "keep\n");
    git("add", "-A");
    await put(cwd, "chosen", "working\n");
    await put(cwd, "new");
    const { snapshot } = await changes();
    const before = git("ls-files", "--stage");
    const lock = join(cwd, ".git", "refs", "heads", "main.lock");
    await writeFile(lock, "");
    const response = await call("commit", {
      cwd,
      files: ["chosen", "new"],
      message: "locked",
      snapshot,
    });
    await unlink(lock);
    expect(response).toMatchObject(failure("git_failed"));
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("ls-files", "--stage")).toBe(before);
    expect(await readFile(join(cwd, "chosen"), "utf8")).toBe("working\n");
    expect(await readFile(join(cwd, "new"), "utf8")).toBe("new\n");
  });

  it("removes only the new index entry after a failed first commit", async () => {
    const { cwd, git, changes, call } = repo;
    await put(cwd, "keep");
    git("add", "keep");
    await put(cwd, "new");
    const { snapshot } = await changes();
    const before = git("ls-files", "--stage");
    const lock = join(cwd, ".git", "refs", "heads", "main.lock");
    await writeFile(lock, "");
    const response = await call("commit", { cwd, snapshot, files: ["new"], message: "first" });
    await unlink(lock);
    expect(response).toMatchObject(failure("git_failed"));
    expect(git("ls-files", "--stage")).toBe(before);
    expect(await readFile(join(cwd, "new"), "utf8")).toBe("new\n");
  });

  it.each(["file", "HEAD", "branch"])(
    "rejects stale %s for both a diff slice and commit",
    async (change) => {
      const { cwd, save, git, changes, call } = repo;
      await put(cwd, "tracked");
      save();
      await put(cwd, "tracked", "reviewed\n");
      const { snapshot } = await changes();
      if (change === "file") await put(cwd, "tracked", "replaced\n");
      if (change === "HEAD") git("commit", "--allow-empty", "-qm", "moved");
      if (change === "branch") git("switch", "-qc", "another");
      const head = git("rev-parse", "HEAD");
      expect(await call("changes", { cwd, snapshot, file: "tracked" })).toMatchObject(
        failure("snapshot_changed"),
      );
      expect(
        await call("commit", { cwd, snapshot, files: ["tracked"], message: "stale" }),
      ).toMatchObject(failure("snapshot_changed"));
      expect(git("rev-parse", "HEAD")).toBe(head);
    },
  );

  it("rejects unknown, foreign and unlisted paths or snapshots", async () => {
    const { root, cwd, git, init, save, changes, call } = repo;
    await put(cwd, "tracked");
    const head = save();
    await put(cwd, "chosen");
    const { snapshot } = await changes();
    await put(cwd, "later");
    const other = join(root, "second");
    await init(other);
    await put(other, "chosen");
    const args = { cwd, files: ["chosen"], message: "bad" };
    for (const input of [
      args,
      { ...args, snapshot: "unknown" },
      { ...args, snapshot, cwd: other },
      { ...args, snapshot, files: ["chosen", "later"] },
    ]) {
      expect(await call("commit", input)).toMatchObject(failure("invalid_input"));
    }
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("ls-files")).toBe("tracked");
  });
});

describe("push", () => {
  it("pushes the current branch under the same name", async () => {
    const { cwd, git, remote, save, changes, call, gitAt } = repo;
    await put(cwd, "base");
    save();
    const { dir, url } = await remote();
    git("switch", "-qc", "topic/test");
    await put(cwd, "chosen");
    const { snapshot } = await changes();
    const result = await call("commit", {
      cwd,
      snapshot,
      files: ["chosen"],
      message: "push",
      push: true,
    });
    expect(result, JSON.stringify(result.data)).toMatchObject({
      isError: false,
      data: { push: { remote: "origin", url, branch: "topic/test" } },
    });
    expect(gitAt(dir, "rev-parse", "refs/heads/topic/test")).toBe(git("rev-parse", "HEAD"));
  });

  it("keeps a non-fast-forward commit locally, rejects push-only, then retries without another commit", async () => {
    const { cwd, git, remote, save, changes, call } = repo;
    const upstream = await remote();
    await put(cwd, "base");
    const base = save();
    git("switch", "-qc", "remote-tip");
    git("commit", "-qm", "remote", "--allow-empty");
    git("push", "-q", "origin", "remote-tip:main");
    const remoteHead = upstream.head();
    git("switch", "-q", "main");
    await put(cwd, "chosen");
    const { snapshot } = await changes();
    const result = await call("commit", {
      cwd,
      snapshot,
      files: ["chosen"],
      message: "local",
      push: true,
    });
    const local = git("rev-parse", "HEAD");
    expect(result).toMatchObject({
      isError: false,
      data: {
        commit: local,
        push: null,
        push_error: { error: expect.any(String), message: expect.stringMatching(/\S/) },
      },
    });
    expect(git("rev-parse", "HEAD^")).toBe(base);
    expect(upstream.head()).toBe(remoteHead);
    expect((await call("commit", { cwd, push: true })).isError).toBe(true);
    expect(upstream.head()).toBe(remoteHead);
    git("merge", "-q", "--no-edit", "remote-tip");
    const merged = git("rev-parse", "HEAD");
    expect(await call("commit", { cwd, push: true })).toMatchObject({
      isError: false,
      data: { push: { remote: "origin", branch: "main" } },
    });
    expect(upstream.head()).toBe(merged);
    expect(git("rev-parse", "HEAD")).toBe(merged);
  }, 30_000);

  it("rejects file remotes by default", async () => {
    const { cwd, gitAt, save, remote, engine, companyHome } = repo;
    await put(cwd, "local");
    save();
    const upstream = await remote();
    const call = await connectTools(engine, { companyHome });
    expect(await call("commit", { cwd, push: true })).toMatchObject({
      isError: true,
      data: { message: expect.stringMatching(/file/i) },
    });
    expect(gitAt(upstream.dir, "for-each-ref", "refs/heads")).toBe("");
  });

  it("rejects a repository with an LFS pointer before pushing", async () => {
    const { cwd, gitAt, save, remote, call } = repo;
    await put(cwd, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    await put(
      cwd,
      "asset.bin",
      `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
    );
    save();
    const upstream = await remote();
    expect(await call("commit", { cwd, push: true })).toMatchObject({
      isError: true,
      data: { message: expect.stringMatching(/LFS/i) },
    });
    expect(gitAt(upstream.dir, "for-each-ref", "refs/heads")).toBe("");
  });
});

it("disables repository hooks and fsmonitor throughout changes and commit", async () => {
  const { cwd, save, git, changes, call } = repo;
  await put(cwd, "file", "base\n");
  save();
  const hooks = join(cwd, ".git", "custom-hooks");
  await mkdir(hooks);
  const names = ["pre-commit", "commit-msg", "post-commit", "fsmonitor"];
  const marker = (name: string) => join(cwd, ".git", `${name}.called`);
  for (const name of names) {
    await markerScript(join(hooks, name), marker(name));
  }
  git("config", "core.hooksPath", hooks.replaceAll("\\", "/"));
  git("config", "core.fsmonitor", join(hooks, "fsmonitor").replaceAll("\\", "/"));
  await put(cwd, "file", "control\n");
  git("commit", "-qam", "ordinary");
  for (const name of names) {
    expect(await readFile(marker(name), "utf8")).toContain("yes");
    await unlink(marker(name));
  }

  await put(cwd, "file", "reviewed\n");
  const { snapshot } = await changes();
  const response = await call("commit", {
    cwd,
    snapshot,
    files: ["file"],
    message: "safe",
  });
  for (const name of names) {
    await expect(readFile(marker(name))).rejects.toMatchObject({ code: "ENOENT" });
  }
  expect(response.isError).toBe(false);
}, 30_000);

it("disables pre-push after an ordinary push runs it", async () => {
  const { cwd, save, git, changes, call, remote } = repo;
  const upstream = await remote();
  const marker = join(cwd, ".git", "pushed");
  await markerScript(join(cwd, ".git", "hooks", "pre-push"), marker);
  await put(cwd, "file", "control\n");
  save();
  git("push", "-q", "origin", "main");
  expect(await readFile(marker, "utf8")).toBe("yes");
  await unlink(marker);
  await put(cwd, "file", "reviewed\n");
  const { snapshot } = await changes();
  const response = await call("commit", {
    cwd,
    snapshot,
    files: ["file"],
    message: "safe",
    push: true,
  });
  await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  expect(response).toMatchObject({ isError: false, data: { push: { branch: "main" } } });
  expect(upstream.head()).toBe(response.data?.commit);
}, 30_000);
