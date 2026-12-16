import { DEFAULT_PASEO_URL, PaseoEngine } from "./paseo-engine.js";

export function paseoEngineFromEnv(env: NodeJS.ProcessEnv = process.env): PaseoEngine {
  return new PaseoEngine({
    url: env.PASEO_URL ?? DEFAULT_PASEO_URL,
    ...(env.PASEO_PASSWORD ? { password: env.PASEO_PASSWORD } : {}),
  });
}
