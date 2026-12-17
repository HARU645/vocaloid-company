import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engineFromEnv } from "../src/engine/from-env.js";
import { createDrivers } from "../src/engine/local/drivers.js";
import { JobStore } from "../src/engine/local/job-store.js";
import { LocalEngine } from "../src/engine/local/local-engine.js";
import { temporaryDir } from "./m2-fixtures.js";
import { closeWorlds, world } from "./m9-fixtures.js";

afterEach(closeWorlds);

async function folders() {
  const root = await realpath(await temporaryDir());
  const cwd = join(root, "project");
  const home = join(root, "company");
  await mkdir(cwd);
  await mkdir(home);
  return { cwd, home };
}

async function assembled() {
  const { cwd, home } = await folders();
  const store = new JobStore(home);
  const spawnRunner = vi.fn();
  const engine = new LocalEngine({ store, drivers: createDrivers(home), spawnRunner });
  return { cwd, home, store, engine, spawnRunner };
}

describe("driver assembly", () => {
  it("has codex, claude and gemini, with live steer only where the CLI can", async () => {
    const { home } = await folders();
    expect(createDrivers(home).map(({ provider, liveSteer }) => [provider, liveSteer])).toEqual([
      ["codex", true],
      ["claude", true],
      ["gemini", false],
    ]);
  });

  it.each([
    ["codex", "auto-review"],
    ["codex", "full-access"],
    ["claude", "auto"],
    ["claude", "bypassPermissions"],
  ])("does not start %s in the unattended mode %s", async (provider, mode) => {
    const f = await assembled();
    expect(await f.engine.checkMode(provider, mode)).toMatchObject({ ok: false });
    await expect(
      f.engine.start({ provider, mode, cwd: f.cwd, prompt: "일", network: { domains: [] } }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await f.store.listJobIds()).toEqual([]);
    expect(f.spawnRunner).not.toHaveBeenCalled();
  });

  it("accepts the mode written in the shipped codex roles", async () => {
    const f = await assembled();
    expect(await f.engine.checkMode("codex", "auto")).toEqual({ ok: true, mode: "auto" });
    expect(await f.engine.checkMode("codex")).toEqual({ ok: true, mode: "auto" });
    expect(await f.engine.checkMode("claude")).toEqual({ ok: true, mode: "acceptEdits" });
  });

  it("refuses to open domains for codex before anything else is set up", async () => {
    const f = await assembled();
    await expect(
      f.engine.start({
        provider: "codex",
        cwd: f.cwd,
        prompt: "조사",
        network: { domains: ["example.org"] },
      }),
    ).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("claude") });
    expect(await f.store.listJobIds()).toEqual([]);
    expect(f.spawnRunner).not.toHaveBeenCalled();
  });
});

describe("start", () => {
  it("checks the domains after the workspace and before the CLI", async () => {
    const w = await world();
    const calls: string[] = [];
    const checkGrants = vi.fn(async () => {
      calls.push("grants");
      return "이 도메인은 열 수 없습니다.";
    });
    Object.assign(w.driver, {
      checkWorkspace: async () => {
        calls.push("workspace");
        return null;
      },
      checkGrants,
      check: async () => {
        calls.push("check");
        return { ok: true, version: "1.5.0" };
      },
    });
    await expect(
      w.engine.start({
        provider: "gemini",
        cwd: w.cwd,
        prompt: "일",
        network: { domains: ["example.org"] },
      }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("열 수 없습니다"),
    });
    expect(checkGrants).toHaveBeenCalledWith({ folders: [], domains: ["example.org"] });
    expect(calls).toEqual(["workspace", "grants"]);
    expect(await w.store.listJobIds()).toEqual([]);
  });
});

describe("engineFromEnv", () => {
  async function fromEnv() {
    const { home } = await folders();
    const engine = engineFromEnv({ VOCALOID_HOME: home });
    return { engine };
  }

  it("judges codex and claude with the own drivers", async () => {
    const { engine } = await fromEnv();
    expect(await engine.checkMode("codex")).toEqual({ ok: true, mode: "auto" });
    expect(await engine.checkMode("claude")).toEqual({ ok: true, mode: "acceptEdits" });
    expect(await engine.checkMode("claude", "bypassPermissions")).toMatchObject({ ok: false });
    await engine.close();
  });

  // Paseo 어댑터를 지운 뒤(명세 9절)부터 돈다. 그 전에는 옛 ID가 Paseo로 간다.
  it.skipIf(existsSync(join("src", "engine", "paseo")))(
    "answers an old Paseo ID itself",
    async () => {
      const { engine } = await fromEnv();
      await expect(engine.status("3f2a9c1e-old")).rejects.toMatchObject({
        code: "job_not_found",
        message: expect.stringContaining("Paseo로 맡긴 옛 작업"),
      });
      await engine.close();
    },
  );
});

describe("folders opened for writing around the server's own code", () => {
  const repo = process.cwd();
  const inside = [join(repo, "src", "engine"), join(repo, "src"), join(repo, "node_modules")];
  const around = [repo, dirname(repo)];

  async function check(provider: string, path: string, access: "read" | "write" = "write") {
    const { home } = await folders();
    const driver = createDrivers(home).find((d) => d.provider === provider);
    if (!driver) throw new Error(provider);
    return driver.checkGrants({ folders: [{ path: await realpath(path), access }], domains: [] });
  }

  it.each(["codex", "claude"])(
    "%s cannot write a folder that holds the code or sits inside it",
    async (provider) => {
      for (const path of [...inside, ...around]) {
        expect(await check(provider, path), path).toEqual(expect.stringMatching(/\S/));
      }
    },
  );

  it("gemini may write around the code, which it can protect, but not inside it", async () => {
    for (const path of around) expect(await check("gemini", path), path).toBeNull();
    for (const path of inside) expect(await check("gemini", path), path).not.toBeNull();
  });

  it.each(["codex", "claude", "gemini"])(
    "%s may still read the code and write an unrelated folder",
    async (provider) => {
      expect(await check(provider, repo, "read")).toBeNull();
      expect(await check(provider, await temporaryDir())).toBeNull();
    },
  );

  it.each(["codex", "claude"])("%s may still work in this repository itself", async (provider) => {
    const { home } = await folders();
    const driver = createDrivers(home).find((d) => d.provider === provider);
    expect(await driver?.checkWorkspace(await realpath(repo))).toBeNull();
  });
});
