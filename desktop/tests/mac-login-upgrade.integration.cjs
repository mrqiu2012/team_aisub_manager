// Run on macOS against a disposable service with TEAM_TEST_URL and TEAM_TEST_DB.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { execFileSync, spawn } = require("node:child_process");
const { chromium } = require("playwright-core");
const { randomUUID } = require("node:crypto");
const root = path.resolve(__dirname, "../..");
const service = process.env.TEAM_TEST_URL;
const database = process.env.TEAM_TEST_DB;
assert.ok(database?.startsWith("team_test_") && service && process.env.TEAM_TEST_ADMIN_KEY);
const binary = path.join(root, "desktop/out/Team AI Inventory-darwin-arm64/智订阅.app/Contents/MacOS/TeamAIInventory");
const profile = fs.mkdtempSync(path.join(root, ".local/mac-login-"));
const sqlite = sql => execFileSync("sqlite3", [path.join(profile, "inventory.sqlite"), sql], { encoding: "utf8" }).trim();
const env = { ...process.env, TEAM_USER_DATA: profile, TEAM_SERVER_URL: service, HOME: profile, CODEX_HOME: path.join(profile,".codex"), CLAUDE_CONFIG_DIR: path.join(profile,".claude") };
let child;
async function start() {
  const portFile = path.join(profile, "DevToolsActivePort");
  fs.rmSync(portFile, {force:true});
  child = spawn(binary, ["--remote-debugging-port=0"], { env, stdio: "ignore" });
  for (let i=0; i<150 && !fs.existsSync(portFile); i++) await delay(100);
  const port = fs.readFileSync(portFile, "utf8").split("\n")[0];
  const browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
  for (let i=0; i<150; i++) {
    const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith("file:"));
    if (page) return page;
    await delay(100);
  }
  throw Error("员工端窗口未打开");
}
async function close() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
}
async function signIn(page, no) {
  await page.getByRole("combobox", {name: "员工", exact:true}).selectOption(no);
  await page.getByLabel("员工密码", {exact:true}).fill("123456");
  await page.getByRole("button", {name:"登录员工端",exact:true}).click();
  await page.getByRole("heading", {name:"我的设备",exact:true}).waitFor();
}
(async () => {
  const no = "ROT-" + randomUUID().slice(0,8);
  try {
    const result = await fetch(service + "/v1/admin/people", {method:"POST", headers:{authorization:"Bearer " + process.env.TEAM_TEST_ADMIN_KEY,"content-type":"application/json"}, body:JSON.stringify({no,name:"登录验收",joined:"2026-01-01"})});
    assert.ok(result.ok);
    await signIn(await start(), no);
    await close();
    const install = sqlite("select value from setting where key='install'");
    const device = execFileSync("psql", ["-XAt", "-d", database, "-c", "select device_id from device_profile p join agent_install a on a.profile_id=p.id where a.id='" + install + "'"], {encoding:"utf8"}).trim();
    // A previous release would have stored an opaque Keychain ciphertext here.
    sqlite("update setting set value='legacy-unreadable-test-value' where key in ('private','employee-session')");
    const request = execFileSync(binary, ["--prepare-mac-device-upgrade"], {env,encoding:"utf8",stdio:["ignore","pipe","ignore"],timeout:20000}).trim();
    assert.equal(JSON.parse(request).install, install);
    const approve = input => execFileSync("python3", [path.join(root, "scripts/approve-mac-device-key.py"), "--device", device, "--database", database], {input,stdio:["pipe","pipe","pipe"]});
    assert.throws(() => approve(JSON.stringify({...JSON.parse(request),previous:Buffer.alloc(32).toString("base64")})));
    approve(request);
    approve(request);
    assert.equal(sqlite("select length(value) from setting where key='employee-session'"), "0");
    await signIn(await start(), no);
    await close();
    assert.equal(sqlite("select count(*) from setting where key in ('private','employee-session') and value like 'mac-v1:%'"), "2");
    const page = await start();
    await page.getByRole("heading", {name:"我的设备",exact:true}).waitFor();
    assert.equal(await page.getByLabel("员工密码", {exact:true}).count(), 0);
    assert.equal(sqlite("select value from setting where key='install'"), install);
    assert.equal(sqlite("select count(*) from setting where key='previous-device-public'"), "0");
    console.log("PASS 旧凭据升级，原设备、普通员工密码登录、完全退出重开后沿用会话；公钥校验和重复批准通过");
  } finally {
    await close();
    fs.rmSync(profile, { recursive:true, force:true });
  }
})().catch(error => {console.error(error.message);process.exitCode=1});
