const assert = require("node:assert/strict");
const { passwordSession } = require("./employee-auth-fixture.cjs");
const { createHash, generateKeyPairSync, randomUUID, sign } = require("node:crypto");
const base = process.env.TEAM_TEST_URL;
const bootstrap = process.env.TEAM_TEST_ADMIN_KEY;
assert.match(base || "", /^http:\/\/127\.0\.0\.1:\d+$/);
assert.ok(bootstrap);
async function request(path, body, key = bootstrap, expected = 200, headers = {}) {
  const response = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal(response.status, expected, `${path} HTTP ${response.status}`);
  return response.json();
}
const admin = (path, body, key, status) => request(`/v1/admin/${path}`, body, key, status);
const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());

(async () => {
  const manager = await admin("people", { no: "WORK-MANAGER", name: "实名验收管理员", joined: today });
  const leaving = await admin("people", { no: "WORK-LEAVING", name: "离职验收员工", joined: today });
  const receiver = await admin("people", { no: "WORK-RECEIVER", name: "交接验收员工", joined: today });
  const managerKey = (await admin(`people/${manager.id}/access`, { role: "admin" })).key;
  const employeeKey = (await admin(`people/${leaving.id}/access`, { role: "employee" }, managerKey)).key;
  const receiverKey = (await admin(`people/${receiver.id}/access`, { role: "employee" }, managerKey)).key;
  assert.notEqual(employeeKey, receiverKey);
  await admin("inventory", undefined, employeeKey, 403);
  await admin(`people/${receiver.id}/access`, { role: "admin" }, managerKey, 403);
  await admin("onboarding-defaults", undefined, employeeKey, 403);
  const defaults = await admin("onboarding-defaults", undefined, managerKey);
  assert.deepEqual(defaults.filter((item) => item.plan).map((item) => item.plan), ["ChatGPT Plus"]);
  const initialWork = await admin(`people/${leaving.id}/checklist`, undefined, managerKey);
  assert.deepEqual(initialWork.map((item) => ({ tool: item.tool, plan: item.plan })), [{ tool: "ChatGPT", plan: "ChatGPT Plus" }]);
  const [chatgpt, claudeProduct] = defaults;
  await admin("onboarding-defaults", [{ toolId: chatgpt.toolId, plan: "Claude Pro" }], managerKey, 400);
  const selected = [
    { toolId: chatgpt.toolId, plan: "ChatGPT Pro 100" },
    { toolId: claudeProduct.toolId, plan: "Claude Pro" },
  ];
  await admin("onboarding-defaults", selected, employeeKey, 403);
  await admin("onboarding-defaults", [...selected, selected[0]], managerKey, 400);
  await admin("onboarding-defaults", selected, managerKey);
  const pending = await admin("people", { no: "WORK-NEW", name: "入职验收员工", joined: today }, managerKey);
  const onboardingTasks = async (person) => (await admin("tasks", undefined, managerKey))
    .filter((item) => item.kind === "onboard" && item.personId === person.id);
  assert.deepEqual((await onboardingTasks(pending)).map((item) => item.label).sort(), ["ChatGPT Pro 100", "Claude Pro"]);
  assert.deepEqual((await onboardingTasks(leaving)).map((item) => item.label), ["ChatGPT Plus"]);
  const onboarding = (await onboardingTasks(pending)).find((item) => item.label === "Claude Pro");
  await admin("tasks/resolve", { key: onboarding.key, state: "done" }, managerKey);
  const finished = (await onboardingTasks(pending)).find((item) => item.key === onboarding.key);
  assert.equal(finished.state, "done");
  assert.equal(finished.assignee, "实名验收管理员");
  const procurement = (plan, purchasedOn = today) => ({
    plan, price: "50", currency: "CNY", funding: "company", cycle: 1, seats: 1, purchasedOn,
  });
  const allocate = (account, person) => admin(`accounts/${account.id}/members`, {
    expected: [], members: [person.id],
  }, managerKey);
  const pendingChatGPT = async (person) => (await onboardingTasks(person)).find((task) => task.label === "ChatGPT Pro 100");
  const wrongPlan = await admin("accounts", {
    tool: chatgpt.toolId, login: "onboarding-plus@example.test",
    ownership: "company", mode: "individual", purchase: procurement("ChatGPT Plus"),
  }, managerKey);
  await allocate(wrongPlan, pending);
  assert.equal((await pendingChatGPT(pending)).state, null);

  const unregisteredPlan = await admin("accounts", {
    tool: chatgpt.toolId, login: "onboarding-pro@example.test", ownership: "company", mode: "individual",
  }, managerKey);
  await allocate(unregisteredPlan, pending);
  assert.equal((await pendingChatGPT(pending)).state, null);
  const linked = await admin("subscriptions", {
    tool: chatgpt.toolId, accountId: unregisteredPlan.id, operation: randomUUID(), mode: "individual",
    purchase: procurement("ChatGPT Pro 100"),
  }, managerKey);
  const completed = await pendingChatGPT(pending);
  assert.equal(completed.state, "done");
  assert.equal(completed.accountId, unregisteredPlan.id);
  assert.equal(completed.subscriptionId, linked.id);
  assert.equal(completed.relatedLabel, "onboarding-pro@example.test");
  assert.equal(completed.note, "账号分配后自动完成");
  const next = await admin("people", { no: "WORK-NEXT-ONBOARD", name: "自动分配验收员工", joined: today }, managerKey);
  const ready = await admin("accounts", {
    tool: chatgpt.toolId, login: "onboarding-ready@example.test",
    ownership: "company", mode: "individual", purchase: procurement("ChatGPT Pro 100"),
  }, managerKey);
  assert.equal((await pendingChatGPT(next)).state, null);
  await allocate(ready, next);
  assert.equal((await pendingChatGPT(next)).accountId, ready.id);
  assert.equal((await pendingChatGPT(next)).state, "done");
  assert.equal((await onboardingTasks(next)).find((task) => task.label === "Claude Pro").state, null);
  const history = await admin("export", undefined, managerKey);
  assert.equal(history.tables.audit_event.filter((row) => row.action === "system.complete_onboarding_account"
    && row.changes.personId === pending.id).length, 1);
  console.log("PASS: onboarding tasks close only for an assigned account with the required active plan, in either save order.");
  await admin("onboarding-defaults", [], managerKey);
  const skipped = await admin("people", { no: "WORK-NO-DEFAULT", name: "免开通验收员工", joined: today }, managerKey);
  assert.deepEqual(await onboardingTasks(skipped), []);
  await admin(`people/${skipped.id}/checklist`, {}, managerKey);
  assert.deepEqual(await onboardingTasks(skipped), []);
  await admin("onboarding-defaults", [{ toolId: chatgpt.toolId, plan: "ChatGPT Plus" }], managerKey);
  assert.deepEqual(await onboardingTasks(skipped), []);
  console.log("PASS: onboarding defaults are administrator-only, validate official plans, and apply prospectively to new staff.");

  const catalog = await admin("accounts", undefined, managerKey);
  const tool = (name) => catalog.tools.find((item) => item.name === name).id;
  const shared = "handover-shared@example.org", solo = "handover-personal@example.org", other = "handover-next@example.org";
  const multiUser = "handover-multiple-users@example.org";
  const purchase = { plan: "ChatGPT Plus", price: "120", currency: "CNY", funding: "company", cycle: 1, seats: 1, purchasedOn: today };
  const savedShared = await admin("accounts", { tool: tool("Codex CLI"), login: shared, mode: "shared_login", ownership: "company",
    currentUser: leaving.id, registeredBy: leaving.id, purchase }, managerKey);
  await admin("accounts", { tool: tool("Claude Code"), login: solo, mode: "individual", ownership: "personal", owner: leaving.id }, managerKey);
  await admin("accounts", { tool: tool("ChatGPT"), login: other, mode: "individual", ownership: "personal", owner: receiver.id, purchase }, managerKey);

  const pair = generateKeyPairSync("ed25519"), install = randomUUID();
  let token = "";
  function signed(path, body) {
    const time = String(Math.floor(Date.now() / 1000));
    const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const message = [install, "POST", path, time, digest].join("\n");
    return request(path, body, token, 200, { "X-Install": install, "X-Time": time,
      "X-Signature": sign(null, Buffer.from(message), pair.privateKey).toString("base64") });
  }
  const device = await signed("/v1/device-registration", { host: "交接测试电脑", os: "macos", userLabel: "employee", version: "test",
    publicKey: Buffer.from(pair.publicKey.export({ format: "jwk" }).x, "base64url").toString("base64") });
  await admin(`devices/${device.deviceId}/edit`, { label: "交接测试电脑", os: "macos", personId: leaving.id }, managerKey);
  token = await passwordSession(body => signed("/v1/employee/identity", body),
    {...leaving, no: "WORK-LEAVING"});
  const reportedAt = new Date(Date.now() + 20).toISOString();
  await signed("/v1/device-sync", { opID: randomUUID(), reports: [["codex", shared], ["claude", solo]].map(([tool, login]) => ({
    tool, login, status: "signed_in", eventID: randomUUID(), observedAt: reportedAt, confirmedAt: reportedAt,
  })) });
  const self = await request("/v1/me/accounts", undefined, employeeKey);
  assert.deepEqual(self.accounts.map((row) => row.login).sort(), [solo, shared].sort());
  assert.ok(self.accounts.every((row) => row.devices.includes("交接测试电脑")));
  assert.deepEqual((await request("/v1/me/accounts", undefined, receiverKey)).accounts.map((row) => row.login), [other]);
  const costs = (await admin("overview", undefined, managerKey)).costs;
  assert.ok(!costs.some(row => row.login === shared || row.login === other), "unposted subscriptions carry no cost");

  const savedMultiUser = await admin("accounts", { tool: tool("ChatGPT"), login: multiUser,
    mode: "individual", ownership: "personal" }, managerKey);
  await admin(`accounts/${savedMultiUser.id}/members`, {
    expected: [], members: [leaving.id, receiver.id],
  }, managerKey);

  const subscription = (await admin("accounts", undefined, managerKey)).records.find((item) => item.id === savedShared.id).subscription;
  const expense = await admin(`subscriptions/${subscription}/post`, { paidOn: today }, managerKey);
  const deposit = { operation: randomUUID(), amount: "100", currency: "CNY", bookedOn: today, note: "" };
  const wallet = await admin("wallet/deposits", deposit, managerKey);
  assert.deepEqual(await admin("wallet/deposits", deposit, managerKey), wallet);

  await admin(`people/${leaving.id}/offboard`, { left: today }, managerKey);
  await request("/v1/me/accounts", undefined, employeeKey, 401);
  const list = await admin(`people/${leaving.id}/checklist`, undefined, managerKey);
  assert.equal(list.filter((row) => row.kind === "logout").length, 2);
  assert.ok(list.some((row) => row.kind === "release" && row.account === solo));
  const rotate = list.find((row) => row.kind === "rotate" && row.account === shared);
  const handover = list.find((row) => row.kind === "handover" && row.account === shared);
  assert.ok(rotate && handover);
  const pendingRotations = async () => (await admin("tasks", undefined, managerKey))
    .filter((row) => row.kind === "rotate" && row.reason.includes("离职验收员工") && !row.state);
  assert.deepEqual((await pendingRotations()).map((row) => row.label).sort(), [shared, multiUser].sort());
  await admin(`people/${leaving.id}/offboard`, { left: today }, managerKey);
  await admin(`people/${leaving.id}/checklist`, {}, managerKey);
  assert.equal((await admin(`people/${leaving.id}/checklist`, undefined, managerKey)).length, list.length);
  const rotations = await pendingRotations();
  assert.equal(rotations.length, 2);
  await admin(`people/${leaving.id}/checklist/${handover.id}`, { state: "done" }, managerKey, 400);
  await admin(`people/${leaving.id}/checklist/${handover.id}`, { state: "done", receiverId: receiver.id }, managerKey);
  const transferred = (await admin("accounts", undefined, managerKey)).records.find(row => row.id === savedShared.id);
  assert.equal(transferred.registrantId, leaving.id);
  assert.deepEqual(transferred.memberIds, [receiver.id]);
  assert.ok(!("manager" in transferred) && !("managerId" in transferred) && !("ownerId" in transferred));
  for (const task of rotations) {
    const state = task.accountId === savedShared.id ? "done" : "cancelled";
    await admin("tasks/resolve", { key: task.key, state, note: "不应写入改密待办" }, managerKey, 400);
    await admin("tasks/resolve", { key: task.key, state }, receiverKey, 403);
    await admin("tasks/resolve", { key: task.key, state }, managerKey);
    await admin("tasks/resolve", { key: task.key, state }, managerKey);
    await admin("tasks/resolve", { key: task.key, state: state === "done" ? "cancelled" : "done" }, managerKey, 409);
    const history = (await admin("tasks", undefined, managerKey)).find((row) => row.key === task.key);
    assert.equal(history.state, state);
    assert.ok(history.closedAt);
    assert.equal(history.assignee, "实名验收管理员");
  }
  assert.deepEqual(await pendingRotations(), []);
  assert.equal((await admin(`account-activity?accountId=${savedShared.id}`, undefined, managerKey)).passwordState, "password_updated");
  const retained = await admin(`account-activity?accountId=${savedMultiUser.id}`, undefined, managerKey);
  assert.equal(retained.passwordState, "password_retained");
  assert.equal(retained.events.filter((event) => event.kind === "password_retained").length, 1);
  const resolved = await admin(`people/${leaving.id}/checklist`, undefined, managerKey);
  assert.equal(resolved.find((row) => row.id === handover.id).receiver, "交接验收员工");
  assert.equal(resolved.find((row) => row.id === rotate.id).state, "done");
  await admin("export", undefined, receiverKey, 403);
  const snapshot = await admin("export", undefined, managerKey);
  assert.equal(snapshot.format, "team-ai-inventory-data");
  assert.ok(snapshot.tables.person.some((row) => row.id === receiver.id));
  assert.ok(snapshot.tables.wallet_entry.some((row) => row.id === expense.id));
  assert.equal(snapshot.tables.person_access, undefined);
  assert.ok(snapshot.tables.agent_install.every((row) => !("device_public_key" in row)));
  assert.ok(!JSON.stringify(snapshot).includes(managerKey));
  assert.equal(snapshot.tables.audit_event.filter((row) => row.action === "admin.wallet_deposit" && row.entity_key === String(wallet.id) && row.actor_person_id === manager.id).length, 1);
  assert.ok(snapshot.tables.audit_event.some((row) => row.action === "admin.post_subscription" && row.entity_key === String(expense.id) && row.actor_person_id === manager.id));
  await admin("operation-log", undefined, receiverKey, 403);
  const log = await admin("operation-log", undefined, managerKey);
  const pages = await admin("operation-log?page=1", undefined, managerKey);
  const hidden = /^(查看|查询|预览|检查|导出|登录管理台|退出管理台|登录员工端|退出员工端|同步客户端)/;
  assert.ok(pages.actions.every(action => !hidden.test(action)));
  assert.equal(pages.total, snapshot.tables.operation_log.length);
  assert.ok(snapshot.tables.operation_log.every(row => !hidden.test(row.action)));
  assert.ok(log.rows.some(row => row.action === "处理待办" && row.status === 200 && row.actor.includes("实名验收管理员")));
  assert.ok(log.rows.some(row => row.action === "处理待办" && row.status === 403 && row.actor.includes("交接验收员工")));
  assert.ok(log.rows.every(row => Object.keys(row).sort().join(",") === "action,actor,at,id,status,target"));
  await signed("/v1/device-sync", { probe: true, pollLogout: true });
  await signed("/v1/employee/identity", { action: "choices" });
  await admin("tasks", undefined, managerKey);
  assert.deepEqual(await admin("operation-log?page=1", undefined, managerKey), pages);
  assert.equal((await admin("operation-log?page=1&action=" + encodeURIComponent("查看待办"), undefined, managerKey)).total, 0);
  assert.ok(!JSON.stringify(snapshot.tables.operation_log).includes("不应写入改密待办"));
  console.log("PASS: business mutations retain actor and result; reads, polls and exports leave log counts and choices unchanged.");
  await admin(`people/${receiver.id}/access`, { role: "revoke" }, managerKey);
  await request("/v1/me/accounts", undefined, receiverKey, 401);
  console.log("PASS: named identity, own-account isolation, tool totals, offboarding checklist, revocation, financial audit and credential-free export.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
