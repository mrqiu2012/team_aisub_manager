const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { macStorageKey, sealMacCredential, openMacCredential } = require("../build/macCredentials");

test("Mac session and device credentials survive restart and detect tampering", { skip: process.platform !== "darwin" }, t => {
  const profile = fs.mkdtempSync(path.resolve(__dirname, "../../.local/credential-test-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const key = macStorageKey(profile, true);
  const file = path.join(profile, "credentials/storage.key");
  const first = sealMacCredential("session fixture", key);
  assert.notEqual(first, sealMacCredential("session fixture", key));
  assert.equal(openMacCredential(first, macStorageKey(profile, false)), "session fixture");
  const bytes = Buffer.from(first.slice(7), "base64");
  bytes[14] ^= 1;
  assert.throws(() => openMacCredential("mac-v1:" + bytes.toString("base64"), key));
  assert.throws(() => openMacCredential("legacy", key));
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(macStorageKey(profile, true), key);
  fs.chmodSync(file, 0o644);
  assert.throws(() => macStorageKey(profile, false));
  fs.unlinkSync(file);
  assert.throws(() => macStorageKey(profile, false));
  fs.symlinkSync(__filename, file);
  assert.throws(() => macStorageKey(profile, true));
});
