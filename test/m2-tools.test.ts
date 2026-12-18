import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeClock, FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";

let engine: FakeEngine;
let dir: string;
let call: Awaited<ReturnType<typeof connectTools>>;
const task = { prompt: "Review change 37", cwd: process.cwd() };
const fullRole = "model: role-model\nthinking: high\nmode: plan\n";

async function role(name: string, extra = "", body = "") {
  await writeFile(
    join(dir, `${name}.md`),
    `---\nprovider: claude\nwhen_to_use: Review code\n${extra}---\n${body}`,
  );
}

beforeEach(async () => {
  dir = await temporaryDir();
  engine = new FakeEngine();
  call = await connectTools(engine, { rolesDir: dir });
});

describe("roles", () => {
  it.each(["empty", "missing"])("provides a message for a %s directory", async (kind) => {
    const rolesDir = kind === "empty" ? dir : join(dir, "missing");
    const invoke = kind === "empty" ? call : await connectTools(engine, { rolesDir });
    expect(await invoke("roles", {})).toMatchObject({
      isError: false,
      data: { dir: rolesDir, roles: [], invalid: [], message: expect.stringMatching(/\S/) },
    });
  });

  it("lists optional fields as null or configured and moves dangerous and broken roles to invalid", async () => {
    await role("minimal");
    await role("reviewer", fullRole);
    await role("unsafe", "mode: bypassPermissions\n");
    await role("typo", "modle: typo\n");
    const { isError, data } = await call("roles", {});
    expect(isError).toBe(false);
    const common = {
      provider: "claude",
      when_to_use: "Review code",
      record: expect.any(String),
    };
    expect(data?.dir).toBe(dir);
    expect(data?.roles).toHaveLength(2);
    expect(data?.roles).toEqual(
      expect.arrayContaining([
        { ...common, name: "minimal", model: null, thinking: null, mode: null },
        { ...common, name: "reviewer", model: "role-model", thinking: "high", mode: "plan" },
      ]),
    );
    expect(data?.invalid).toHaveLength(2);
    expect(data?.invalid).toEqual(
      expect.arrayContaining([
        { file: "unsafe.md", reason: expect.stringMatching(/\S/) },
        { file: "typo.md", reason: expect.stringContaining("modle") },
      ]),
    );
  });
});

describe("assign", () => {
  it.each([{}, { role: "reviewer", provider: "claude" }])(
    "rejects an invalid selector %j",
    async (selector) => {
      await role("reviewer");
      expect(await call("assign", { ...task, ...selector })).toMatchObject({
        isError: true,
        data: { error: "invalid_input" },
      });
      expect(engine.jobs.size).toBe(0);
    },
  );

  it.each([
    ["missing", "role_not_found"],
    ["broken", "role_invalid"],
  ])("reports %s roles", async (name, error) => {
    await role("broken", "modle: typo\n");
    expect(await call("assign", { ...task, role: name })).toMatchObject({
      isError: true,
      data: { error },
    });
    expect(engine.jobs.size).toBe(0);
  });

  it.each([{}, { model: "override-model" }, { thinking: "low" }, { mode: "default" }])(
    "starts with role defaults and overrides %j",
    async (overrides) => {
      await role("reviewer", fullRole, "  Check the diff.  ");
      const { isError, data } = await call("assign", { ...task, role: "reviewer", ...overrides });
      expect(isError).toBe(false);
      expect(data).toMatchObject({
        job_id: expect.any(String),
        state: "running",
        role: "reviewer",
      });
      expect(engine.jobs.get(String(data?.job_id))?.input).toMatchObject({
        ...task,
        provider: "claude",
        model: "role-model",
        thinking: "high",
        mode: "plan",
        systemPrompt: "Check the diff.",
        ...overrides,
      });
    },
  );

  it.each(["role", "override", "provider"])(
    "rejects a dangerous mode from %s before a job starts",
    async (source) => {
      const mode = "bypassPermissions";
      await role("reviewer", source === "role" ? `mode: ${mode}\n` : fullRole);
      const selector = source === "provider" ? { provider: "claude" } : { role: "reviewer" };
      const overrides = source === "role" ? {} : { mode };
      expect((await call("assign", { ...task, ...selector, ...overrides })).isError).toBe(true);
      expect(engine.jobs.size).toBe(0);
    },
  );
});

describe("assign_many", () => {
  const directTask = { ...task, provider: "codex" };
  it.each([0, 11])("rejects %i items without starting jobs", async (count) => {
    expect((await call("assign_many", { items: Array(count).fill(directTask) })).isError).toBe(
      true,
    );
    expect(engine.jobs.size).toBe(0);
  });
  it.each([1, 10])("starts all %i items and correlates each index with its job", async (count) => {
    const items = Array.from({ length: count }, (_, i) => ({ ...directTask, prompt: `task ${i}` }));
    const { isError, data } = await call("assign_many", { items });
    expect(isError).toBe(false);
    expect(data).toMatchObject({ started: count, failed: 0 });
    expect(data?.results).toHaveLength(count);
    expect(engine.jobs.size).toBe(count);
    for (const [index, item] of items.entries()) {
      const job = [...engine.jobs].find(([, job]) => job.input.prompt === item.prompt);
      expect(job).toBeDefined();
      expect(data?.results).toContainEqual({ index, job_id: job?.[0], network: { domains: [] } });
    }
  });
  it("returns successful jobs on both sides of a failed item", async () => {
    await role("reviewer");
    const { isError, data } = await call("assign_many", {
      items: [directTask, { ...task, role: "absent" }, { ...task, role: "reviewer" }],
    });
    expect(isError).toBe(false);
    expect(data).toMatchObject({ started: 2, failed: 1 });
    expect(data?.results).toHaveLength(3);
    const jobs = [...engine.jobs];
    expect(jobs).toHaveLength(2);
    const direct = jobs.find(([, job]) => job.input.provider === "codex");
    const reviewer = jobs.find(([, job]) => job.input.provider === "claude");
    expect(data?.results).toEqual(
      expect.arrayContaining([
        { index: 0, job_id: direct?.[0], network: { domains: [] } },
        { index: 1, error: "role_not_found", message: expect.stringMatching(/\S/) },
        { index: 2, job_id: reviewer?.[0], role: "reviewer", network: { domains: [] } },
      ]),
    );
  });
  it("reports an invalid selector per item and starts its valid sibling", async () => {
    await role("reviewer");
    const { isError, data } = await call("assign_many", {
      items: [{ ...directTask, role: "reviewer" }, task, directTask],
    });
    expect(isError).toBe(false);
    expect(data).toMatchObject({ started: 1, failed: 2 });
    expect(engine.jobs.size).toBe(1);
    const error = { error: "invalid_input", message: expect.stringMatching(/\S/) };
    expect(data?.results).toHaveLength(3);
    expect(data?.results).toEqual(
      expect.arrayContaining([
        { index: 0, ...error },
        { index: 1, ...error },
        { index: 2, job_id: [...engine.jobs.keys()][0], network: { domains: [] } },
      ]),
    );
  });

  it("starts three roles together and returns their answers in completion order", async () => {
    const clock = new FakeClock();
    const invoke = await connectTools(engine, { rolesDir: dir, clock, waitPollMs: 250 });
    const names = ["reader", "reviewer", "writer"];
    for (const name of names) await role(name, "", `Work as ${name}.`);
    const assigned = await invoke("assign_many", {
      items: names.map((role) => ({ ...task, role })),
    });
    expect(assigned).toMatchObject({ isError: false, data: { started: 3, failed: 0 } });
    expect(assigned.data?.results).toHaveLength(3);
    const results = assigned.data?.results as { index: number; job_id: string; role: string }[];
    const pending = new Set(results.map((item) => item.job_id));
    expect(pending.size).toBe(3);
    for (const [index, name] of names.entries()) {
      const item = results.find((item) => item.index === index);
      expect(item?.role).toBe(name);
      expect(engine.jobs.get(String(item?.job_id))).toMatchObject({
        state: "running",
        input: { systemPrompt: `Work as ${name}.` },
      });
    }
    for (const name of ["writer", "reader", "reviewer"]) {
      const id = results.find((item) => item.role === name)?.job_id;
      if (!id) throw new Error(`Missing job ID for ${name}`);
      const due = clock.now() + 250;
      clock.at(due, () => engine.finish(id, `${name} result`));
      const waited = await invoke("wait", { job_ids: [...pending], timeout_seconds: 1 });
      pending.delete(id);
      expect(waited).toMatchObject({
        isError: false,
        data: {
          finished: [{ job_id: id, state: "done", text: `${name} result`, error: null }],
          timed_out: false,
        },
      });
      expect(waited.data?.still_running).toHaveLength(pending.size);
      expect(waited.data?.still_running).toEqual(expect.arrayContaining([...pending]));
      expect(clock.now()).toBe(due);
    }
  });
});

describe("steer", () => {
  it.each(["applied", "queued"] as const)(
    "reports %s delivery from the engine",
    async (delivery) => {
      const { jobId } = await engine.start({
        ...task,
        provider: "codex",
        network: { domains: [] },
      });
      engine.steerDelivery = delivery;
      expect(await call("steer", { job_id: jobId, text: "Check the tests." })).toEqual({
        isError: false,
        data: { job_id: jobId, delivery },
      });
      expect(engine.jobs.get(jobId)?.steers).toEqual(["Check the tests."]);
    },
  );
  it("rejects an unknown job", async () => {
    expect((await call("steer", { job_id: "absent", text: "hello" })).isError).toBe(true);
  });
});
