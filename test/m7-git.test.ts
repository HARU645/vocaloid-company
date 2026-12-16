import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  failure,
  markerScript,
  put,
  type Repo,
  repository,
  sibling,
  special,
} from "./m7-fixtures.js";

let repo: Repo;
beforeEach(async () => {
  repo = await repository();
});

describe.each(["changes", "commit"])("%s repository", (tool) => {
  it("requires exactly one location and rejects a non-repository", async () => {
    const { cwd, root, call } = repo;
    const args = tool === "commit" ? { push: true } : {};
    for (const location of [{}, { cwd, job_id: "unknown" }]) {
      expect(await call(tool, { ...args, ...location })).toMatchObject(failure("invalid_input"));
    }
    const outside = join(root, "outside");
    await mkdir(outside);
    expect(await call(tool, { cwd: outside, ...args })).toMatchObject(failure("not_a_repository"));
  });

  it.each([
    ["filter.test.clean", "cat"],
    ["core.sshCommand", "ssh"],
    ["core.worktree", "."],
    ["include.path", "extra.conf"],
    ["credential.helper", "store"],
    ["remote.origin.receivepack", "git-receive-pack"],
    ["hook.test.command", "true"],
    ["gpg.program", "gpg"],
    ["gc.recentObjectsHook", "true"],
    ["other.unknown", "true"],
  ])("refuses local %s", async (key, value) => {
    const { cwd, git, call } = repo;
    git("config", "--local", key, value === "." ? cwd : value);
    const args = tool === "commit" ? { cwd, push: true } : { cwd };
    expect(await call(tool, args)).toMatchObject(failure("unsafe_repository"));
  });

  it("checks worktree-specific config as well as local config", async () => {
    const { cwd, git, call } = repo;
    git("config", "extensions.worktreeConfig", "true");
    git("config", "--worktree", "filter.bad.smudge", "cat");
    expect(await call(tool, tool === "commit" ? { cwd, push: true } : { cwd })).toMatchObject(
      failure("unsafe_repository"),
    );
  });
});

describe("changes", () => {
  it("compares HEAD to disk without changing the index or worktree", async () => {
    const { cwd, git, save, changes } = repo;
    await put(cwd, special, "base\n");
    await put(cwd, sibling, "delete\n");
    await put(cwd, ".gitignore", "*.ignored\n");
    const head = save();
    await put(cwd, special, "staged\n");
    await put(cwd, "added", "first\n");
    git("add", "-A");
    await put(cwd, special, "working\nsecond\n");
    await unlink(join(cwd, sibling));
    await put(cwd, "skip.ignored");
    await put(cwd, "new.txt");
    const index = join(cwd, ".git", "index");
    const before = await readFile(index);
    const view = await changes();
    expect(await readFile(index)).toEqual(before);
    expect(await readFile(join(cwd, special), "utf8")).toBe("working\nsecond\n");
    expect(view).toMatchObject({ root: cwd, branch: "main", head, total_files: 4 });
    expect(view.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: special,
          kind: "modified",
          additions: 2,
          deletions: 1,
          untracked: false,
          edited_by_worker: null,
          committable: true,
        }),
        expect.objectContaining({
          path: sibling,
          kind: "deleted",
          additions: 0,
          deletions: 1,
          committable: true,
        }),
        expect.objectContaining({ path: "added", kind: "added", untracked: false }),
        expect.objectContaining({
          path: "new.txt",
          kind: "added",
          untracked: true,
          committable: true,
          diff: expect.stringContaining("+new"),
        }),
      ]),
    );
    const diff = view.files.find((f) => f.path === special)?.diff;
    for (const line of ["-base", "+working", "+second"]) expect(diff).toContain(line);
    expect(diff).not.toContain("staged");
  });

  it("shows staged and untracked files before the first commit and flags autorun paths", async () => {
    const { cwd, git, changes } = repo;
    const paths = [
      ".agents/hooks.json",
      ".claude/settings.json",
      ".codex/config.toml",
      ".vscode/tasks.json",
      ".husky/pre-commit",
      ".github/workflows/test.yml",
      "pkg/package.json",
      ".mcp.json",
    ];
    for (const path of paths) await put(cwd, path);
    git("add", ".mcp.json");
    await put(cwd, "plain.txt");
    const view = await changes();
    expect(view.total_files).toBe(paths.length + 1);
    expect(view.autorun_files.sort()).toEqual(paths.sort());
    for (const file of view.files) {
      expect(file).toMatchObject({
        kind: "added",
        autorun: paths.includes(file.path),
        untracked: file.path !== ".mcp.json",
      });
    }
  });

  it("scopes cwd and job_id to a subfolder, keeping repository paths and recorded edits", async () => {
    const { cwd, engine, changes, save } = repo;
    await put(cwd, "outside");
    await put(cwd, special);
    save();
    await put(cwd, "outside", "changed\n");
    await put(cwd, special, "worker\n");
    await put(cwd, sibling);
    const sub = join(cwd, "문서");
    const { jobId } = await engine.start({
      cwd: sub,
      provider: "claude",
      network: { domains: [] },
      prompt: "test",
    });
    engine.finish(jobId, "done");
    const status = await engine.status(jobId);
    vi.spyOn(engine, "status").mockResolvedValue({ ...status, edited: [join(cwd, special)] });
    for (const args of [{ cwd: sub }, { job_id: jobId }]) {
      const view = await changes(args);
      expect(view).toMatchObject({ root: cwd, total_files: 2 });
      expect(view.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: special,
            edited_by_worker: "job_id" in args ? true : null,
          }),
          expect.objectContaining({
            path: sibling,
            edited_by_worker: "job_id" in args ? false : null,
          }),
        ]),
      );
    }
  });

  it("marks a nested repository uncommittable and does not list its contents", async () => {
    const { cwd, init, changes, call } = repo;
    const nested = join(cwd, "nested");
    await init(nested);
    await put(nested, "inner.txt");
    const { snapshot, files } = await changes();
    expect(files).toMatchObject([{ kind: "nested_repository", committable: false }]);
    expect(
      await call("commit", { cwd, snapshot, files: files.map((f) => f.path), message: "nested" }),
    ).toMatchObject(failure("invalid_input"));
  });

  it("omits binary data", async () => {
    await writeFile(join(repo.cwd, "data.bin"), Buffer.from([0, 1, 0, 255]));
    expect((await repo.changes()).files).toMatchObject([
      { path: "data.bin", diff_omitted: "binary" },
    ]);
  });

  it("refuses to commit a conflicted file", async () => {
    const { cwd, git, save, call, changes } = repo;
    await put(cwd, "both", "base\n");
    save();
    git("switch", "-qc", "side");
    await put(cwd, "both", "side\n");
    save("side");
    git("switch", "-q", "main");
    await put(cwd, "both", "main\n");
    save("main");
    expect(() => git("merge", "--no-edit", "side")).toThrow();
    expect(git("ls-files", "-u")).toContain("both");
    const { snapshot, files } = await changes();
    expect.soft(files).toMatchObject([{ path: "both", kind: "conflicted", committable: false }]);
    expect(
      await call("commit", { cwd, snapshot, files: ["both"], message: "unresolved" }),
    ).toMatchObject(failure("invalid_input"));
  });

  it("lists a changed submodule without allowing a commit", async () => {
    const { cwd, git, init, gitAt, changes, call } = repo;
    const dir = join(cwd, "lib");
    await init(dir);
    gitAt(dir, "commit", "-qm", "first", "--allow-empty");
    git("update-index", "--add", "--cacheinfo", "160000", gitAt(dir, "rev-parse", "HEAD"), "lib");
    git("commit", "-qm", "record gitlink");
    gitAt(dir, "commit", "-qm", "next", "--allow-empty");
    const { snapshot, files } = await changes();
    expect(files).toMatchObject([{ path: "lib", kind: "submodule", committable: false }]);
    expect(
      await call("commit", { cwd, snapshot, files: ["lib"], message: "update lib" }),
    ).toMatchObject(failure("invalid_input"));
  });

  it("shows the link target without reading its contents", async () => {
    const { root, cwd, changes } = repo;
    const target = join(root, "outside");
    await put(target, "secret", "private contents\n");
    await symlink(target, join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");
    const view = await changes();
    expect(view.files).toMatchObject([{ path: "link", diff: expect.stringContaining("outside") }]);
    expect(JSON.stringify(view)).not.toContain("private contents");
  });

  it("limits the combined diff and returns complete, ordered file slices", async () => {
    const { cwd, changes, call } = repo;
    const lines = Array.from(
      { length: 3500 },
      (_, i) => `메모 내용 ${i.toString().padStart(5, "0")}`,
    );
    await put(cwd, "a.txt", "line\n".repeat(3500));
    await put(cwd, "b.txt", "line\n".repeat(3500));
    await put(cwd, special, `${lines.join("\n")}\n`);
    const { snapshot, files } = await changes();
    expect(files.reduce((n, f) => n + (f.diff?.length ?? 0), 0)).toBeLessThanOrEqual(30_000);
    expect(files.filter((f) => f.diff_omitted === "read_separately").length).toBeGreaterThanOrEqual(
      2,
    );
    let offset = 0;
    let diff = "";
    for (;;) {
      const part = await call("changes", { cwd, snapshot, file: special, offset });
      expect(part).toMatchObject({
        isError: false,
        data: { snapshot, path: special, diff: expect.any(String) },
      });
      const chunk = String(part.data?.diff);
      expect(chunk.length).toBeLessThanOrEqual(30_000);
      diff += chunk;
      const next = part.data?.next_offset;
      if (next === null) break;
      expect(next).toBeGreaterThan(offset);
      offset = Number(next);
      expect(offset).toBeLessThan(200_000);
    }
    expect(offset).toBeGreaterThan(0);
    expect(diff.split(/\r?\n/).filter((line) => line.startsWith("+메모"))).toEqual(
      lines.map((line) => `+${line}`),
    );
  });

  it("requires snapshot and file together", async () => {
    const { cwd, changes, call } = repo;
    await put(cwd, special);
    const { snapshot } = await changes();
    for (const params of [{ snapshot }, { file: special }]) {
      expect(await call("changes", { cwd, ...params })).toMatchObject(failure("invalid_input"));
    }
  });

  it("does not allow committing a file beyond the first 300", async () => {
    const { cwd, changes, call } = repo;
    const paths = Array.from({ length: 301 }, (_, i) => `file${i}.txt`);
    for (const path of paths) await put(cwd, path);
    const view = await changes();
    expect(view.total_files).toBe(301);
    expect(view.files).toHaveLength(300);
    const hidden = paths.find((path) => !view.files.some((file) => file.path === path));
    expect(hidden).toBeDefined();
    expect(
      await call("commit", { cwd, snapshot: view.snapshot, files: [hidden], message: "hidden" }),
    ).toMatchObject(failure("invalid_input"));
  }, 30_000);
});

describe("git program isolation", () => {
  it.each(["textconv", "command"])(
    "disables global diff driver %s with a positive control",
    async (key) => {
      const { cwd, git, globalConfig, changes, save } = repo;
      await put(cwd, "sample.txt", "old\n");
      await put(cwd, ".gitattributes", "*.txt diff=marker\n");
      save();
      await put(cwd, "sample.txt", "after\n");
      const mark = join(cwd, ".git", "called");
      await markerScript(join(cwd, ".git", "diff-marker"), mark);
      git("config", "--file", globalConfig, `diff.marker.${key}`, ".git/diff-marker");
      git("diff", "--", "sample.txt");
      expect(await readFile(mark, "utf8")).toContain("yes");
      await unlink(mark);
      const view = await changes();
      await expect(readFile(mark)).rejects.toMatchObject({ code: "ENOENT" });
      expect(view.files).toMatchObject([
        { path: "sample.txt", diff: expect.stringContaining("+after") },
      ]);
    },
  );

  it("ignores git.exe in the worktree", async () => {
    const { cwd, root, changes } = repo;
    const binary = join(cwd, "git.exe");
    const mark = join(root, "called");
    const preload = join(root, "marker.cjs");
    await put(cwd, ".gitignore", "git.exe\n");
    await writeFile(
      preload,
      `require('node:fs').writeFileSync(${JSON.stringify(mark)}, 'yes'); process.exit(0)`,
    );
    await copyFile(process.execPath, binary);
    // 켜져 있으면 Windows가 작업 폴더를 찾지 않아 막지 않아도 통과한다. Claude Code의 셸에는 켜져 있다.
    vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined);
    vi.stubEnv("NODE_OPTIONS", `--require="${preload.replaceAll("\\", "/")}"`);
    execFileSync(binary, ["--eval", ""], { cwd, stdio: "inherit", windowsHide: true });
    expect(await readFile(mark, "utf8")).toBe("yes");
    await unlink(mark);
    await changes();
    await expect(readFile(mark)).rejects.toMatchObject({ code: "ENOENT" });
  }, 15_000);
});
