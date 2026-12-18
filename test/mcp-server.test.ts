import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "../src/mcp/server.js";
import { FakeEngine } from "./fake-engine.js";

let engine: FakeEngine;
let client: Client;

beforeEach(async () => {
  engine = new FakeEngine();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(engine).connect(serverSide);
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
});

afterEach(async () => {
  await client.close();
});

async function call(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  return { isError: res.isError === true, data: res.structuredContent as Record<string, unknown> };
}

describe("MCP tools", () => {
  it("lists the tools with read-only hints on status and result", async () => {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect([...byName.keys()].sort()).toEqual([
      "approve",
      "assign",
      "assign_many",
      "assign_same",
      "cancel",
      "changes",
      "commit",
      "evaluate",
      "gather",
      "records",
      "result",
      "roles",
      "status",
      "steer",
      "updates",
      "usage",
      "wait",
    ]);
    expect(byName.get("status")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("result")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("gather")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("assign")?.annotations?.readOnlyHint).not.toBe(true);
  });

  it("assigns, reports running, then returns the answer once done", async () => {
    const assigned = await call("assign", { provider: "codex", prompt: "hi", cwd: "D:\\work" });
    expect(assigned).toEqual({
      isError: false,
      data: { job_id: "job-1", state: "running", network: { domains: [] } },
    });
    expect(engine.jobs.get("job-1")?.input).toEqual({
      provider: "codex",
      prompt: "hi",
      cwd: "D:\\work",
      network: { domains: [] },
    });

    const pending = await call("result", { job_id: "job-1" });
    expect(pending.data).toMatchObject({ state: "running", text: null });

    engine.finish("job-1", "PONG");
    const status = await call("status", { job_id: "job-1" });
    expect(status.data).toMatchObject({ state: "done", provider: "codex" });
    const done = await call("result", { job_id: "job-1" });
    expect(done.data).toMatchObject({ state: "done", text: "PONG" });
  });

  it("passes optional fields through and cancels", async () => {
    await call("assign", {
      provider: "claude",
      prompt: "x",
      cwd: "D:\\w",
      model: "m",
      thinking: "low",
      mode: "acceptEdits",
      title: "t",
    });
    expect(engine.jobs.get("job-1")?.input).toMatchObject({
      model: "m",
      thinking: "low",
      mode: "acceptEdits",
      title: "t",
    });
    const cancelled = await call("cancel", { job_id: "job-1" });
    expect(cancelled.data).toEqual({
      job_id: "job-1",
      state: "cancelled",
      dropped_instructions: 0,
    });
    expect((await call("status", { job_id: "job-1" })).data.state).toBe("cancelled");
  });

  it("returns a tool error with code and message for an unknown job", async () => {
    const res = await call("status", { job_id: "nope" });
    expect(res.isError).toBe(true);
    expect(res.data.error).toBe("job_not_found");
  });

  it("returns engine_unavailable when the engine is down", async () => {
    engine.available = false;
    const res = await call("assign", { provider: "codex", prompt: "hi", cwd: "D:\\w" });
    expect(res.isError).toBe(true);
    expect(res.data.error).toBe("engine_unavailable");
  });

  it("rejects missing required input without reaching the engine", async () => {
    const res = await client.callTool({ name: "assign", arguments: { provider: "codex" } });
    expect(res.isError).toBe(true);
    expect(engine.jobs.size).toBe(0);
  });
});
