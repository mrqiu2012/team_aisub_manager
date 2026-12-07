const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { performDeviceLogout } = require("../build/remoteLogout");

test("authorized Codex logout verifies independent CLI and desktop account states", { skip: process.platform !== "darwin" }, async (t) => {
  const fixture = fs.mkdtempSync(path.join(__dirname, "../../.local/logout-adapters-"));
  const oldPath = process.env.PATH;
  const identity = "both-entry-fixture@example.test";
  const desktop = path.join(fixture, "Applications", "Codex.app", "Contents", "Resources", "codex");
  const cli = path.join(fixture, "codex");
  const tools = [cli, desktop];
  t.mock.method(require("node:os"), "homedir", () => fixture);
  const target = { tool: "codex", login: identity, requestId: "fixture" };
  try {
    process.env.PATH = fixture + path.delimiter + oldPath;
    fs.mkdirSync(path.dirname(desktop), { recursive: true });
    for (const file of tools) fs.writeFileSync(file, `#!${process.execPath}
const fs = require("node:fs"), readline = require("node:readline"), loginFile = process.argv[1] + ".login";
if (process.argv[2] === "logout") fs.writeFileSync(loginFile, "");
if (process.argv[2] === "app-server") readline.createInterface({ input: process.stdin }).on("line", line => {
  const msg = JSON.parse(line), login = fs.readFileSync(loginFile, "utf8");
  if (msg.id) console.log(JSON.stringify({id:msg.id,result:msg.id===1 ? {} : { account: login ? { email: login } : null }}));
});
`, { mode: 0o700 });
    const seed = (desktopLogin) => {
      fs.writeFileSync(cli + ".login", identity);
      fs.writeFileSync(desktop + ".login", desktopLogin);
    };
    const current = () => tools.map(file => fs.readFileSync(file + ".login", "utf8"));
    seed("switched@example.test");
    assert.equal(await performDeviceLogout(target, async () => true), "account_changed");
    assert.deepEqual(current(), [identity, "switched@example.test"]);
    seed(identity);
    assert.equal(await performDeviceLogout(target, async () => false), undefined);
    assert.deepEqual(current(), [identity, identity]);
    assert.equal(await performDeviceLogout(target, async () => true), "verified");
    assert.deepEqual(current(), ["", ""]);
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
