import { readdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";

const files = (cwd: string) =>
  readdirSync(cwd, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(cwd, join(entry.parentPath, entry.name)))
    .toSorted();

test("the checked-in Garmin client matches freshly generated files", ({ onTestFinished }) => {
  const generated = mkdtempSync(join(tmpdir(), "garmin-api-"));
  onTestFinished(() => rmSync(generated, { recursive: true, force: true }));

  execFileSync("openapi-ts", [], { env: { ...process.env, GARMIN_API_OUTPUT: generated } });

  const expected = files(generated);
  const checkedIn = "../src/garmin-api";

  expect(files(checkedIn)).toEqual(expected);
  expect(expected.filter((path) => path.startsWith("wellness/"))).toEqual(["wellness/zod.gen.ts"]);

  for (const path of expected) {
    expect(readFileSync(join(checkedIn, path), "utf8"), path).toBe(
      readFileSync(join(generated, path), "utf8"),
    );
  }
}, 30_000);
