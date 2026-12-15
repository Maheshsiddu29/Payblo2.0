import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { bindingPathFor, createDevnetFeePayer, createFeePayer, designateSigner, loadFeePayer } from "../src/v2/fee-payer-key.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function fresh(): Promise<{ root: string; dir: string; created: Awaited<ReturnType<typeof createDevnetFeePayer>> }> {
  const root = await mkdtemp(join(tmpdir(), "payblo-key-test-"));
  roots.push(root);
  const dir = join(root, "secrets", "solana-devnet");
  return { root, dir, created: await createDevnetFeePayer(dir, ["https://rpc.invalid"], new Date("2026-12-12T00:00:00Z")) };
}

test("creates an owner-only devnet key that loads on devnet and nowhere else", async () => {
  const { dir, created } = await fresh();
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  for (const path of [created.keyPath, created.bindingPath, created.envPath]) assert.equal((await stat(path)).mode & 0o777, 0o600);
  const loaded = await loadFeePayer(created.keyPath, "solana-devnet");
  assert.equal(loaded.address, created.address);
  await assert.rejects(loadFeePayer(created.keyPath, "solana-mainnet"), /bound to solana-devnet and cannot be used on solana-mainnet/);
  const env = await readFile(created.envPath, "utf8");
  assert.match(env, /^V2_CLUSTER=solana-devnet$/mu);
  assert.match(env, new RegExp(`^V2_FEE_PAYER_ADDRESS=${created.address}$`, "mu"));
  const key = JSON.parse(await readFile(created.keyPath, "utf8")) as number[];
  assert.equal(key.length, 64);
  assert.equal(env.includes(JSON.stringify(key)), false, "the configuration file holds no key bytes");
});

test("never overwrites an existing key", async () => {
  const { dir, created } = await fresh();
  const before = await readFile(created.keyPath, "utf8");
  await assert.rejects(createDevnetFeePayer(dir, ["https://rpc.invalid"]), /EEXIST/);
  assert.equal(await readFile(created.keyPath, "utf8"), before);
});

test("refuses a key readable by others or in a shared directory", async () => {
  const { dir, created } = await fresh();
  await chmod(created.keyPath, 0o644);
  await assert.rejects(loadFeePayer(created.keyPath, "solana-devnet"), /owner only \(chmod 600\)/);
  await chmod(created.keyPath, 0o600);
  await chmod(dir, 0o755);
  await assert.rejects(loadFeePayer(created.keyPath, "solana-devnet"), /owner only \(chmod 700\)/);
});

test("refuses a link, a missing binding and a binding for another key", async () => {
  const { dir, created } = await fresh();
  const link = join(dir, "link.json");
  await symlink(created.keyPath, link);
  await assert.rejects(loadFeePayer(link, "solana-devnet"), /regular file/);

  const binding = await readFile(created.bindingPath, "utf8");
  await writeFile(created.bindingPath, binding.replace(created.address, "11111111111111111111111111111111"));
  await assert.rejects(loadFeePayer(created.keyPath, "solana-devnet"), /does not match its binding address/);

  await writeFile(created.bindingPath, binding.replace("solana-devnet", "solana-mainnet"));
  await assert.rejects(loadFeePayer(created.keyPath, "solana-devnet"), /bound to solana-mainnet/);

  await unlink(bindingPathFor(created.keyPath));
  await assert.rejects(loadFeePayer(created.keyPath, "solana-devnet"), /no valid cluster binding/);
});

test("error messages never contain key bytes", async () => {
  const { created } = await fresh();
  const key = await readFile(created.keyPath, "utf8");
  const bytes = (JSON.parse(key) as number[]).slice(0, 8).join(",");
  try {
    await loadFeePayer(created.keyPath, "solana-mainnet");
    assert.fail("expected refusal");
  } catch (error) {
    assert.equal(String(error).includes(bytes), false);
  }
});

test("only the designated kind of runtime may sign, and designation is an explicit step", async () => {
  const { created } = await fresh();
  const local = await loadFeePayer(created.keyPath, "solana-devnet", "local");
  assert.ok(local.signingSince instanceof Date, "a new key is designated local from its creation");
  await assert.rejects(loadFeePayer(created.keyPath, "solana-devnet", "hosted"), /designated for local signing; a hosted runtime must not sign/);

  const keyBefore = await readFile(created.keyPath, "utf8");
  const at = new Date("2026-12-13T08:00:00.000Z");
  const binding = await designateSigner(created.keyPath, "hosted", at);
  assert.equal(binding.signingEnvironment, "hosted");
  assert.equal(await readFile(created.keyPath, "utf8"), keyBefore, "the key file is untouched");
  assert.equal((await stat(created.bindingPath)).mode & 0o777, 0o600);
  const hosted = await loadFeePayer(created.keyPath, "solana-devnet", "hosted");
  assert.equal(hosted.signingSince?.toISOString(), at.toISOString());
  await assert.rejects(loadFeePayer(created.keyPath, "solana-devnet", "local"), /designated for hosted signing; a local runtime must not sign/);
});

test("a binding written before designation existed counts as local", async () => {
  const { created } = await fresh();
  const raw = JSON.parse(await readFile(created.bindingPath, "utf8")) as Record<string, unknown>;
  delete raw.signingEnvironment;
  delete raw.signingSince;
  await writeFile(created.bindingPath, JSON.stringify(raw));
  assert.equal((await loadFeePayer(created.keyPath, "solana-devnet")).signingSince, null);
  await assert.rejects(loadFeePayer(created.keyPath, "solana-devnet", "hosted"), /designated for local/);
});

test("creates a dedicated mainnet sponsor key that loads only on mainnet, with mainnet left disabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "payblo-mainnet-key-"));
  const dir = join(root, "solana-mainnet-sponsor");
  await assert.rejects(createFeePayer(dir, "solana-mainnet", ["https://a.example"]), /two distinct RPC endpoints/);
  await assert.rejects(createFeePayer(dir, "solana-mainnet", ["https://a.example/", "https://A.example"]), /two distinct RPC endpoints/);
  const created = await createFeePayer(dir, "solana-mainnet", ["https://a.example", "https://b.example"]);
  assert.equal((await loadFeePayer(created.keyPath, "solana-mainnet")).address, created.address);
  await assert.rejects(loadFeePayer(created.keyPath, "solana-devnet"), /solana-mainnet/);
  const env = await readFile(created.envPath, "utf8");
  assert.match(env, /^V2_CLUSTER=solana-mainnet$/m);
  assert.match(env, /^V2_MAINNET_ENABLED=false$/m);
  assert.ok(created.envPath.endsWith("v2-mainnet.env"));
  assert.equal((await stat(created.keyPath)).mode & 0o777, 0o600);
  await rm(root, { recursive: true, force: true });
});
