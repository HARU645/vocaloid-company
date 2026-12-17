import * as z from "zod";
import type { TokenUsage } from "../../types.js";
import { parseEvent } from "../driver.js";
import { emptyUsage } from "../usage.js";

const count = z.int().nonnegative();
const usageEvent = z.object({
  type: z.literal("result"),
  model_usage_since_last_result: z.record(
    z.string(),
    z.object({
      inputTokens: count,
      cacheReadInputTokens: count.default(0),
      cacheCreationInputTokens: count.default(0),
      outputTokens: count,
    }),
  ),
});

export function readUsage(line: string): TokenUsage | null {
  const event = usageEvent.safeParse(parseEvent(line)).data;
  if (!event) return null;
  const models = Object.values(event.model_usage_since_last_result);
  if (!models.length) return null;
  const total = emptyUsage();
  for (const u of models) {
    total.input += u.inputTokens;
    total.cacheRead += u.cacheReadInputTokens;
    total.cacheWrite += u.cacheCreationInputTokens;
    total.output += u.outputTokens;
  }
  return total;
}
