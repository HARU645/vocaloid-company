import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeWhole } from "../src/engine/local/job-store.js";
import { temporaryDir } from "./m2-fixtures.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, writeFile: vi.fn(original.writeFile) };
});

afterEach(() => {
  vi.mocked(writeFile).mockReset();
});

const busy = (code: string) => Object.assign(new Error(code), { code });

describe("writeWhole", () => {
  it.each(["EPERM", "EACCES", "EBUSY"])(
    "tries again when writing the temporary file fails with %s",
    async (code) => {
      const dir = await temporaryDir();
      const path = join(dir, "state.json");
      vi.mocked(writeFile).mockRejectedValueOnce(busy(code)).mockRejectedValueOnce(busy(code));
      await writeWhole(path, "새 내용");
      expect(await readFile(path, "utf8")).toBe("새 내용");
      expect(await readdir(dir)).toEqual(["state.json"]);
    },
  );

  it("still reports an error that retrying cannot fix", async () => {
    const dir = await temporaryDir();
    vi.mocked(writeFile).mockRejectedValueOnce(busy("ENOSPC"));
    await expect(writeWhole(join(dir, "state.json"), "x")).rejects.toMatchObject({
      code: "ENOSPC",
    });
  });
});
