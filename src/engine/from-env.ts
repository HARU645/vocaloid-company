// stdio와 HTTP 진입점이 함께 쓰는 엔진 조립.
import { createDrivers } from "./local/drivers.js";
import { JobStore, resolveCompanyHome } from "./local/job-store.js";
import { LocalEngine } from "./local/local-engine.js";
import type { Engine } from "./types.js";

export function engineFromEnv(env: NodeJS.ProcessEnv = process.env): Engine {
  const home = resolveCompanyHome(env);
  return new LocalEngine({ store: new JobStore(home), drivers: createDrivers(home) });
}
