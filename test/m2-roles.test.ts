import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRoles, parseRoleFile, ROLES_DIR_ENV, resolveRolesDir } from "../src/roles/roles.js";
import { temporaryDir } from "./m2-fixtures.js";

const fields = "provider: codex\nwhen_to_use: review";
const minimal = `---\n${fields}\n---\n`;

describe("role files", () => {
  it("resolves the home default and the VOCALOID_ROLES_DIR override", () => {
    expect(ROLES_DIR_ENV).toBe("VOCALOID_ROLES_DIR");
    expect(resolveRolesDir({})).toBe(join(homedir(), ".vocaloid-company", "roles"));
    const custom = join(homedir(), "custom-roles");
    expect(resolveRolesDir({ VOCALOID_ROLES_DIR: custom })).toBe(custom);
  });

  it("reads a BOM and CRLF, decodes YAML fields and trims the body", () => {
    const content = [
      "\uFEFF---",
      "provider: claude",
      'when_to_use: "review: code"',
      "model: m",
      "thinking: high",
      "mode: plan",
      "---",
      "  ",
      "  Read the diff.  ",
      "",
    ].join("\r\n");
    expect(parseRoleFile("code-review2.md", content)).toEqual({
      ok: true,
      role: {
        name: "code-review2",
        provider: "claude",
        whenToUse: "review: code",
        model: "m",
        thinking: "high",
        mode: "plan",
        systemPrompt: "Read the diff.",
      },
    });
  });

  it("accepts only the required fields with an empty body", () => {
    expect(parseRoleFile("a-23.md", minimal)).toMatchObject({
      ok: true,
      role: { name: "a-23", provider: "codex", whenToUse: "review", systemPrompt: "" },
    });
  });

  it.each(["Upper.md", "with_space.md", "has.dot.md", "한글.md", ".md"])(
    "rejects invalid role name %s",
    (file) => {
      expect(parseRoleFile(file, minimal)).toMatchObject({ ok: false });
    },
  );

  it.each(["No frontmatter", "---\nprovider: [\nwhen_to_use: review\n---"])(
    "rejects missing or malformed YAML frontmatter (%s)",
    (content) => {
      expect(parseRoleFile("reader.md", content)).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/\S/),
      });
    },
  );

  const missing = /필수|누락|없|빠|필요|required|missing|undefined|expected.*string/i;
  const unknown =
    /알 수 없|모르는|허용|지원|정의|인식|unknown|unrecognized|unexpected|unsupported|allowed/i;
  it.each([
    { field: "provider", yaml: "when_to_use: review", why: missing },
    { field: "when_to_use", yaml: "provider: codex", why: missing },
    { field: "modle", yaml: `${fields}\nmodle: typo`, why: unknown },
  ])("identifies the invalid field $field and explains why", ({ field, yaml, why }) => {
    const parsed = parseRoleFile("reviewer.md", `---\n${yaml}\n---\n`);
    expect(parsed).toMatchObject({ ok: false, reason: expect.stringContaining(field) });
    if (!parsed.ok) expect(parsed.reason).toMatch(why);
  });

  it("reports a missing directory as empty", async () => {
    const dir = join(await temporaryDir(), "missing");
    expect(await loadRoles(dir)).toMatchObject({ dir, dirExists: false, roles: [], invalid: [] });
  });

  it("loads good siblings, reports bad files and skips other extensions and directories", async () => {
    const dir = await temporaryDir();
    await writeFile(join(dir, "valid.md"), minimal);
    await writeFile(join(dir, "bad.md"), "---\nprovider: codex\n---\n");
    await writeFile(join(dir, "ignored.txt"), minimal);
    const nested = join(dir, "subdir.md");
    await mkdir(nested);
    await writeFile(join(nested, "nested.md"), minimal);
    expect(await loadRoles(dir)).toMatchObject({
      dir,
      dirExists: true,
      roles: [{ name: "valid" }],
      invalid: [{ file: "bad.md", reason: expect.stringContaining("when_to_use") }],
    });
  });
});
