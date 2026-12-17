import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTPayload,
  SignJWT,
  UnsecuredJWT,
} from "jose";
import { expect, it, vi } from "vitest";
import { createAccessVerifier } from "../src/http/access.js";
import { parseHttpConfig } from "../src/http/config.js";
import { createHttpHandler } from "../src/http/handler.js";
import { FakeEngine } from "./fake-engine.js";

const host = "mcp.example.test";
const config = {
  public_hostname: host,
  access_team_domain: "demo.cloudflareaccess.com",
  access_audience: "a".repeat(64),
  allowed_email: "Alice@Example.test",
};
const pair = await generateKeyPair("RS256", { extractable: true });
const jwk = await exportJWK(pair.publicKey);
const verify = createAccessVerifier(config, createLocalJWKSet({ keys: [jwk] }));
const now = Math.floor(Date.now() / 1000);
const claims = {
  iss: "https://demo.cloudflareaccess.com",
  aud: config.access_audience,
  email: "ALICE@example.test",
  exp: now + 600,
  iat: now - 60,
  sub: "private-test-subject",
};
function sign(
  payload: JWTPayload = claims,
  alg = "RS256",
  key: typeof pair.privateKey | Uint8Array = pair.privateKey,
) {
  return new SignJWT(payload).setProtectedHeader({ alg }).sign(key);
}
const valid = await sign();
const call = { name: "status", arguments: { job_id: "job-1" } };
const legacy = "2025-06-18";
const modern = "2026-07-28";
const clientInfo = { name: "m5-test", version: "1.0.0" };

function fixture() {
  const engine = new FakeEngine();
  const spies = (
    ["start", "status", "result", "checkMode", "cancel", "steer", "grant", "answer"] as const
  ).map((name) => vi.spyOn(engine, name));
  const logs: string[] = [];
  const handle = createHttpHandler({
    engine,
    verify,
    publicHostname: host,
    log: (line) => logs.push(line),
    serverOptions: { rolesDir: process.cwd() },
  });
  function send(
    token: string | null,
    {
      method = "POST",
      path = "/mcp",
      hostname = host,
      origin = "",
      version = legacy,
      rpc = "tools/call",
      params = call as Record<string, unknown>,
    } = {},
  ) {
    const headers = new Headers({
      host: hostname,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": version,
    });
    if (token !== null) headers.set("cf-access-jwt-assertion", token);
    if (origin) headers.set("origin", origin);
    if (version === modern) {
      headers.set("mcp-method", rpc);
      if (rpc === "tools/call") headers.set("mcp-name", "status");
      params = {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": modern,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": clientInfo,
        },
      };
    }
    return handle(
      new Request(`https://${host}${path}`, {
        headers,
        method,
        ...(method === "POST"
          ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: rpc, params }) }
          : {}),
      }),
    );
  }
  return {
    engine,
    send,
    logs,
    untouched() {
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    },
  };
}

async function denied(
  token: string | null,
  options?: Parameters<ReturnType<typeof fixture>["send"]>[1],
) {
  const f = fixture();
  const response = await f.send(token, options);
  expect(response.status).toBe(401);
  f.untouched();
  const output = JSON.stringify([
    await response.text(),
    Object.fromEntries(response.headers),
    f.logs,
  ]).toLowerCase();
  for (const secret of [
    claims.sub,
    claims.email,
    claims.aud,
    "other@example.test",
    ...(token?.split(".") ?? []),
  ]) {
    if (secret) expect(output).not.toContain(secret.toLowerCase());
  }
}

it.each(["GET", "POST", "HEAD", "OPTIONS", "PUT", "PATCH", "DELETE"])(
  "%s authenticates before routing and header checks",
  async (method) => {
    for (const path of ["/mcp", "/", "/other"]) {
      await denied(null, { method, path });
      await denied("broken-token", {
        method,
        path,
        hostname: "other.test",
        origin: "https://other.test",
      });
    }
  },
);

it.each([
  ["wrong issuer", { iss: "https://other.cloudflareaccess.com" }],
  ["wrong audience", { aud: "b".repeat(64) }],
  ["expired", { exp: now - 10 }],
  ["wrong email", { email: "other@example.test" }],
  ["non-string email", { email: [claims.email] }],
] as const)("rejects %s", async (_, change) => denied(await sign({ ...claims, ...change })));
it.each(["exp", "iat", "email", "iss", "aud"])("requires %s", async (field) => {
  const payload: JWTPayload = { ...claims };
  delete payload[field];
  await denied(await sign(payload));
});
it("rejects a different signing key", async () => {
  await denied(await sign(claims, "RS256", (await generateKeyPair("RS256")).privateKey));
});
it("rejects unsigned and symmetric tokens", async () => {
  await denied(new UnsecuredJWT(claims).encode());
  await denied(await sign(claims, "HS256", new Uint8Array(32)));
  await denied(
    await sign(
      claims,
      "HS256",
      new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)),
    ),
  );
});
it("allows only RS256 even with a trusted RSA key", async () => {
  const key = await crypto.subtle.importKey(
    "jwk",
    await exportJWK(pair.privateKey),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" },
    false,
    ["sign"],
  );
  await denied(await sign(claims, "RS384", key));
});
it("checks host, origin and path after authentication", async () => {
  const f = fixture();
  expect((await f.send(valid, { hostname: "other.test" })).status).toBe(403);
  expect((await f.send(valid, { origin: "https://other.test" })).status).toBe(403);
  expect((await f.send(valid, { path: "/other" })).status).toBe(404);
  f.untouched();
});

it.each([legacy, modern])(
  "%s negotiates, lists and calls with a mixed-case email",
  async (version) => {
    const { engine, send } = fixture();
    await engine.start({
      provider: "codex",
      cwd: process.cwd(),
      prompt: "test",
      network: { domains: [] },
    });
    async function request(rpc: string, params: Record<string, unknown>, origin: string) {
      const res = await send(valid, { version, rpc, params, origin });
      const body = await res.text();
      expect(res.status, body).toBe(200);
      const message = JSON.parse(
        body
          .split(/\r?\n/)
          .find((line) => line.startsWith("data:"))
          ?.slice(5) ?? body,
      );
      expect(message).toMatchObject({ id: 1, jsonrpc: "2.0", result: expect.any(Object) });
      return message.result;
    }
    if (version === legacy) {
      expect(
        await request("initialize", { protocolVersion: legacy, clientInfo, capabilities: {} }, ""),
      ).toMatchObject({ protocolVersion: legacy });
    } else {
      expect((await request("server/discover", {}, "")).supportedVersions).toContain(modern);
    }
    const list = await request("tools/list", {}, `https://${host}`);
    expect(list.tools).toContainEqual(expect.objectContaining({ name: "status" }));
    for (const origin of ["https://chatgpt.com", "https://claude.ai"]) {
      const result = await request("tools/call", call, origin);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ job_id: "job-1", state: "running" });
    }
    expect(engine.statusCalls).toBe(2);
  },
);

function parse(value: unknown) {
  return parseHttpConfig(JSON.stringify(value), "http.json");
}
it("accepts BOM, default port and both port limits", () => {
  expect(parseHttpConfig(`\uFEFF${JSON.stringify(config)}`, "http.json")).toEqual({
    ...config,
    port: 8734,
  });
  for (const port of [1, 65535]) expect(parse({ ...config, port }).port).toBe(port);
  expect(() => parseHttpConfig("{", "http.json")).toThrow(/http.json/);
});
it.each(Object.keys(config))("requires nonempty %s", (field) => {
  for (const value of [undefined, "", null, 42])
    expect(() => parse({ ...config, [field]: value })).toThrow(/http.json/);
});
it.each([
  { port: 0 },
  { port: 65536 },
  { port: 1.5 },
  { port: "8734" },
  { port: null },
  { unknown: true },
  { public_hostname: "https://example.test" },
  { public_hostname: "example.test/path" },
  { access_team_domain: "team.example.test" },
  { access_audience: "a".repeat(63) },
  { access_audience: "g".repeat(64) },
  { allowed_email: "alice" },
])("rejects invalid settings %j", (change) => {
  expect(() => parse({ ...config, ...change })).toThrow(/http.json/);
});
