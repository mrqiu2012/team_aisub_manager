const assert = require("node:assert/strict");
const { passwordSession } = require("./employee-auth-fixture.cjs");
const { createHash, generateKeyPairSync, randomUUID, sign } = require("node:crypto");
const base = process.env.TEAM_TEST_URL;
const key = process.env.TEAM_TEST_ADMIN_KEY;
assert.match(base || "", /^http:\/\/127\.0\.0\.1:\d+$/);
assert.ok(key);
const adminHeaders = { Authorization: `Bearer ${key}` };
async function request(path, body, expected = 200, headers = adminHeaders) {
  const response = await fetch(base + path, body === undefined ? { headers } : {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const reply = await response.json();
  assert.equal(response.status, expected, `${path}: ${JSON.stringify(reply)}`);
  return reply;
}
const admin = (path, body, expected) => request(`/v1/admin/${path}`, body, expected);
const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());

(async () => {
  const tool = (await admin("accounts")).tools.find((tool) => tool.name === "Codex CLI").id;
  const person = await admin("people", { no: "ACTIVITY-QA", name: "日志验收员工", joined: today });
  const login = "activity@example.org";
  const purchase = { plan: "ChatGPT Plus", price: "20", currency: "CNY", funding: "company",
    cycle: 1, seats: 1, purchasedOn: today, autoRenew: true };
  const config = { tool, login, mode: "individual", ownership: "company", manager: person.id, method: "邮箱" };
  const custom = { ...purchase, plan: "自定义测试套餐" };
  const wrongProvider = { ...purchase, plan: "Claude Pro" };
  await admin("accounts", { ...config, purchase: custom }, 400);
  await admin("subscriptions", { tool, mode: config.mode, operation: randomUUID(), purchase: wrongProvider }, 400);
  const account = await admin("accounts", { ...config, purchase });
  const subscription = (await admin("accounts")).records.find((row) => row.id === account.id).subscription;
  await admin(`accounts/${account.id}/edit`, { ...config, currentSubscription: subscription, purchase: wrongProvider }, 400);
  await admin(`subscriptions/${subscription}/edit`, { tool, mode: config.mode, purchase: custom }, 400);
  assert.equal((await admin("subscriptions")).find((row) => row.id === subscription).plan, "ChatGPT Plus");
  const timeline = `account-activity?accountId=${account.id}`;
  const record = `accounts/${account.id}/activity`;
  await request(`/v1/admin/${timeline}`, undefined, 401, {});
  await request(`/v1/admin/${record}`, {}, 401, {});
  assert.ok((await admin(timeline)).events.some((row) => row.kind === "created"));

  const when = new Date();
  const pending = { operation: randomUUID(), kind: "password_pending", occurredAt: new Date(when - 1000).toISOString(), performedBy: person.id };
  const updated = { ...pending, operation: randomUUID(), kind: "password_updated", occurredAt: when.toISOString() };
  await admin(record, { ...pending, password: "synthetic-field-must-be-rejected" }, 400);
  await admin(record, pending);
  assert.equal((await admin(timeline)).passwordState, "password_pending");
  const firstWrite = await admin(record, updated);
  assert.deepEqual(await admin(record, updated), firstWrite);
  await admin(record, { ...updated, performedBy: 0 }, 409);
  let logs = await admin(timeline);
  const firstEvent = await admin(timeline + "&limit=1");
  const lastEvent = await admin(timeline + "&limit=1&offset=" + (logs.total - 1));
  assert.equal(logs.total, logs.events.length);
  assert.equal(firstEvent.total, lastEvent.total);
  assert.equal(firstEvent.events[0].key, logs.events[0].key);
  assert.equal(lastEvent.events[0].key, logs.events.at(-1).key);
  assert.equal(lastEvent.more, false);
  const beyondLast = await admin(timeline + "&limit=1&offset=" + logs.total);
  assert.deepEqual(beyondLast.events, []);
  assert.equal(beyondLast.total, logs.total);
  assert.equal(logs.passwordState, "password_updated");
  assert.equal(logs.events.filter((row) => row.kind === "password_updated").length, 1);
  assert.equal(logs.events.find((row) => row.kind === "password_updated").person, "日志验收员工");

  const pair = generateKeyPairSync("ed25519"), install = randomUUID();
  let token = "";
  function signed(path, body) {
    const time = String(Math.floor(Date.now() / 1000));
    const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const message = [install, "POST", path, time, digest].join("\n");
    return request(path, body, 200, {
      "X-Install": install, "X-Time": time,
      ...(token ? { Authorization: "Bearer " + token } : {}), "X-Signature": sign(null, Buffer.from(message), pair.privateKey).toString("base64"),
    });
  }
  const installResult = await signed("/v1/device-registration", {
    host: "日志验收电脑", os: "macos", userLabel: "testuser", version: "0.1.0",
    publicKey: Buffer.from(pair.publicKey.export({ format: "jwk" }).x, "base64url").toString("base64"),
  });
  await admin(`devices/${installResult.deviceId}/edit`, { label: "日志验收电脑", os: "macos", personId: person.id });
  await admin(record, { ...updated, operation: randomUUID(), kind: "manual_login", surface: "web", deviceId: installResult.deviceId });
  await admin(record, { ...updated, operation: randomUUID(), kind: "manual_logout", surface: "web", deviceId: installResult.deviceId });
  token = await passwordSession(body => signed("/v1/employee/identity", body),
    {...person, no: "ACTIVITY-QA"});
  const instant = Date.now();
  const entries = [
    ["signed_in", login], ["signed_in", login], ["unavailable", ""], ["signed_out", ""],
    ["signed_in", login], ["signed_in", "activity-other@example.org"],
  ];
  const reports = entries.map(([status, login], i) => ({
    tool: "codex", eventID: randomUUID(), status, login, observedAt: new Date(instant + i + 10).toISOString(),
    confirmedAt: i < 2 ? new Date(instant + 10).toISOString() : undefined,
  }));
  const batch = { opID: randomUUID(), reports };
  await signed("/v1/device-sync", batch);
  await signed("/v1/device-sync", batch);
  await admin(`subscriptions/${subscription}/renewal`, { status: "off" });
  await admin(`subscriptions/${subscription}/post`, { paidOn: today });
  await new Promise((resolve) => setTimeout(resolve, 25));
  const renamed = "activity-renamed@example.org";
  await admin(`accounts/${account.id}/edit`, { ...config, login: renamed, currentSubscription: subscription });
  await admin("accounts/retire", { id: account.id, login: renamed, provider: "OpenAI" });
  logs = await admin(timeline);
  const counts = (kind) => logs.events.filter((row) => row.kind === kind).length;
  assert.deepEqual([counts("detected_login"), counts("detected_logout"), counts("detected_switch"), counts("confirmed_use")], [2, 1, 1, 1]);
  for (const kind of ["manual_login", "manual_logout", "created", "edited", "retired", "subscription_linked", "subscription_released", "subscription_posted", "renewal_off"]) {
    assert.equal(counts(kind), 1, kind);
  }
  assert.deepEqual(logs.events.find((row) => row.kind === "edited").fields, ["账号标识"]);
  const signIn = logs.events.find((row) => row.kind === "detected_login");
  assert.deepEqual([signIn.person, signIn.device, signIn.tool, signIn.surface], ["日志验收员工", "日志验收电脑", "Codex CLI", "cli"]);
  const other = await admin("account-activity?accountId=0&provider=OpenAI&login=activity-other%40example.org");
  assert.deepEqual(other.events.map((row) => row.kind), ["detected_login"]);
  const target = { id: account.id, login: renamed, provider: "OpenAI" };
  await request("/v1/admin/accounts/reactivate", target, 401, {});
  const replacement = await admin("accounts", { ...config, login: renamed.toUpperCase() });
  await admin("accounts/reactivate", target, 409);
  await admin("accounts/retire", { ...target, id: replacement.id });
  assert.deepEqual(await Promise.all([admin("accounts/reactivate", target), admin("accounts/reactivate", target)]), [account, account]);
  const resumed = (await admin("accounts")).records.find((row) => row.id === account.id);
  assert.equal(resumed.login, renamed);
  assert.equal(resumed.subscription, null);
  const prior = (await admin(`subscriptions?accountId=${account.id}`)).find((row) => row.id === subscription);
  assert.deepEqual(prior.previousAccounts, [renamed]);
  logs = await admin(timeline);
  for (const kind of ["reactivated", "retired", "subscription_released", "subscription_posted"]) {
    assert.equal(counts(kind), 1, kind);
  }
  assert.deepEqual([counts("detected_login"), counts("detected_logout"), counts("detected_switch"), counts("confirmed_use")], [2, 1, 1, 1]);

  const detected = await admin("accounts/retire", { id: 0, login: "activity-other@example.org", provider: "OpenAI" });
  await admin("accounts/reactivate", { ...detected, login: "activity-other@example.org", provider: "OpenAI" });
  const restoredDetected = (await admin("accounts")).records.find((row) => row.id === detected.id);
  assert.equal(restoredDetected.toolId, tool);
  assert.deepEqual((await admin(`account-activity?accountId=${detected.id}`)).events.map((row) => row.kind).sort(),
    ["detected_login", "reactivated", "retired"]);

  const lateAccount = await admin("accounts", { tool, login: "late-billing@example.org", mode: "individual", ownership: "company" });
  const lateSubscription = await admin("subscriptions", { tool, mode: "individual", operation: randomUUID(), purchase });
  const payment = await admin(`subscriptions/${lateSubscription.id}/post`, { paidOn: today });
  const paymentEntry = async () => (await admin("wallet")).entries.find((row) => row.id === payment.id);
  const originalEntry = await paymentEntry();
  assert.deepEqual(originalEntry.accounts, []);
  await admin(`subscriptions/${lateSubscription.id}/attach`, { accountId: lateAccount.id });
  const linkedEntry = await paymentEntry();
  assert.deepEqual(linkedEntry.accounts, ["late-billing@example.org"]);
  assert.deepEqual(linkedEntry.seats, [{ number: 1, accountId: lateAccount.id, login: "late-billing@example.org", sharedLogin: false, people: [] }]);
  const cost = (await admin("overview?month=" + today.slice(0,7))).costs.find(row => row.entryId === payment.id);
  assert.equal(cost.login, "late-billing@example.org");
  assert.equal(linkedEntry.id, originalEntry.id);
  assert.equal(linkedEntry.amount, originalEntry.amount);
  assert.equal(linkedEntry.bookedOn, originalEntry.bookedOn);
  const lateLogs = await admin(`account-activity?accountId=${lateAccount.id}`);
  assert.equal(lateLogs.events.filter((row) => row.kind === "subscription_posted").length, 1);
  await admin("accounts/retire", { id: lateAccount.id, provider: "OpenAI", login: "late-billing@example.org" });
  const successor = await admin("accounts", { tool, login: "next-seat@example.org", mode: "individual", ownership: "company" });
  await admin(`subscriptions/${lateSubscription.id}/attach`, { accountId: successor.id });
  assert.deepEqual((await paymentEntry()).accounts, ["late-billing@example.org"]);
  assert.ok(!(await admin(`account-activity?accountId=${successor.id}`)).events.some(row => row.kind === "subscription_posted"));
  console.log("PASS: late account association links the original payment, survives seat reassignment, and reaches the account timeline and cost report.");

  console.log("PASS: account lifecycle, repeated scans, real state transitions, manual records, password states, account rename and retirement, subscription history, retry and administrator scope.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
