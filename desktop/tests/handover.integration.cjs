const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { _electron: electron } = require("playwright-core");

const root = path.resolve(__dirname, "../..");
const base = process.env.TEAM_TEST_URL;
const adminKey = process.env.TEAM_TEST_ADMIN_KEY;
assert.ok(base && adminKey, "Use the isolated test service");
const workspace = fs.mkdtempSync(path.join(root, ".local/handover-test-"));
const sharedLogin = "handover-shared@example.test";
const personalLogin = "handover-personal@example.test";
const dedicatedLogin = "handover-dedicated@example.test";
const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());

async function api(route, body, key = adminKey, expected = 200) {
  const response = await fetch(base + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, expected, route + ": " + (data.error || ""));
  return data;
}

const admin = (route, body, expected) => api("/v1/admin/" + route, body, adminKey, expected);
function cli(name, script) {
  fs.writeFileSync(path.join(workspace, name), `#!${process.execPath}\n${script}`, { mode: 0o700 });
}
const claudeState = path.join(workspace, "claude-login");
const codexState = path.join(workspace, "codex-login");
fs.writeFileSync(claudeState, personalLogin);
fs.writeFileSync(codexState, sharedLogin);
cli("codex", `
const fs = require("node:fs");
const file = ${JSON.stringify(codexState)};
if (process.argv[2] === "--version") console.log("codex 1.0.0");
if (process.argv[2] === "logout") fs.writeFileSync(file, "");
if (process.argv[2] === "app-server") require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  const email = fs.readFileSync(file, "utf8");
  if (message.id) console.log(JSON.stringify({ id: message.id, result: message.id === 1 ? {} : { account: email ? { email, planType: "pro" } : null } }));
});`);
cli("claude", `
const fs = require("node:fs"), file = ${JSON.stringify(claudeState)};
if (process.argv[2] === "auth" && process.argv[3] === "logout") fs.writeFileSync(file, "");
const email = fs.readFileSync(file, "utf8");
if (process.argv[2] === "--version") console.log("claude 1.0.0");
else console.log(JSON.stringify({ loggedIn: Boolean(email), email, subscriptionType: "pro" }));`);

function launch(role) {
  return electron.launch({
    executablePath: process.env.TEAM_TEST_APP || undefined,
    args: [...(process.env.TEAM_TEST_APP ? [] : [path.join(root, "desktop")]), "--use-mock-keychain", ...(role === "admin" ? ["--admin-workspace"] : [])],
    env: {
      ...process.env,
      HOME: path.join(workspace, role),
      PATH: workspace + path.delimiter + process.env.PATH,
      TEAM_USER_DATA: path.join(workspace, role), TEAM_SERVER_URL: base,
      TEAM_LOCAL_ADMIN_URL: base,
    },
  });
}

(async () => {
  let manager, employee;
  try {
    const people = [];
    for (const [no, name] of [["HANDOVER-A", "叶思远"], ["HANDOVER-B", "温晓雯"], ["HANDOVER-C", "孙嘉然"]]) {
      people.push({ no, name, ...await admin("people", { no, name, joined: today }) });
    }
    const [former, receiver, teammate] = people;
    const { tools } = await admin("accounts");
    const tool = name => tools.find(item => item.name === name).id;
    const shared = await admin("accounts", { login: sharedLogin, tool: tool("ChatGPT"), mode: "individual", ownership: "company", manager: former.id,
      purchase: { plan: "ChatGPT Plus", price: "50", currency: "CNY", funding: "company", seats: 1, cycle: 1, purchasedOn: today } });
    const personal = await admin("accounts", { login: personalLogin, tool: tool("Claude"), mode: "individual", ownership: "personal", owner: former.id });
    const dedicated = await admin("accounts", { login: dedicatedLogin, tool: tool("Gemini"), mode: "individual", ownership: "company", manager: former.id });
    const previous = (await admin("accounts")).records.find(account => account.id === shared.id);
    await admin(`subscriptions/${previous.subscription}/post`, { paidOn: today });
    const ledger = (await admin("wallet")).entries.find(entry => entry.subscriptionId === previous.subscription);

    manager = await launch("admin");
    const ui = await manager.firstWindow();
    await ui.getByLabel("管理员密码").fill(process.env.TEAM_ADMIN_PASSWORD || "123456");
    await ui.getByRole("button", { name: "登录管理台" }).click();
    const nav = ui.getByRole("navigation");
    const accountRow = login => ui.getByRole("table", { name: "账号列表" }).getByRole("row").filter({ hasText: login });
    async function openAccount(login) {
      await nav.getByRole("button", { name: "账号管理", exact: true }).click();
      await ui.getByLabel("搜索账号").fill(login);
      await accountRow(login).getByRole("button", { name: "详情", exact: true }).click();
      await ui.getByRole("heading", { name: login, exact: true }).waitFor();
      await ui.getByRole("tab", { name: "使用人", exact: true }).click();
    }
    const roster = ui.getByRole("region", { name: "账号使用人" });
    const rosterTable = roster.getByRole("table", { name: "使用人名单" });
    const addMember = async person => {
      await roster.getByRole("button", { name: "添加使用人", exact: true }).click();
      await roster.getByLabel("选择员工", { exact: true }).selectOption(String(person.id));
      await rosterTable.getByRole("cell", { name: person.name, exact: true }).waitFor();
    };
    const confirmRemoval = ui.getByRole("dialog", { name: "移除使用人", exact: true });
    const logoutConfirmation = ui.getByRole("dialog", { name: "退出原设备上的账号？" });
    const removeMember = person => rosterTable.getByRole("button", { name: "移除 " + person.name, exact: true });
    await openAccount(dedicatedLogin);
    for (const [mode, label] of [["shared_login", "共享登录"], ["individual", "个人专用"]]) {
      await roster.getByRole("button", { name: "使用设置", exact: true }).click();
      const modeDialog = ui.getByRole("dialog", { name: "使用设置", exact: true });
      await modeDialog.getByRole("combobox").selectOption(mode);
      await modeDialog.getByRole("button", { name: "保存使用方式", exact: true }).click();
      await roster.getByText("使用方式 · " + label, { exact: true }).waitFor();
    }
    await openAccount(sharedLogin);
    await removeMember(former).waitFor();
    await addMember(teammate);
    await removeMember(former).waitFor();
    await roster.getByText("使用方式 · 共享登录", { exact: true }).waitFor();
    assert.equal((await admin(`accounts/${shared.id}/members`)).filter(row => !row.endedAt).length, 2);
    assert.equal((await admin("subscriptions")).find(row => row.id === previous.subscription).mode, "individual");
    await admin(`accounts/${shared.id}/members`, { expected: [former.id], members: [teammate.id] }, 409);

    employee = await launch("employee");
    const emp = await employee.firstWindow();
    async function signIn(person) {
      await emp.getByRole("heading", { name: "确认员工身份", exact: true }).waitFor();
      await emp.getByLabel("员工", { exact: true }).selectOption(person.no);
      await emp.getByRole("button", { name: "登录员工端", exact: true }).click();
      await emp.getByRole("heading", { name: "我的设备", exact: true }).waitFor();
    }
    await signIn(former);
    const accountCard = login => emp.locator("article.report").filter({ hasText: login });
    await accountCard(sharedLogin).getByRole("button", { name: "上报账号", exact: true }).click();
    await emp.locator(".devicebanner").getByText(former.name, { exact: false }).waitFor();
    for (const login of [sharedLogin, personalLogin]) {
      await accountCard(login).getByText("已分配 · 已同步", { exact: true }).waitFor();
    }
    const remote = (await admin("inventory")).find(row => row.Login === sharedLogin && !row.InactiveBinding);
    assert.ok(remote?.DeviceID);
    const deviceId = Number(remote.DeviceID);
    const label = (await admin("directory")).devices.find(device => device.id === deviceId).label;
    const confirmed = async (historical) => (await admin("inventory")).find(row => Number(row.DeviceID) === deviceId && row.Login === sharedLogin && (row.PriorCustody === historical));
    const first = await confirmed(false);
    assert.ok(first.ConfirmedAt);

    const preview = await admin(`devices/${deviceId}/handover`);
    await admin(`devices/${deviceId}/handover`, {
      custodyId: preview.custodyId, personId: receiver.id, loginAction: "keep", expectedLogins: [],
    }, 409);
    await nav.getByRole("button", { name: "设备管理", exact: true }).click();
    await ui.getByLabel("搜索设备").fill(label);
    const device = ui.getByRole("table", { name: "设备列表" }).getByRole("row").filter({ hasText: sharedLogin });
    await device.getByRole("button", { name: "详情", exact: true }).click();
    await ui.getByRole("button", { name: "移交设备", exact: true }).click();
    const transfer = ui.getByRole("dialog", { name: "移交设备" });
    const confirmTransfer = ui.getByRole("dialog", { name: "退出移交设备上的账号？" });
    await transfer.waitFor({ timeout: 8000 });
    await transfer.getByLabel("新领用人", { exact: true }).selectOption(String(receiver.id));
    assert.equal(await transfer.getByLabel("清理处理人", { exact: true }).count(), 0);
    await transfer.getByRole("button", { name: "确认移交", exact: true }).click();
    await confirmTransfer.getByText(new RegExp(personalLogin)).waitFor();
    await confirmTransfer.getByRole("button", { name: "保留登录并移交", exact: true }).click();
    await confirmTransfer.waitFor({ state: "detached" });
    const history = ui.getByRole("region", { name: "设备领用历史" });
    await history.getByText(former.name, { exact: true }).waitFor();
    await history.getByText(receiver.name, { exact: true }).waitFor();
    await emp.getByText("本机需管理员核对领用关系", { exact: false }).waitFor();
    assert.equal(fs.readFileSync(claudeState, "utf8"), personalLogin);
    const retainedPersonal = (await admin("accounts")).records.find(item => item.id === personal.id);
    assert.ok(retainedPersonal.memberIds.includes(former.id));
    assert.ok(!("managerId" in retainedPersonal));
    assert.ok(retainedPersonal.memberIds.includes(receiver.id));
    assert.ok((await admin(`accounts/${shared.id}/members`)).some(item => item.personId === receiver.id && !item.endedAt));
    assert.equal((await confirmed(true)).ConfirmedAt, first.ConfirmedAt);
    assert.equal((await confirmed(false)).ConfirmedAt, null);
    await emp.getByRole("button", { name: "个人信息", exact: true }).click();
    await emp.getByRole("button", { name: "更换员工身份", exact: true }).click();
    await signIn(receiver);
    await accountCard(sharedLogin).getByText("已分配 · 已同步", { exact: true }).waitFor();
    assert.ok(Date.parse((await confirmed(false)).ConfirmedAt) > Date.parse(first.ConfirmedAt));

    const pending = (await admin("tasks")).filter(task => !task.state && [personalLogin, sharedLogin].includes(task.label));
    assert.deepEqual(pending.map(task => [task.label, task.kind]), [[personalLogin, "missing_subscription"]]);

    await openAccount(sharedLogin);
    await removeMember(former).click();
    await confirmRemoval.getByRole("button", { name: "确认移除", exact: true }).click();
    await removeMember(former).waitFor({ state: "detached" });
    await employee.close();
    employee = undefined;
    await removeMember(receiver).click();
    await logoutConfirmation.getByText(receiver.name, { exact: true }).waitFor();
    assert.equal((await admin(`accounts/${shared.id}/members`)).filter(row => !row.endedAt).length, 2);
    await logoutConfirmation.getByRole("list", { name: "原设备登录" }).getByText(label, { exact: false }).waitFor();
    await logoutConfirmation.getByRole("button", { name: "取消", exact: true }).click();
    await removeMember(receiver).click();
    await logoutConfirmation.getByRole("button", { name: "移除并退出", exact: true }).click();
    await logoutConfirmation.waitFor({ state: "detached" });
    await ui.getByText(/已安排 1 台设备远程退出/).waitFor();
    await roster.getByText("历史使用人", { exact: true }).waitFor();
    const grants = await admin(`accounts/${shared.id}/members`);
    assert.deepEqual(grants.filter(row => !row.endedAt).map(row => row.personId), [teammate.id]);
    assert.deepEqual(grants.filter(row => row.endedAt).map(row => row.personId).sort(), [former.id, receiver.id].sort());
    const historical = await admin(`people/${former.id}/account-memberships`);
    assert.ok(historical.some(item => item.login === sharedLogin));
    const logoutStatuses = () => admin("device-logouts?provider=OpenAI&login=" + encodeURIComponent(sharedLogin));
    assert.deepEqual((await logoutStatuses()).map(row => [Number(row.deviceId), row.status]), [[deviceId, "queued"]]);
    assert.ok((await admin("tasks")).some(task => !task.state && task.label === sharedLogin && task.assignee === "管理员"));
    assert.equal(fs.readFileSync(codexState, "utf8"), sharedLogin);
    fs.writeFileSync(claudeState, personalLogin);
    employee = await launch("employee");
    const deadline = Date.now() + 20000;
    let status;
    do {
      status = (await logoutStatuses())[0].status;
      if (status !== "queued" && status !== "running") break;
      await new Promise(resolve => setTimeout(resolve, 200));
    } while (Date.now() < deadline);
    assert.equal(status, "verified");
    assert.equal(fs.readFileSync(codexState, "utf8"), "");
    assert.equal(fs.readFileSync(claudeState, "utf8"), personalLogin);
    assert.ok((await admin("tasks")).some(task => task.state === "done" && task.label === sharedLogin && /已核验远程退出/.test(task.note)));
    for (const person of people) {
      const { key } = await admin(`people/${person.id}/access`, { role: "employee" });
      const mine = await api("/v1/me/accounts", undefined, key);
      assert.equal(mine.accounts.some(account => account.login === sharedLogin), person === teammate);
    }
    const after = (await admin("accounts")).records.find(account => account.id === shared.id);
    assert.equal(after.subscription, previous.subscription);
    assert.equal(after.expiry, previous.expiry);
    assert.deepEqual((await admin("wallet")).entries.find(entry => entry.id === ledger.id), ledger);

    await openAccount(dedicatedLogin);
    await addMember(receiver);
    await removeMember(former).waitFor();
    await removeMember(former).click();
    await confirmRemoval.getByRole("button", { name: "确认移除", exact: true }).click();
    await confirmRemoval.waitFor({ state: "detached" });
    assert.deepEqual((await admin(`accounts/${dedicated.id}/members`)).filter(row => !row.endedAt).map(row => row.personId), [receiver.id]);

    await employee.close();
    employee = undefined;
    await nav.getByRole("button", { name: "设备管理", exact: true }).click();
    await ui.getByLabel("搜索设备").fill(label);
    const transferredDevice = ui.getByRole("table", { name: "设备列表" }).getByRole("row")
      .filter({ hasText: label }).filter({ hasText: personalLogin });
    await transferredDevice.getByRole("button", { name: "详情", exact: true }).click();
    await ui.getByRole("button", { name: "移交设备", exact: true }).click();
    await transfer.getByLabel("新领用人", { exact: true }).selectOption(String(teammate.id));
    await transfer.getByRole("button", { name: "确认移交", exact: true }).click();
    await confirmTransfer.getByRole("button", { name: "移交并退出", exact: true }).click();
    await confirmTransfer.waitFor({ state: "detached" });
    const personalStatus = () => admin("device-logouts?provider=Anthropic&login=" + encodeURIComponent(personalLogin));
    assert.equal((await personalStatus())[0].status, "queued");
    assert.ok((await admin("tasks")).some(task => !task.state && task.label === personalLogin && task.assignee === "管理员"));
    employee = await launch("employee");
    const transferDeadline = Date.now() + 20000;
    let personalOutcome;
    do {
      personalOutcome = (await personalStatus())[0].status;
      if (!["queued", "running"].includes(personalOutcome)) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    } while (Date.now() < transferDeadline);
    assert.equal(personalOutcome, "verified");
    assert.equal(fs.readFileSync(claudeState, "utf8"), "");
    assert.ok((await admin("tasks")).some(task => task.label === personalLogin && task.state === "done"));
    console.log("PASS: device transfer preserves selected sessions and assigns their use to the recipient, or queues logout under the new custody. Account history and ledger are preserved.");
  } finally {
    if (employee) await employee.close();
    if (manager) await manager.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
