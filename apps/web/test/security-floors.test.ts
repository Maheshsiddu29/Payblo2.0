// Version floor for next: 16.5.2 fixes GHSA-4f2j-f7g9-g3gf and the other 2026-12-15 advisories.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

test("resolves next 16.5.2 or later", () => {
  const require = createRequire(import.meta.url);
  const { version } = JSON.parse(readFileSync(require.resolve("next/package.json"), "utf8")) as { version: string };
  const [major, minor, patch] = version.split(".").map(Number);
  const ok = major! > 16 || (major === 16 && (minor! > 5 || (minor === 5 && patch! >= 2)));
  assert.ok(ok, `next ${version} is below 16.5.2`);
});
