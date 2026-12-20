// Version floors for runtime dependencies with known High advisories. Guards against lockfile churn
// reintroducing a vulnerable copy. Reads only installed package manifests and the lockfile.
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCKFILE = path.resolve(API_DIR, "../../pnpm-lock.yaml");

function compare(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// Directory of `name` as resolved from `fromDir`, following the same resolution the runtime uses.
function packageDir(fromDir: string, name: string): string {
  const require = createRequire(path.join(fromDir, "package.json"));
  let dir = path.dirname(realpathSync(require.resolve(name)));
  for (;;) {
    const manifest = path.join(dir, "package.json");
    if (existsSync(manifest) && (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name === name) return dir;
    const parent = path.dirname(dir);
    assert.notEqual(parent, dir, `no package.json for ${name}`);
    dir = parent;
  }
}

function versionAt(dir: string): string {
  return (JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { version: string }).version;
}

describe("dependency security floors (api)", () => {
  it("resolves fastify 5.12.10 or later (GHSA-xf8g, GHSA-5jx6, GHSA-7qrp)", () => {
    const version = versionAt(packageDir(API_DIR, "fastify"));
    assert.ok(compare(version, "5.12.10") >= 0, `fastify ${version} is below 5.12.10`);
  });

  it("resolves ws 8.23.4 or later along the Solana signature-subscription path (GHSA-w7p6, GHSA-rx28, GHSA-8862, GHSA-25qv)", () => {
    const kit = packageDir(API_DIR, "@solana/kit");
    const subscriptions = packageDir(kit, "@solana/rpc-subscriptions");
    const channel = packageDir(subscriptions, "@solana/rpc-subscriptions-channel-websocket");
    const version = versionAt(packageDir(channel, "ws"));
    assert.ok(compare(version, "8.23.4") >= 0, `ws ${version} is below 8.23.4`);
  });

  it("locks exactly one ws version in the workspace, at 8.23.4 or later", () => {
    const lockfile = readFileSync(LOCKFILE, "utf8");
    const versions = new Set([...lockfile.matchAll(/^ {2}ws@(\d+\.\d+\.\d+):/gm)].map((m) => m[1]!));
    assert.equal(versions.size, 1, `ws versions in the lockfile: ${[...versions].join(", ")}`);
    const [only] = [...versions];
    assert.ok(compare(only!, "8.23.4") >= 0, `ws ${only} is below 8.23.4`);
  });
});
