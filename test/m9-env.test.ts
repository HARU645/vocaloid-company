import { once } from "node:events";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchCli, workerEnv } from "../src/engine/local/cli-process.js";
import { realTarget } from "../src/paths.js";
import { temporaryDir } from "./m2-fixtures.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("workerEnv", () => {
  it.each([
    "CLAUDECODE",
    "claudecode",
    "AI_AGENT",
    "ELECTRON_RUN_AS_NODE",
    "Node_Options",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CONFIG_DIR",
    "Anthropic_Api_Key",
    "ANTHROPIC_BASE_URL",
    "codex_home",
    "OPENAI_API_KEY",
    "Gemini_Api_Key",
    "AGY_HOME",
    "PASEO_AGENT_ID",
    "vocaloid_home",
  ])("drops the inherited %s whatever its case", (name) => {
    expect(workerEnv({}, { [name]: "parent", PATH: "p" })).toEqual({ PATH: "p" });
  });

  it("keeps what a program needs, including look-alike names", () => {
    const base = {
      PATH: "p",
      Path: "q",
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\u",
      HOME: "/home/u",
      HTTPS_PROXY: "http://proxy",
      CODEXPERT: "1",
      MY_CODEX_HOME: "2",
    };
    expect(workerEnv({}, base)).toEqual(base);
  });

  it("lets extra win over the parent without changing the parent's object", () => {
    const base = { CODEX_HOME: "parent", PATH: "p", TEMP: "t" };
    const env = workerEnv({ CODEX_HOME: "worker", TEMP: "worker-temp" }, base);
    expect(env).toEqual({ CODEX_HOME: "worker", PATH: "p", TEMP: "worker-temp" });
    expect(base).toEqual({ CODEX_HOME: "parent", PATH: "p", TEMP: "t" });
  });

  it("filters this process's environment by default", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "parent-key");
    vi.stubEnv("VC_M9_KEEP", "kept");
    const env = workerEnv({});
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.VC_M9_KEEP).toBe("kept");
  });
});

describe("launchCli", () => {
  it("runs without a shell, in the folder, with only the given environment", async () => {
    const cwd = await realpath(await temporaryDir());
    vi.stubEnv("VC_M9_LEAK", "parent");
    const script = [
      "let input = '';",
      "process.stdin.on('data', (d) => (input += d));",
      "process.stdin.on('end', () => console.log(JSON.stringify({",
      "  cwd: process.cwd(), args: process.argv.slice(1), input,",
      "  leak: process.env.VC_M9_LEAK ?? null, own: process.env.VC_M9_OWN })));",
    ].join("\n");
    const tricky = 'a b & echo "x" %PATH% $HOME | more';
    const env = workerEnv({ VC_M9_OWN: "worker" }, { SystemRoot: process.env.SystemRoot });
    const child = launchCli({ exe: process.execPath, args: ["-e", script, tricky], cwd, env });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stdin.end("표준 입력");
    await once(child, "close");
    expect(JSON.parse(output)).toEqual({
      cwd,
      args: [tricky],
      input: "표준 입력",
      leak: null,
      own: "worker",
    });
  });
});

describe("realTarget", () => {
  async function folders() {
    const root = await realpath(await temporaryDir());
    const inside = join(root, "project");
    const outside = join(root, "outside");
    await mkdir(inside);
    await mkdir(outside);
    const link = join(inside, "link");
    await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
    return { inside, outside, link };
  }

  it("follows a link inside the folder that points outside", async () => {
    const f = await folders();
    await writeFile(join(f.outside, "a.txt"), "");
    expect(await realTarget(join(f.link, "a.txt"))).toBe(join(f.outside, "a.txt"));
  });

  it("follows the link even when the file and its folders do not exist yet", async () => {
    const f = await folders();
    expect(await realTarget(join(f.link, "new", "deep.txt"))).toBe(
      join(f.outside, "new", "deep.txt"),
    );
  });

  it("returns a plain missing path unchanged", async () => {
    const f = await folders();
    const path = join(f.inside, "src", "new.ts");
    expect(await realTarget(path)).toBe(path);
  });
});
