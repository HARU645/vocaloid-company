import { execFileSync } from "node:child_process";
import { mkdir, open, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { AgyDriver } from "../src/engine/local/agy/driver.js";
import { HOOK_FILE, ownOutputDir } from "../src/engine/local/agy/worker-home.js";
import type { WorkerDriver } from "../src/engine/local/driver.js";
import { JobStore } from "../src/engine/local/job-store.js";
import { LocalEngine } from "../src/engine/local/local-engine.js";
import { temporaryDir } from "./m2-fixtures.js";

// 가짜 agy는 node로 띄운다. Windows에서 .cmd는 shell 없이 띄울 수 없다.
const fakeArgs = vi.hoisted(() => ({ script: "" }));
vi.mock("../src/engine/local/agy/protocol.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/engine/local/agy/protocol.js")>();
  return { ...original, buildArgs: () => [fakeArgs.script] };
});

const OWN_ID = "11111111-aaaa-4bbb-8ccc-000000000001";
const OTHER_ID = "22222222-aaaa-4bbb-8ccc-000000000002";

describe("ownOutputDir", () => {
  it("points at the steps folder of one conversation in the worker home", () => {
    const home = join("C:", "company", "worker-homes", "gemini");
    expect(ownOutputDir(home, OWN_ID)).toBe(
      join(home, ".gemini", "antigravity-cli", "brain", OWN_ID, ".system_generated", "steps"),
    );
  });
});

describe("Rin hook and the conversation's own output folder", () => {
  let root: string;
  let cwd: string;
  let hook: string;
  let log: string;
  let home: string;
  let ownFile: string;
  let env: Record<string, string | undefined>;

  beforeEach(async () => {
    root = await realpath(await temporaryDir());
    cwd = join(root, "work");
    hook = join(root, "hook.cjs");
    log = join(root, "refusals.jsonl");
    home = join(root, "home");
    ownFile = join(root, "own-output.txt");
    await mkdir(cwd);
    await mkdir(join(ownOutputDir(home, OWN_ID), "3"), { recursive: true });
    await mkdir(join(ownOutputDir(home, OTHER_ID), "3"), { recursive: true });
    await writeFile(join(ownOutputDir(home, OWN_ID), "3", "output.txt"), "full");
    await writeFile(join(ownOutputDir(home, OTHER_ID), "3", "output.txt"), "other");
    await writeFile(hook, HOOK_FILE);
    await writeFile(log, "");
    await writeFile(ownFile, ownOutputDir(home, OWN_ID));
    env = { VC_OWN_OUTPUT: ownFile };
  });

  async function request(kind: "read" | "write", path: string) {
    const toolCall =
      kind === "read"
        ? { name: "view_file", args: { AbsolutePath: path } }
        : { name: "write_to_file", args: { TargetFile: path } };
    const input = join(root, "event.json");
    const output = join(root, "decision.json");
    await writeFile(input, JSON.stringify({ cwd, toolCall }));
    const stdin = await open(input, "r");
    const stdout = await open(output, "w");
    try {
      const base = { ...process.env };
      delete base.VC_OWN_OUTPUT;
      execFileSync(process.execPath, [hook], {
        cwd,
        windowsHide: true,
        stdio: [stdin.fd, stdout.fd, "inherit"],
        env: {
          ...base,
          VC_REFUSALS: log,
          VC_GRANTS: JSON.stringify({ folders: [], domains: [] }),
          ...env,
        },
      });
    } finally {
      await stdin.close();
      await stdout.close();
    }
    return JSON.parse(await readFile(output, "utf8"));
  }

  async function refusals() {
    const text = (await readFile(log, "utf8")).trim();
    return text === "" ? [] : text.split(/\r?\n/).map((line) => JSON.parse(line));
  }

  async function denied(kind: "read" | "write", path: string, target = path) {
    expect(await request(kind, path)).toMatchObject({ decision: "deny" });
    expect(await refusals()).toEqual([{ kind, target }]);
  }

  const ownOutputFile = () => join(ownOutputDir(home, OWN_ID), "3", "output.txt");

  it("permits reading the full output of its own conversation without logging", async () => {
    expect(await request("read", ownOutputFile())).toEqual({});
    expect(await request("read", ownOutputDir(home, OWN_ID))).toEqual({});
    expect(await refusals()).toEqual([]);
  });

  it("denies and records writing into its own steps folder", async () => {
    await denied("write", ownOutputFile());
  });

  it("denies reading another conversation's steps folder", async () => {
    await denied("read", join(ownOutputDir(home, OTHER_ID), "3", "output.txt"));
  });

  it("denies reading elsewhere in brain, even in the same conversation", async () => {
    const transcript = join(
      home,
      ".gemini",
      "antigravity-cli",
      "brain",
      OWN_ID,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await denied("read", transcript);
  });

  it("denies escaping the steps folder with ..", async () => {
    const escaped = join(ownOutputDir(home, OWN_ID), "..", "logs", "transcript.jsonl");
    await denied(
      "read",
      escaped,
      join(
        home,
        ".gemini",
        "antigravity-cli",
        "brain",
        OWN_ID,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ),
    );
  });

  it("follows links inside the steps folder before judging", async () => {
    const secret = join(root, "secret");
    await mkdir(secret);
    await writeFile(join(secret, "key.txt"), "");
    const link = join(ownOutputDir(home, OWN_ID), "4");
    await symlink(secret, link, process.platform === "win32" ? "junction" : "dir");
    await denied("read", join(link, "key.txt"), join(secret, "key.txt"));
  });

  it.each([
    ["the variable is missing", () => (env = {})],
    ["the file is missing", () => (env = { VC_OWN_OUTPUT: join(root, "none.txt") })],
    ["the file is empty", () => writeFile(ownFile, "")],
    ["the file is blank", () => writeFile(ownFile, " \r\n")],
  ])("opens nothing extra when %s", async (_name, setup) => {
    await setup();
    await denied("read", ownOutputFile());
  });
});

describe("AgyDriver hands the conversation's output folder to the hook", () => {
  let store: JobStore;
  let cwd: string;
  let engine: LocalEngine;

  beforeEach(async () => {
    const root = await realpath(await temporaryDir());
    cwd = join(root, "project");
    await mkdir(cwd);
    store = new JobStore(join(root, "company"));
    const dummy: WorkerDriver = {
      provider: "gemini",
      liveSteer: false,
      usageReader: () => () => null,
      check: async () => ({ ok: true, version: "1.5.0" }),
      checkMode: () => ({ ok: true, mode: "sandbox" }),
      checkWorkspace: async () => null,
      checkGrants: async () => null,
      runTurn: vi.fn(),
    };
    engine = new LocalEngine({ store, drivers: [dummy], spawnRunner: vi.fn() });
    // 시작할 때 본 내용과, 대화 ID를 알린 뒤 본 내용을 답변으로 돌려준다.
    fakeArgs.script = join(root, "fake-agy.mjs");
    await writeFile(
      fakeArgs.script,
      `import fs from "node:fs";
const file = process.env.VC_OWN_OUTPUT;
const read = () => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
const atStart = read();
process.stdout.write(JSON.stringify({ conversation_id: ${JSON.stringify(OWN_ID)} }) + "\\n");
let afterId = read();
for (let i = 0; i < 200 && afterId === null; i++) {
  await new Promise((r) => setTimeout(r, 25));
  afterId = read();
}
process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: ${JSON.stringify(OWN_ID)}, response: JSON.stringify({ atStart, afterId }) } }) + "\\n");
`,
    );
  });

  async function turn(conversationId: string | null) {
    const { jobId } = await engine.start({
      provider: "gemini",
      cwd,
      prompt: "첫 지시",
      network: { domains: [] },
    });
    const job = await store.readJob(jobId);
    assert.isNotNull(job);
    const agy = new AgyDriver(store.home);
    vi.spyOn(agy, "checkWorkspace").mockResolvedValue(null);
    vi.spyOn(agy, "checkGrants").mockResolvedValue(null);
    // exeFor는 private라 시험에서만 바꾼다.
    (agy as unknown as { exeFor: () => Promise<unknown> }).exeFor = async () => ({
      ok: true,
      path: process.execPath,
    });
    const result = await agy.runTurn({
      job,
      prompt: "첫 지시",
      conversationId,
      grants: job.grants,
      signal: new AbortController().signal,
      onProgress: vi.fn(),
      onConversation: vi.fn(),
      onRaw: vi.fn(),
      requestApproval: vi.fn(),
      onSteerable: vi.fn(),
    });
    expect(result.outcome).toBe("done");
    assert.isNotNull(result.text);
    const files = (await readdir(store.dir(jobId))).filter((name) =>
      name.startsWith("own-output-"),
    );
    expect(files).toHaveLength(1);
    const [name] = files;
    assert.isDefined(name);
    return {
      seen: JSON.parse(result.text) as { atStart: string | null; afterId: string | null },
      file: await readFile(join(store.dir(jobId), name), "utf8"),
    };
  }

  const expected = () => ownOutputDir(join(store.home, "worker-homes", "gemini"), OWN_ID);

  it("writes the folder as soon as a new conversation id appears", async () => {
    const { seen, file } = await turn(null);
    expect(seen.atStart).toBeNull();
    expect(seen.afterId).toBe(expected());
    expect(file).toBe(expected());
  });

  it("writes the folder before starting agy when resuming", async () => {
    const { seen } = await turn(OWN_ID);
    expect(seen.atStart).toBe(expected());
    expect(seen.afterId).toBe(expected());
  });
});
