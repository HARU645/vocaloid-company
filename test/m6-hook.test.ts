import { execFileSync } from "node:child_process";
import { mkdir, open, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { HOOK_FILE } from "../src/engine/local/agy/worker-home.js";
import type { Grants } from "../src/engine/types.js";
import { temporaryDir } from "./m2-fixtures.js";

let root: string;
let cwd: string;
let hook: string;
let log: string;
let outside: string;
let folders: Grants["folders"];

beforeEach(async () => {
  root = await realpath(await temporaryDir());
  cwd = join(root, "work");
  outside = join(root, "outside");
  hook = join(root, "hook.cjs");
  log = join(root, "refusals.jsonl");
  folders = [];
  await mkdir(cwd);
  await mkdir(outside);
  await writeFile(hook, HOOK_FILE);
  await writeFile(log, "");
});

async function request(kind: "read" | "write", path: string) {
  const toolCall =
    kind === "read"
      ? { name: "view_file", args: { AbsolutePath: path } }
      : { name: "write_to_file", args: { TargetFile: path } };
  const input = join(root, "event.json");
  const output = join(root, "decision.json");
  await writeFile(input, JSON.stringify({ cwd, toolCall }));
  // Windows 샌드박스에서도 자식 프로세스가 파이프 없이 표준 입출력을 쓸 수 있게 한다.
  const stdin = await open(input, "r");
  const stdout = await open(output, "w");
  try {
    execFileSync(process.execPath, [hook], {
      cwd,
      windowsHide: true,
      stdio: [stdin.fd, stdout.fd, "inherit"],
      env: {
        ...process.env,
        VC_REFUSALS: log,
        VC_GRANTS: JSON.stringify({ folders, domains: [] }),
      },
    });
  } finally {
    await stdin.close();
    await stdout.close();
  }
  return JSON.parse(await readFile(output, "utf8"));
}

async function denied(kind: "read" | "write", path: string, target = path) {
  expect(await request(kind, path)).toMatchObject({
    decision: "deny",
    reason: expect.stringMatching(/\S/),
  });
  const lines = (await readFile(log, "utf8")).trim().split(/\r?\n/);
  expect(lines.map((line) => JSON.parse(line))).toEqual([{ kind, target }]);
}

describe("Rin PreToolUse hook", () => {
  it.each(["read", "write"] as const)("permits %s inside cwd without logging", async (kind) => {
    await writeFile(join(cwd, "메모.txt"), "");
    expect(await request(kind, join(cwd, "메모.txt"))).toEqual({});
    expect(await request(kind, join("sub", "new.txt"))).toEqual({});
    expect(await readFile(log, "utf8")).toBe("");
  });

  it.each(["read", "write"] as const)("denies and records %s outside cwd", async (kind) => {
    const file = join(outside, "보고서.txt");
    await writeFile(file, "");
    await denied(kind, file);
  });

  it("checks path components rather than a shared prefix", async () => {
    const sibling = join(root, "work2");
    await mkdir(sibling);
    await denied("read", join(sibling, "private.txt"));
  });

  it("allows reading but not writing in a read-only grant", async () => {
    folders.push({ path: outside, access: "read" });
    const target = join(outside, "file.txt");
    expect(await request("read", target)).toEqual({});
    await denied("write", target);
  });

  it("permits writes in a writable grant", async () => {
    folders.push({ path: outside, access: "write" });
    expect(await request("write", join(outside, "file.txt"))).toEqual({});
    expect(await readFile(log, "utf8")).toBe("");
  });

  it.each(["read", "write"] as const)(
    "resolves directory links before judging %s",
    async (kind) => {
      const link = join(cwd, "link");
      await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
      const name = kind === "read" ? "existing.txt" : join("new", "missing.txt");
      if (kind === "read") await writeFile(join(outside, name), "");
      await denied(kind, join(link, name), join(outside, name));
    },
  );

  it.each([".agents", "_agents", ".agent", "_agent"])("blocks writes under %s", async (name) => {
    await mkdir(join(cwd, name));
    await denied("write", join(cwd, name, "hooks.json"));
  });
});
