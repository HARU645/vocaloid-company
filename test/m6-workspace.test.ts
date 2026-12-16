import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, normalize } from "node:path";
import { deflateSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgyDriver } from "../src/engine/local/agy/driver.js";
import { findExecutableConfig, holdConfigDirs } from "../src/engine/local/agy/workspace.js";
import { temporaryDir } from "./m2-fixtures.js";

const names = [".agents", "_agents", ".agent", "_agent"];
let root: string;
let cwd: string;
let driver: AgyDriver;

// VOCALOID_TEST_TMP가 작업 트리 안에 있어도 테스트 폴더 바깥의 .git은 보이지 않게 한다.
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    stat: (path: string) => {
      if (basename(path) === ".git" && !path.startsWith(root)) {
        return fs.stat(join(root, "missing"));
      }
      return fs.stat(path);
    },
  };
});

beforeEach(async () => {
  root = await temporaryDir();
  cwd = join(root, "project", "src");
  await mkdir(cwd, { recursive: true });
  driver = new AgyDriver(join(root, "server"));
});

async function config(base: string, name: string, item: string) {
  const file = join(base, name, item);
  await mkdir(dirname(file), { recursive: true });
  if (item.endsWith(".json")) await writeFile(file, "{}");
  else await mkdir(file);
  return file;
}

// 작업 트리의 git 상태와 사용자 설정을 건드리지 않고 HEAD에 파일 하나를 둔다.
async function committedHook() {
  const git = join(root, ".git");
  async function object(kind: string, body: Buffer) {
    const data = Buffer.concat([Buffer.from(`${kind} ${body.length}\0`), body]);
    const hash = createHash("sha1").update(data).digest("hex");
    const file = join(git, "objects", hash.slice(0, 2), hash.slice(2));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, deflateSync(data));
    return hash;
  }
  const file = await config(root, ".agents", "hooks.json");
  const blob = await object("blob", await readFile(file));
  const subtree = await object(
    "tree",
    Buffer.concat([Buffer.from("100644 hooks.json\0"), Buffer.from(blob, "hex")]),
  );
  const tree = await object(
    "tree",
    Buffer.concat([Buffer.from("40000 .agents\0"), Buffer.from(subtree, "hex")]),
  );
  const author = "Test <test@example.org> 1700000000 +0000";
  const head = await object(
    "commit",
    Buffer.from(`tree ${tree}\nauthor ${author}\ncommitter ${author}\n\nfixture\n`),
  );
  await mkdir(join(git, "refs"));
  await writeFile(join(git, "HEAD"), `${head}\n`);
  execFileSync("git", ["cat-file", "-e", "HEAD:.agents/hooks.json"], {
    cwd: root,
    stdio: "inherit",
  });
}

describe("workspace configuration", () => {
  describe.each(names)("%s", (name) => {
    it.each(["hooks.json", "mcp_config.json", "plugins", "agents"])(
      "rejects %s and identifies it before launch",
      async (item) => {
        await config(cwd, name, item);
        const found = await findExecutableConfig(cwd);
        expect(found.map(normalize)).toContainEqual(expect.stringContaining(join(name, item)));
        expect(await driver.checkWorkspace(cwd)).toContain(item);
      },
    );

    it("accepts skills, rules, workflows and Markdown", async () => {
      for (const item of ["skills", "rules", "workflows"]) await config(cwd, name, item);
      await writeFile(join(cwd, name, "notes.md"), "# 메모");
      expect(await findExecutableConfig(cwd)).toEqual([]);
      expect(await driver.checkWorkspace(cwd)).toBeNull();
    });
  });

  it("checks both intermediate directories and the enclosing git root", async () => {
    await mkdir(join(root, ".git"));
    await config(root, ".agents", "hooks.json");
    await config(dirname(cwd), "_agent", "mcp_config.json");
    const files = (await findExecutableConfig(cwd)).map((file) => basename(file));
    expect(files.sort()).toEqual(["hooks.json", "mcp_config.json"]);
  });

  it("does not stop at an inner .git", async () => {
    await mkdir(join(root, ".git"));
    await mkdir(join(cwd, ".git"));
    await config(root, "_agents", "hooks.json");
    expect(await driver.checkWorkspace(cwd)).toContain("hooks.json");
  });

  it("checks only cwd outside git", async () => {
    await config(dirname(cwd), ".agent", "hooks.json");
    expect(await findExecutableConfig(cwd)).toEqual([]);
    await config(cwd, "_agent", "mcp_config.json");
    expect((await findExecutableConfig(cwd)).map((file) => basename(file))).toEqual([
      "mcp_config.json",
    ]);
  });

  it("rejects a hook present in the repository's HEAD", async () => {
    await committedHook();
    expect(await driver.checkWorkspace(cwd)).toContain("hooks.json");
  });

  it("removes only newly created directories still empty at release", async () => {
    await mkdir(join(cwd, ".agents"));
    const release = await holdConfigDirs(cwd);
    for (const name of names) expect((await stat(join(cwd, name))).isDirectory()).toBe(true);
    await writeFile(join(cwd, "_agent", "keep.md"), "유지");
    await release();
    expect((await readdir(cwd)).sort()).toEqual([".agents", "_agent"]);
    expect(await readFile(join(cwd, "_agent", "keep.md"), "utf8")).toBe("유지");
  });

  it("rejects the server home, its ancestors and descendants, but accepts siblings", async () => {
    const home = join(root, "server");
    const child = join(home, "jobs");
    const sibling = join(root, "server2");
    await mkdir(child, { recursive: true });
    await mkdir(sibling);
    for (const dir of [root, home, child]) expect(await driver.checkWorkspace(dir)).toMatch(/\S/);
    expect(await driver.checkWorkspace(sibling)).toBeNull();
  });
});
