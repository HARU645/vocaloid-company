import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { PaseoEngine } from "../src/engine/paseo/paseo-engine.js";
import { EngineError } from "../src/engine/types.js";

// 데몬 없이 확인할 수 있는 경로만 다룬다. 실제 데몬 연동은 수동 검증(README)으로 한다.
describe("PaseoEngine without a daemon", () => {
  it("reports engine_unavailable with the URL and a next step when nothing listens", async () => {
    const engine = new PaseoEngine({ url: "ws://127.0.0.1:1/ws", connectTimeoutMs: 2000 });
    const error = await engine
      .start({ provider: "codex", prompt: "hi", cwd: tmpdir(), network: { domains: [] } })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe("engine_unavailable");
    expect((error as EngineError).message).toContain("ws://127.0.0.1:1/ws");
    expect((error as EngineError).message).toContain("Paseo 앱");
    await engine.close();
  });

  it("rejects a relative or missing cwd before connecting", async () => {
    const engine = new PaseoEngine({ url: "ws://127.0.0.1:1/ws" });
    for (const cwd of ["relative\\dir", `${tmpdir()}\\does-not-exist-vc`]) {
      const error = await engine
        .start({ provider: "codex", prompt: "hi", cwd, network: { domains: [] } })
        .catch((e) => e);
      expect((error as EngineError).code).toBe("invalid_input");
    }
  });
});
