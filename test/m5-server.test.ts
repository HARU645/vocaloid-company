import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { createServer } from "../src/mcp/server.js";
import { FakeClock, FakeEngine } from "./fake-engine.js";

async function connect() {
  vi.stubEnv("VOCALOID_WAIT_MAX_SECONDS", undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const engine = new FakeEngine();
  const clock = new FakeClock();
  const server = createServer(engine, { clock, rolesDir: process.cwd() });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "m5-test", version: "1.0.0" });
  onTestFinished(() => client.close());
  await server.connect(serverSide);
  await client.connect(clientSide);
  return { client, engine, clock };
}

it("initialize explains use cases and both workflows within 512 characters", async () => {
  const { client } = await connect();
  const instructions = client.getInstructions();
  expect(instructions).toBeTruthy();
  const intro = Array.from(instructions ?? "")
    .slice(0, 512)
    .join("");
  expect(intro).toMatch(/PC[^.]*파일[^.]*코드[^.]*(쓰|사용|맡)/i);
  expect(intro).toMatch(/\broles\b[^.]*\bassign\b[^.]*\bwait\b/);
  expect(intro).toMatch(/리뷰[^.]*\bassign_same\b[^.]*\bgather\b/);
});

it("tools/list marks exactly the nine read tools as read-only", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  const read = [
    "changes",
    "gather",
    "records",
    "result",
    "roles",
    "status",
    "updates",
    "usage",
    "wait",
  ];
  const write = [
    "approve",
    "assign",
    "assign_many",
    "assign_same",
    "cancel",
    "commit",
    "evaluate",
    "steer",
  ];
  expect(tools.map((t) => t.name).sort()).toEqual([...read, ...write].sort());
  const marked = tools.filter((t) => t.annotations?.readOnlyHint === true);
  expect(marked.map((t) => t.name).sort()).toEqual(read);
});

it.each(["wait", "gather"])("%s caps running jobs below 120 seconds", async (name) => {
  const { client, engine, clock } = await connect();
  const { jobId } = await engine.start({
    provider: "codex",
    cwd: process.cwd(),
    prompt: "Review",
    network: { domains: [] },
  });
  for (const options of [{}, { timeout_seconds: 240 }]) {
    const start = clock.now();
    const response = await client.callTool({
      name,
      arguments: { job_ids: [jobId], ...options },
    });
    expect(response.isError).not.toBe(true);
    const data = response.structuredContent as Record<string, unknown>;
    const elapsed = clock.now() - start;
    expect(elapsed).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(120_000);
    expect(data.still_running).toEqual([jobId]);
    expect(data.timeout_seconds).toBe(elapsed / 1000);
  }
});
