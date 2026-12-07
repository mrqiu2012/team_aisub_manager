const assert = require("node:assert/strict");
const { createHash, generateKeyPairSync, randomUUID, sign } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { _electron: electron } = require("playwright-core");

const root = path.resolve(__dirname, "../..");
const base = process.env.TEAM_TEST_URL;
const adminHeaders = { Authorization: "Bearer " + process.env.TEAM_TEST_ADMIN_KEY };
const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
const route = "/v1/admin/device-logouts";
const syncRoute = "/v1/device-sync";
const provider = "OpenAI";
const login = "logout-fixture@example.test";
const report = (login, status = "signed_in") => ({
  eventID: randomUUID(), tool: "codex", status, login, observedAt: new Date().toISOString(),
});
const target = (id) => ({ requestId: id, tool: "codex" });
async function call(url, body, headers = adminHeaders, expected = 200) {
  const response = await fetch(base + url, body === undefined ? { headers } : {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, expected, url + ": " + (data.error || ""));
  return data;
}
const statusURL = (login) => route + "?" + new URLSearchParams({ provider, login });
async function agent(host, login) {
  const keys = generateKeyPairSync("ed25519");
  const id = randomUUID();
  const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
  const send = async (url, payload, expected = 200, token = "") => {
    const time = String(Math.floor(Date.now() / 1000));
    const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const signature = sign(null, Buffer.from([id, "POST", url, time, hash].join("\n")), keys.privateKey).toString("base64");
    const headers = { "X-Install": id, "X-Time": time, "X-Signature": signature };
    if (token) headers.Authorization = "Bearer " + token;
    return call(url, payload, headers, expected);
  };
  const { deviceId } = await send("/v1/device-registration", { publicKey, host, os: "macos", userLabel: "fixture" });
  await send(syncRoute, { opID: randomUUID(), reports: [report(login)] });
  return { id, deviceId, sync: (body, expected, token) => send(syncRoute, body, expected, token),
    signIn: no => send("/v1/employee/identity", { action: "login", no, password: "123456" }).then(x => x.token),
    profile: token => send("/v1/employee/identity", { action: "profile" }, 200, token) };
}

async function checkDirectClaim() {
  const login = "self-claim@example.test";
  const [first, second] = await Promise.all([
    agent("Self-Claim-A", login), agent("Self-Claim-B", login.toUpperCase()),
  ]);
  const users = [];
  for (const [no, name, device] of [["CLAIM-A", "甲员工", first], ["CLAIM-B", "乙员工", second]]) {
    const person = await call("/v1/admin/people", { no, name, joined: day });
    await call(`/v1/admin/devices/${device.deviceId}/edit`, { label: no, os: "macos", personId: person.id });
    const custody = await call(`/v1/admin/devices/${device.deviceId}/handover`);
    users.push({ ...person, token: await device.signIn(no), custody: String(custody.custodyId) });
  }
  const [a, b] = users;
  const submission = (user, address) => {
    const o = report(address);
    return { opID: o.eventID, claimAccount:true, reports:[{ ...o, custodyID:user.custody, confirmedAt:o.observedAt }] };
  };
  const batch = submission(a, login);
  await first.sync(batch, 401);
  await first.sync(batch, 401, b.token);
  await first.sync({ ...batch, reports:[{ ...batch.reports[0], custodyID:b.custody }] }, 409, a.token);
  const pending = submission(a, login);
  const legacyReport = await first.sync({ opID:randomUUID(), reports:pending.reports }, 200, a.token);
  assert.ok(legacyReport.reportedAccounts.some(row => row.eventId === pending.reports[0].eventID && !row.registered));
  assert.equal((await call("/v1/admin/accounts")).records.some(row=>row.login===login), false);
  const confirmed = submission(a, login);
  const results = await Promise.allSettled([
    first.sync(confirmed, 200, a.token),
    first.sync(confirmed, 200, a.token),
  ]);
  const statuses = results.map(x => {
    if (x.status === "rejected") throw x.reason;
    assert.ok(x.value.reportedAccounts.some(row=>row.registered && row.confirmedAt));
    return x.value.status;
  });
  assert.deepEqual(statuses.sort(), ["accepted","duplicate"]);
  const other = submission(b, login.toUpperCase());
  await second.sync(other, 409, b.token);
  const accounts = (await call("/v1/admin/accounts")).records.filter(row=>row.login.toLowerCase()===login);
  assert.deepEqual(accounts.map(row=>row.memberIds), [[a.id]]);
  const mine = await first.profile(a.token);
  assert.ok(mine.assignedAccounts.some(row => row.login === login));
  const events = await call("/v1/admin/account-activity?accountId="+accounts[0].id);
  assert.equal(events.events.filter(row=>row.kind==="employee_claim_confirmed" && row.person==="甲员工").length,1);
  assert.ok(!(await call("/v1/admin/tasks")).some(row=>row.kind==="claim"));
  console.log("PASS: authenticated employee self-claim, custody checks, idempotent retry, exclusive grant, employee ledger and audit.");
}

async function checkAPI() {
  const [first, second] = await Promise.all([agent("Logout-API-A", login), agent("Logout-API-B", login)]);
  const input = { provider, login, deviceId: first.deviceId, operation: randomUUID() };
  await call(route, input, {}, 401);
  const worker = await call("/v1/admin/people", { no: "LOGOUT-TEST", name: "远程退出验收", joined: day });
  const { key } = await call(`/v1/admin/people/${worker.id}/access`, { role: "employee" });
  await call(route, input, { Authorization: "Bearer " + key }, 403);
  const created = await call(route, input);
  assert.deepEqual(await call(route, input), created);
  assert.deepEqual(await call(route, { ...input, operation: randomUUID() }), created);
  assert.equal((await call(statusURL(login)))[0].status, "queued");
  assert.deepEqual((await second.sync({ probe: true, pollLogout: true })).logoutTasks || [], []);
  assert.deepEqual((await first.sync({ probe: true, pollLogout: true })).logoutTasks, [{ ...target(created.id), login }]);
  assert.equal((await second.sync({ probe: true, claimLogout: target(created.id) })).claimed, false);
  await second.sync({ opID: randomUUID(), logoutResult: { ...target(created.id), outcome: "failed" } }, 409);
  assert.equal((await first.sync({ probe: true, claimLogout: target(created.id) })).claimed, true);
  assert.equal((await first.sync({ probe: true, claimLogout: target(created.id) })).claimed, false);
  const result = { opID: randomUUID(), logoutResult: { ...target(created.id), outcome: "verified" } };
  await first.sync(result, 400);
  result.reports = [report("", "signed_out")];
  assert.equal((await first.sync(result)).status, "accepted");
  assert.equal((await first.sync(result)).status, "duplicate");
  const current = await call("/v1/admin/inventory");
  assert.equal(current.find(row => row.InstallID === first.id).Status, "signed_out");
  assert.equal(current.find(row => row.InstallID === second.id).Login, login);
  assert.equal((await call(statusURL(login)))[0].status, "verified");
  const activity = await call("/v1/admin/account-activity?" + new URLSearchParams({ accountId: "0", provider, login }));
  assert.equal(activity.events.filter(row => row.kind === "remote_logout_requested").length, 1);
  assert.equal(activity.events.filter(row => row.kind === "remote_logout_verified").length, 1);
  const moving = await call(route, { ...input, operation: randomUUID(), deviceId: second.deviceId });
  await call(`/v1/admin/devices/${second.deviceId}/edit`, { label: "Logout-API-B", os: "macos", personId: worker.id });
  assert.deepEqual((await second.sync({ probe: true, pollLogout: true })).logoutTasks || [], []);
  assert.equal((await second.sync({ probe: true, claimLogout: target(moving.id) })).claimed, false);
  assert.equal((await call(statusURL(login))).find(row => row.id === moving.id).status, "custody_changed");
  console.log("PASS: remote logout authorization, offline queue, idempotency, installation isolation, handover, report and account timeline.");
}

async function checkOffboardAPI() {
  const address = "offboarding-shared@example.test";
  const [first, second, outside] = await Promise.all([
    agent("Offboard-API-A", address), agent("Offboard-API-B", address), agent("Offboard-API-Other", address),
  ]);
  const worker = await call("/v1/admin/people", { no: "BULK-LOGOUT", name: "离职退出验收", joined: day });
  for (const [device, label] of [[first, "Offboard-API-A"], [second, "Offboard-API-B"]]) {
    await call(`/v1/admin/devices/${device.deviceId}/edit`, { label, os: "macos", personId: worker.id });
  }
  const claude = { ...report("offboarding-claude@example.test"), tool: "claude" };
  await first.sync({ opID: randomUUID(), reports: [claude] });
  const { key } = await call(`/v1/admin/people/${worker.id}/access`, { role: "employee" });
  const result = await call(`/v1/admin/people/${worker.id}/offboard`, { left: day, logoutDevices: true });
  assert.equal(result.logoutQueued, 3);
  await call("/v1/me/accounts", undefined, { Authorization: "Bearer " + key }, 401);
  assert.deepEqual((await call(statusURL(address))).map(row => Number(row.deviceId)).sort(), [first.deviceId, second.deviceId].sort());
  const probe = await first.sync({ probe: true });
  assert.equal(probe.assignedName, "");
  assert.deepEqual(probe.subscriptions, []);
  const detection = { ...report(address), confirmedAt: new Date().toISOString() };
  const ordinarySync = await first.sync({ opID: randomUUID(), reports: [detection] });
  assert.equal(ordinarySync.status, "accepted");
  assert.equal(ordinarySync.reportedAccounts.find(item => item.eventId === detection.eventID).confirmedAt, null);
  const received = [];
  for (const [device, count] of [[first, 2], [second, 1]]) {
    for (let i = 0; i < count; i++) {
      const poll = await device.sync({ probe: true, pollLogout: true });
      const [task] = poll.logoutTasks;
      assert.equal(poll.assignedName, "");
      assert.deepEqual(poll.subscriptions, []);
      const taskID = { requestId: task.requestId, tool: task.tool };
      assert.equal((await outside.sync({ probe: true, claimLogout: taskID })).claimed, false);
      assert.equal((await device.sync({ probe: true, claimLogout: taskID })).claimed, true);
      const receipt = { opID: randomUUID(), logoutResult: { ...taskID, outcome: "verified" },
        reports: [{ ...report("", "signed_out"), tool: task.tool }] };
      await device.sync({ ...receipt, reports: [report(address)] }, 400);
      assert.equal((await device.sync(receipt)).status, "accepted");
      assert.equal((await device.sync(receipt)).status, "duplicate");
      received.push(task.login);
    }
    assert.deepEqual((await device.sync({ probe: true, pollLogout: true })).logoutTasks, []);
  }
  assert.deepEqual(received.sort(), [address, address, claude.login].sort());
  const verified = (await call("/v1/admin/tasks")).filter(task =>
    task.kind === "offboard_logout" && task.personId === worker.id);
  assert.equal(verified.length, 3);
  assert.ok(verified.every(task => task.state === "done" && /已核验远程退出/.test(task.note)));
  assert.equal((await call("/v1/admin/inventory")).find(row => row.InstallID === outside.id).Login, address);

  const retained = await call("/v1/admin/people", { no: "OFFBOARD-KEEP-LOGINS", name: "保留登录验收", joined: day });
  await call(`/v1/admin/devices/${outside.deviceId}/edit`, { label: "Offboard-API-Other", os: "macos", personId: retained.id });
  const keep = await call(`/v1/admin/people/${retained.id}/offboard`, { left: day, logoutDevices: false });
  assert.equal(keep.logoutQueued, 0);
  assert.deepEqual((await outside.sync({ probe: true, pollLogout: true })).logoutTasks, []);
  await outside.sync({ opID: randomUUID(), reports: [report(address)] });
  const current = (await call("/v1/admin/inventory")).find(row => row.InstallID === outside.id);
  assert.equal(current.Login, address);
  assert.equal(current.InactiveBinding, false);
  console.log("PASS: offboarding optionally queues account logout on held devices, keeps normal device sync, and revokes personal access.");
}

async function checkOffboardFallback() {
  const workerName = "沈知遥";
  const deviceName = "Manual-Logout-Fixture";
  const failedLogin = "offboard-failed@example.test";
  const unsupportedLogin = "offboard-unsupported@example.test";
  const device = await agent(deviceName, failedLogin);
  const worker = await call("/v1/admin/people", { no: "OFFBOARD-FALLBACK", name: workerName, joined: day });
  await call(`/v1/admin/devices/${device.deviceId}/edit`, { label: deviceName, os: "macos", personId: worker.id });
  await device.sync({ opID: randomUUID(), reports: [{ ...report(unsupportedLogin), tool: "cursor" }] });
  const offboard = await call(`/v1/admin/people/${worker.id}/offboard`, { left: day, logoutDevices: true });
  assert.equal(offboard.pending, 2);
  assert.equal(offboard.logoutQueued, 1);
  const list = async () => (await call("/v1/admin/tasks")).filter(task => task.kind === "offboard_logout" && task.personId === worker.id);
  assert.deepEqual((await list()).map(task => task.label), [unsupportedLogin]);
  const [queued] = (await device.sync({ probe: true, pollLogout: true })).logoutTasks;
  assert.equal(queued.login, failedLogin);
  const target = { requestId: queued.requestId, tool: queued.tool };
  assert.equal((await device.sync({ probe: true, claimLogout: target })).claimed, true);
  assert.deepEqual((await list()).map(task => task.label), [unsupportedLogin]);
  const receipt = { opID: randomUUID(), logoutResult: { ...target, outcome: "failed" } };
  assert.equal((await device.sync(receipt)).status, "accepted");
  assert.equal((await device.sync(receipt)).status, "duplicate");
  const afterFailure = await list();
  assert.equal(afterFailure.length, 2);
  assert.ok(afterFailure.every(task => task.kind === "offboard_logout" && task.deviceId === device.deviceId
    && task.device === deviceName && task.person === workerName && !task.state));
  const failed = afterFailure.find(task => task.label === failedLogin);
  assert.equal(failed.reason, "自动退出失败");
  assert.equal(afterFailure.find(task => task.label === unsupportedLogin).reason, "未能安排自动退出");
  const resolve = "/v1/admin/tasks/resolve";
  const confirmed = { key: failed.key, state: "done", confirmedLogout: true };
  await call(resolve, { key: failed.key, state: "done" }, adminHeaders, 400);
  await device.sync({ opID: randomUUID(), reports: [report("", "signed_out")] });
  assert.equal((await list()).find(task => task.key === failed.key).state, null);

  if (process.env.TEAM_TEST_UI === "1") {
    const handoverLogin = "handover-cleanup-list@example.test";
    const handoverDevice = await agent("Handover-Logout-Fixture", handoverLogin);
    const former = await call("/v1/admin/people", { no: "EXIT-LIST-FORMER", name: "陈书宁", joined: day });
    const receiver = await call("/v1/admin/people", { no: "EXIT-LIST-RECEIVER", name: "何以珩", joined: day });
    await call(`/v1/admin/devices/${handoverDevice.deviceId}/edit`, {
      label: "Handover-Logout-Fixture", os: "macos", personId: former.id,
    });
    const handoverRoute = `/v1/admin/devices/${handoverDevice.deviceId}/handover`;
    const handover = await call(handoverRoute);
    await call(handoverRoute, {
      custodyId: handover.custodyId, personId: receiver.id, loginAction: "logout", expectedLogins: handover.logins,
    });
    const pendingExitCount = (await call("/v1/admin/tasks"))
      .filter(task => !task.state && (task.kind === "cleanup" || task.kind === "offboard_logout")).length;
    const profile = fs.mkdtempSync(path.join(root, ".local/manual-logout-ui-"));
    let app;
    try {
      app = await electron.launch({
        args: [path.join(root, "desktop"), "--use-mock-keychain", "--admin-workspace"],
        env: { ...process.env, TEAM_USER_DATA: profile, TEAM_SERVER_URL: base, TEAM_LOCAL_ADMIN_URL: base },
      });
      const page = await app.firstWindow();
      page.setDefaultTimeout(8000);
      await page.getByLabel("管理员密码").fill(process.env.TEAM_ADMIN_PASSWORD || "123456");
      await page.getByRole("button", { name: "登录管理台", exact: true }).click();
      await page.getByRole("navigation").getByRole("button", { name: "待办事项", exact: true }).click();
      const categories = page.getByRole("group", { name: "待办类型" });
      const exitCard = categories.getByRole("button", { name: /待退出账号/ });
      await exitCard.getByText(String(pendingExitCount), { exact: true }).waitFor();
      assert.equal(await categories.getByRole("button", { name: /待清理登录|离职账号待退出/ }).count(), 0);
      await exitCard.click();
      const table = page.getByRole("table", { name: "待办事项列表" });
      const row = table.getByRole("row").filter({ hasText: failedLogin });
      const handoverRow = table.getByRole("row").filter({ hasText: handoverLogin });
      await row.getByText(deviceName, { exact: true }).waitFor();
      await row.getByText(workerName, { exact: true }).waitFor();
      assert.deepEqual((await table.getByRole("columnheader").allTextContents()).slice(0, 3), ["设备", "账号", "离职人员"]);
      assert.equal(await table.locator("tbody tr").count(), pendingExitCount);
      await handoverRow.getByRole("button", { name: "处理", exact: true }).click();
      const cleanup = page.getByRole("dialog", { name: "处理待办" });
      await cleanup.getByLabel("处理说明").fill("已核对移交设备退出登录");
      await cleanup.getByRole("button", { name: "保存结果", exact: true }).click();
      await handoverRow.waitFor({ state: "hidden" });
      await row.getByRole("button", { name: "手动退出确认" }).click();
      const dialog = page.getByRole("dialog", { name: "确认手动退出" });
      await dialog.getByRole("button", { name: "确认已退出", exact: true }).click();
      await row.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "已处理", exact: true }).click();
      await row.getByText("已确认手动退出", { exact: true }).waitFor();
      await handoverRow.getByText("已核对移交设备退出登录", { exact: true }).waitFor();
      console.log("PASS: merged Electron exit card counts both task types and keeps both resolution workflows and histories.");
    } finally {
      if (app) await app.close();
      fs.rmSync(profile, { recursive: true, force: true });
    }
  } else {
    await call(resolve, confirmed);
  }
  await call(resolve, confirmed);
  const closed = (await list()).find(task => task.key === failed.key);
  assert.equal(closed.state, "done");
  assert.equal(closed.note, "已确认手动退出");
  assert.equal(closed.assignee, "管理员");
  assert.ok(closed.closedAt);
  const audit = (await call("/v1/admin/export")).tables.audit_event;
  assert.equal(audit.filter(event => event.action === "admin.confirm_offboard_logout"
    && event.entity_key === failed.key.split(":")[1]).length, 1);
  console.log("PASS: failed or unsupported offboarding logout needs manual confirmation, with idempotent audit and history.");
}

async function checkAccountIdentity() {
  const observedLogin = "minimal-observed@example.test";
  const observed = "/v1/admin/accounts/observed";
  const target = { provider: "OpenAI", login: observedLogin };
  await call(observed, target, {}, 401);
  await call(observed, target, adminHeaders, 404);
  await agent("Observed-Identity", observedLogin);
  const [firstResolution, secondResolution] = await Promise.all([
    call(observed, target),
    call(observed, { ...target, login: observedLogin.toUpperCase() }),
  ]);
  assert.deepEqual(firstResolution, secondResolution);
  const observedRecord = (await call("/v1/admin/accounts")).records.find(row => row.id === firstResolution.id);
  assert.equal(observedRecord.ownership, "unknown");
  assert.equal(observedRecord.registrantId, null);
  assert.deepEqual(observedRecord.memberIds, []);
  await call("/v1/admin/accounts/retire", { ...target, id: firstResolution.id });
  await call(observed, target, adminHeaders, 409);

  const address = "manual-first@example.test";
  const { tools } = await call("/v1/admin/accounts");
  const codex = tools.find(tool => tool.name === "Codex CLI").id;
  const chatgpt = tools.find(tool => tool.name === "ChatGPT").id;
  const gemini = tools.find(tool => tool.name === "Gemini").id;
  const accounts = "/v1/admin/accounts";
  const accountInput = { login: address, tool: chatgpt, mode: "individual", ownership: "company" };
  const first = await call(accounts, accountInput);
  const independent = await call(accounts, { ...accountInput, tool: gemini });
  assert.notEqual(first.id, independent.id);
  await call(accounts, { ...accountInput, tool: codex, login: "  " + address.toUpperCase() + "  " }, adminHeaders, 409);
  const device = await agent("Account-Identity-Manual-First", "  " + address.toUpperCase() + "  ");
  const catalog = (await call(accounts)).records.filter(row => row.login.toLowerCase() === address);
  assert.deepEqual(new Set(catalog.map(row => row.provider)), new Set(["OpenAI", "Google"]));
  assert.equal(catalog.length, 2);
  const inventory = await call("/v1/admin/inventory");
  assert.equal(inventory.find(row => row.InstallID === device.id).Login, address.toUpperCase());
  const activity = accountId => call("/v1/admin/account-activity?" + new URLSearchParams({ accountId }));
  assert.ok((await activity(first.id)).events.some(row => row.kind === "detected_login"));
  assert.ok(!(await activity(independent.id)).events.some(row => row.kind === "detected_login"));
  await call("/v1/admin/accounts/retire", { id: first.id, provider, login: address });
  assert.equal((await call("/v1/admin/inventory")).find(row => row.InstallID === device.id).AccountRetired, true);
  assert.ok((await call(accounts)).records.some(row => row.id === independent.id));
  console.log("PASS: manual-first ChatGPT registration matches Codex reports; login normalization and provider isolation verified.");
}

async function checkElectron() {
  const workspace = fs.mkdtempSync(path.join(root, ".local/logout-test-"));
  const fakeLogin = "remote-logout-native@example.test";
  const statusFile = path.join(workspace, "login");
  fs.writeFileSync(statusFile, fakeLogin);
  fs.writeFileSync(path.join(workspace, "codex"), `#!${process.execPath}
const fs = require("node:fs"), readline = require("node:readline"), file = process.env.TEAM_LOGOUT_FIXTURE;
if (process.argv[2] === "--version") console.log("codex-cli 1.0.0");
if (process.argv[2] === "logout") fs.writeFileSync(file, "");
if (process.argv[2] === "app-server") readline.createInterface({ input: process.stdin }).on("line", line => {
  const data = JSON.parse(line), login = fs.readFileSync(file, "utf8");
  if (data.id) console.log(JSON.stringify({id:data.id,result:data.id===1 ? {} : { account: login ? { email: login, planType: "pro" } : null }}));
});
`, { mode: 0o700 });
  fs.writeFileSync(path.join(workspace, "claude"), `#!${process.execPath}
if (process.argv[2] === "--version") console.log("claude 1.0.0");
else console.log(JSON.stringify({ loggedIn: false }));
`, { mode: 0o700 });
  const launch = (role) => {
    const profile = path.join(workspace, role);
    fs.mkdirSync(profile, { recursive: true });
    return electron.launch({
      executablePath: process.env.TEAM_TEST_APP || undefined,
      args: process.env.TEAM_TEST_APP ? ["--use-mock-keychain", ...(role === "admin" ? ["--admin-workspace"] : [])] : [path.join(root, "desktop"), "--use-mock-keychain", ...(role === "admin" ? ["--admin-workspace"] : [])],
      env: { ...process.env, HOME: profile, TEAM_USER_DATA: profile, TEAM_SERVER_URL: base,
      TEAM_LOCAL_ADMIN_URL: base, TEAM_LOGOUT_FIXTURE: statusFile,
        PATH: workspace + path.delimiter + process.env.PATH },
    });
  };
  let employee, manager;
  try {
    const other = await agent("Logout-Other-Device", fakeLogin);
    const detectedSubscription = "detected-subscription@example.test";
    const detectedActivity = "detected-activity@example.test";
    await agent("Detected-Subscription", detectedSubscription);
    await agent("Detected-Activity", detectedActivity);
    const employeeNo = "UI-OFFBOARD-LOGOUT";
    const holder = await call("/v1/admin/people", { no: employeeNo, name: "离职退出界面验收", joined: day });
    employee = await launch("employee");
    let emp = await employee.firstWindow();
    await emp.getByRole("heading", { name: "确认员工身份", exact: true }).waitFor();
    await emp.getByLabel("员工", { exact: true }).selectOption(employeeNo);
    await emp.getByRole("button", { name: "登录员工端", exact: true }).click();
    await emp.locator("article.report").filter({ hasText: fakeLogin }).waitFor({ timeout: 12000 });
    await emp.getByRole("button", { name: "确认领用", exact: true }).click();
    await emp.getByText("领用已确认", { exact: true }).waitFor();
    const localHost = (await emp.evaluate(() => window.team.state())).host;
    let remoteRow;
    for (let attempt = 0; attempt < 60 && !remoteRow; attempt++) {
      remoteRow = (await call("/v1/admin/inventory")).find(row => row.Host === localHost && row.Login === fakeLogin);
      if (!remoteRow) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(remoteRow, "The server must contain the tested employee's fixture login before the admin selects it");
    await employee.close();
    employee = undefined;
    manager = await launch("admin");
    const page = await manager.firstWindow();
    await page.getByLabel("管理员密码").fill(process.env.TEAM_ADMIN_PASSWORD || "123456");
    await page.getByRole("button", { name: "登录管理台" }).click();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.getByRole("navigation").getByRole("button", { name: "账号管理", exact: true }).click();
    await page.getByLabel("搜索账号").fill(fakeLogin);
    const list = page.getByRole("table", { name: "账号列表" });
    const matching = list.getByRole("row").filter({
      has: page.getByRole("button", { name: fakeLogin, exact: false }),
    });
    await matching.getByText("已登记", { exact: true }).waitFor();
    assert.equal(await matching.count(), 1);
    const links = matching.getByRole("cell").filter({ hasText: "Logout-Other-Device" });
    await links.getByText(localHost, { exact: true }).waitFor();
    assert.deepEqual(await matching.getByRole("cell").last().getByRole("button").allTextContents(), ["详情", "新增订阅", "停用"]);
    const clickTab = name => page.getByRole("tab", { name, exact: true }).click();
    const openAccount = async login => {
      await page.getByRole("navigation").getByRole("button", { name: "账号管理", exact: true }).click();
      await page.getByLabel("搜索账号").fill(login);
      await list.getByRole("row").filter({ hasText: login }).getByRole("button", { name: "详情", exact: true }).click();
      await page.getByRole("heading", { name: login, exact: true }).waitFor();
    };
    const lookup = async login => (await call("/v1/admin/accounts")).records.find(row => row.login.toLowerCase() === login);

    await openAccount(detectedSubscription);
    await clickTab("订阅");
    await page.getByRole("button", { name: "登记订阅", exact: true }).click();
    assert.equal(await page.getByLabel("关联账号").locator("option:checked").textContent(), detectedSubscription);
    await page.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal(await lookup(detectedSubscription), undefined);
    await page.getByRole("button", { name: "登记订阅", exact: true }).click();
    await page.getByLabel("套餐档位").selectOption("ChatGPT Plus");
    await page.getByLabel("每期金额").fill("25");
    await page.getByLabel("购买日期").fill(day);
    await page.getByRole("button", { name: "保存为未入账", exact: true }).click();
    await page.getByRole("heading", { name: "ChatGPT Plus", exact: true }).waitFor();
    const withSubscription = await lookup(detectedSubscription);
    assert.ok(withSubscription.subscription);
    assert.equal(withSubscription.method, null);
    assert.equal(withSubscription.ownership, "unknown");

    await openAccount(detectedActivity);
    await clickTab("账号日志");
    await page.getByRole("button", { name: "登记事件", exact: true }).click();
    await page.getByRole("button", { name: "保存日志", exact: true }).click();
    await page.getByRole("table", { name: "账号操作日志" }).getByText("密码已更新", { exact: true }).waitFor();
    assert.equal((await lookup(detectedActivity)).method, null);

    await openAccount(fakeLogin);
    const basics = page.getByRole("tabpanel", { name: "基本信息", exact: true });
    assert.deepEqual(await basics.locator("dt").allTextContents(), ["厂商", "产品", "登录账号", "登录方式", "账号归属", "当前使用人", "注册人"]);
    await basics.getByText("待补充", { exact: true }).first().waitFor();
    assert.deepEqual((await lookup(fakeLogin)).memberIds, [holder.id]);
    await clickTab("基本信息");
    await page.getByRole("button", { name: "编辑账号", exact: true }).click();
    await page.getByRole("heading", { name: "编辑账号", exact: true }).waitFor();
    assert.equal(await page.getByLabel("登录账号").inputValue(), fakeLogin);
    assert.equal(await page.getByLabel("厂商", { exact: true }).inputValue(), "OpenAI");
    assert.equal(await page.getByLabel("产品", { exact: true }).inputValue(), "ChatGPT");
    await page.getByLabel("登录账号").fill("  " + fakeLogin.toUpperCase() + "  ");
    await page.getByRole("button", { name: "保存账号", exact: true }).click();
    await page.getByRole("heading", { name: fakeLogin.toUpperCase(), exact: true }).waitFor();
    await page.getByRole("button", { name: "返回", exact: true }).click();
    await matching.getByText("已登记", { exact: true }).waitFor();
    await matching.getByRole("button", { name: "详情", exact: true }).click();
    await page.getByRole("tab", { name: "使用人", exact: true }).click();
    const members = page.getByRole("table", { name: "使用人名单", exact: true });
    await members.getByRole("button", { name: "移除 离职退出界面验收", exact: true }).waitFor();
    assert.equal((await call("/v1/admin/accounts")).records.filter(row => row.login.toLowerCase() === fakeLogin).length, 1);
    const catalog = await call("/v1/admin/accounts");
    const registered = catalog.records.find(row => row.login.toLowerCase() === fakeLogin);
    assert.ok(registered);
    assert.deepEqual(registered.memberIds, [holder.id]);
    console.log("PASS: detected accounts display all basic fields and allow first subscription, member assignment, and account logging with incomplete metadata.");
    await call("/v1/admin/accounts", { tool: catalog.tools.find(row => row.name === "ChatGPT").id,
      login: fakeLogin, mode: "individual", ownership: "company" }, adminHeaders, 409);
    await page.getByRole("tab", { name: "设备使用", exact: true }).click();
    const usage = page.locator("section").filter({ has: page.getByRole("heading", { name: "设备使用记录", exact: true }) });
    await usage.getByRole("row").filter({ hasText: localHost }).getByRole("button", { name: "远程退出", exact: true }).click({ timeout: 10000 });
    const dialog = page.getByRole("dialog", { name: "远程退出账号" });
    assert.equal(await dialog.getByRole("checkbox").count(), 0);
    await dialog.getByRole("button", { name: "确认远程退出", exact: true }).click();
    const results = page.getByRole("table", { name: "远程退出记录" });
    await results.getByText("待执行", { exact: true }).waitFor();
    employee = await launch("employee");
    emp = await employee.firstWindow();
    await results.getByText("已退出", { exact: true }).waitFor({ timeout: 30000 });
    assert.equal(fs.readFileSync(statusFile, "utf8"), "");
    await emp.locator("article.report").filter({ hasText: "Codex" }).getByText("未登录", { exact: true }).waitFor();
    const activity = await call("/v1/admin/account-activity?" + new URLSearchParams({ accountId: registered.id }));
    assert.equal(activity.events.filter(row => row.kind === "remote_logout_requested").length, 1);
    assert.equal(activity.events.filter(row => row.kind === "remote_logout_verified").length, 1);
    assert.equal(new Set(activity.events.map(row => row.key)).size, activity.events.length,
      JSON.stringify(activity.events.map(({ key, kind }) => [key, kind])));
    await page.getByRole("tab", { name: "账号日志", exact: true }).click();
    const timeline = page.getByRole("table", { name: "账号操作日志" });
    await timeline.getByRole("row").filter({ hasText: "发起远程退出" }).waitFor({ timeout: 8000 });
    await timeline.getByRole("row").filter({ hasText: "远程退出已核验" }).waitFor({ timeout: 8000 });
    assert.equal((await call("/v1/admin/inventory")).find(row => row.InstallID === other.id).Login, fakeLogin);
    assert.deepEqual(errors, []);
    console.log("PASS: auto-first registration merges two device reports into one account; a second registration under ChatGPT is rejected.");
    console.log("PASS: Electron administrator requests one offline device, employee reconnects and logs out its fixture, other device stays signed in, audit appears automatically.");

    const deviceLabel = "Logout-UI-Target";
    await call(`/v1/admin/devices/${remoteRow.DeviceID}/edit`, { label: deviceLabel, os: "macos", personId: holder.id });
    await page.getByRole("navigation").getByRole("button", { name: "设备管理", exact: true }).click();
    await page.getByLabel("搜索设备").fill("Logout-");
    const deviceList = page.getByRole("table", { name: "设备列表" });
    const targetRow = deviceList.getByRole("row").filter({
      has: page.getByRole("button", { name: deviceLabel, exact: true }),
    });
    await targetRow.waitFor();
    assert.equal(await targetRow.getByRole("button", { name: fakeLogin, exact: true }).count(), 0);
    await deviceList.getByRole("row").filter({ hasText: "Logout-Other-Device" })
      .getByRole("button", { name: fakeLogin, exact: true }).waitFor();

    fs.writeFileSync(statusFile, fakeLogin);
    await targetRow.getByRole("button", { name: fakeLogin, exact: true }).waitFor({ timeout: 42000 });
    await targetRow.getByRole("button", { name: "详情", exact: true }).click();
    const codexEntry = page.getByRole("row").filter({ hasText: "Codex CLI" });
    await codexEntry.getByRole("button", { name: fakeLogin, exact: true }).waitFor();
    fs.writeFileSync(statusFile, "");
    await codexEntry.getByText("未登录", { exact: true }).waitFor({ timeout: 42000 });
    assert.equal(await codexEntry.getByText(fakeLogin).count(), 0);
    await page.getByRole("button", { name: "返回", exact: true }).click();
    await targetRow.waitFor();
    assert.equal(await targetRow.getByRole("button", { name: fakeLogin, exact: true }).count(), 0);
    assert.equal((await call("/v1/admin/inventory")).find(row => row.InstallID === other.id).Login, fakeLogin);
    console.log("PASS: the device list and open device details refresh automatically for remote logout, local sign-in and local logout.");

    await call(`/v1/admin/devices/${remoteRow.DeviceID}/edit`, { label: localHost, os: "macos", personId: holder.id });
    await emp.locator(".devicebanner").getByText("离职退出界面验收", { exact: false }).waitFor();
    fs.writeFileSync(statusFile, fakeLogin);
    await emp.getByRole("button", { name: "重新检测并同步", exact: true }).click();
    await emp.locator("article.report").filter({ hasText: fakeLogin }).waitFor({ timeout: 12000 });
    let reportedAgain = false;
    for (let attempt = 0; attempt < 60 && !reportedAgain; attempt++) {
      reportedAgain = (await call("/v1/admin/inventory")).some(row =>
        row.InstallID === remoteRow.InstallID && row.Login === fakeLogin && row.Status === "signed_in");
      if (!reportedAgain) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(reportedAgain, "The held device must report its fixture credentials before offboarding");
    await employee.close();
    employee = undefined;
    await page.getByRole("navigation").getByRole("button", { name: "人员管理", exact: true }).click();
    await page.getByLabel("搜索姓名或工号").fill("UI-OFFBOARD-LOGOUT");
    await page.getByRole("table", { name: "人员列表" }).getByRole("button", { name: "离职", exact: true }).click();
    await page.getByRole("dialog", { name: "办理离职" }).getByRole("button", { name: "确认离职", exact: true }).click();
    await page.getByRole("dialog", { name: "退出离职员工设备上的账号？" })
      .getByRole("button", { name: "确认离职并退出", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "已安排 1 条远程退出任务" }).waitFor();
    assert.equal(fs.readFileSync(statusFile, "utf8"), fakeLogin);
    employee = await launch("employee");
    const deadline = Date.now() + 25000;
    let latest;
    do {
      latest = (await call(statusURL(fakeLogin))).find(row => row.deviceId === remoteRow.DeviceID);
      if (latest?.status === "verified") break;
      await new Promise(resolve => setTimeout(resolve, 200));
    } while (Date.now() < deadline);
    assert.equal(latest?.status, "verified");
    assert.equal(fs.readFileSync(statusFile, "utf8"), "");
    assert.equal((await call("/v1/admin/inventory")).find(row => row.InstallID === other.id).Login, fakeLogin);
    console.log("PASS: Electron offboarding confirmation queues logout for an offline employee client and receives its verified receipt after reconnect.");
  } finally {
    if (employee) await employee.close();
    if (manager) await manager.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

(async () => {
  await checkDirectClaim();
  await checkAPI();
  await checkOffboardAPI();
  await checkOffboardFallback();
  await checkAccountIdentity();
  if (process.env.TEAM_TEST_UI === "1") await checkElectron();
})().catch(error => { console.error(error); process.exitCode = 1; });
