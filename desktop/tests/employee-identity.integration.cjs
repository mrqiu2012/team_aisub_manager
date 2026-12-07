// Run with the disposable PostgreSQL server selected by scripts/test-sync.sh.
const { _electron: electron } = require("playwright-core");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const root = path.resolve(__dirname, "../..");
const base = process.env.TEAM_TEST_URL;
const adminKey = process.env.TEAM_TEST_ADMIN_KEY;
if (!base || !adminKey) throw Error("Use a disposable test service");
const temp = fs.mkdtempSync(path.join(root, ".local/employee-identity-"));
const apps = [];
const login = "employee-identity-fixture@example.test";
const unknown = "not-reported-fixture@example.test";
const id = randomUUID().slice(0, 8);
const password = "123456";
const nextPassword = "Next-" + randomUUID();
const noA = `IDENT-${id}-A`, noB = `IDENT-${id}-B`;
const nameA = "身份验收甲", nameB = "身份验收乙";

async function admin(endpoint, data) {
  const response = await fetch(base + "/v1/admin/" + endpoint, {
    method: data === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + adminKey, "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  assert.ok(response.ok, endpoint + " HTTP " + response.status + " " + (response.ok ? "" : await response.text()));
  return response.json();
}
async function open(id, record, isAdmin = false) {
  const profile = path.join(temp, id);
  fs.mkdirSync(profile);
  const loginFile = path.join(profile, "fixture-login");
  fs.writeFileSync(loginFile, record);
  const app = await electron.launch({
    args: [path.join(root, "desktop"), "--use-mock-keychain", ...(isAdmin ? ["--admin-workspace"] : [])],
    env: { ...process.env, TEAM_USER_DATA: profile, TEAM_SERVER_URL: base, TEAM_LOCAL_ADMIN_URL: base, HOME: profile,
      PATH: temp + path.delimiter + process.env.PATH, EMPLOYEE_FIXTURE_LOGIN: loginFile },
  });
  apps.push(app);
  const page = await app.firstWindow();
  page.setDefaultTimeout(18000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  return { page, loginFile, errors };
}
const button = (page, name) => page.getByRole("button", { name, exact: true });
async function checkLoginLayout(page) {
  const group = page.locator("main > .login-group");
  await group.waitFor();
  const layout = await group.evaluate(element => {
    const group = element.getBoundingClientRect();
    const main = element.parentElement.getBoundingClientRect();
    const panel = element.querySelector(".login");
    const title = element.querySelector("h1");
    const action = panel.querySelector(":scope > button").getBoundingClientRect();
    const style = getComputedStyle(panel);
    return {
      offsetX: group.left + group.width / 2 - (main.left + main.width / 2),
      offsetY: group.top + group.height / 2 - (main.top + main.height / 2),
      width: group.width,
      alignment: getComputedStyle(title).textAlign,
      padding: style.paddingInline,
      gap: style.rowGap,
      actionWidth: action.width,
      expectedActionWidth: panel.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
    };
  });
  assert.ok(Math.abs(layout.offsetX) < 1 && Math.abs(layout.offsetY) < 1);
  assert.equal(layout.alignment, "center");
  assert.ok(Math.abs(layout.actionWidth - layout.expectedActionWidth) < 1);
  return { width: layout.width, padding: layout.padding, gap: layout.gap };
}
async function choose(page, no, name) {
  const dropdown = page.getByRole("combobox", { name: "员工", exact: true });
  await dropdown.selectOption(no);
  assert.equal(await dropdown.locator("option:checked").textContent(), `${name} · ${no}`);
}
async function loginDefault(page) {
  const field = page.getByLabel("员工密码", { exact: true });
  assert.equal(await field.inputValue(), password);
  await page.getByText("默认密码 123456", { exact: true }).waitFor();
  await button(page, "登录员工端").click();
  await page.getByRole("heading", { name: "我的设备", exact: true }).waitFor();
}

(async () => {
  try {
    fs.writeFileSync(path.join(temp, "claude"), `#!${process.execPath}
const fs = require("fs"), file = process.env.EMPLOYEE_FIXTURE_LOGIN;
const auth = process.argv[2] === "auth";
if (auth && process.argv[3] === "logout") fs.writeFileSync(file, "");
else if (auth) {
  const login = fs.readFileSync(file, "utf8");
  console.log(JSON.stringify({loggedIn: !!login, email: login, subscriptionType:"pro"}));
} else console.log("2.1.0");
`, { mode: 0o700 });
    fs.writeFileSync(path.join(temp, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
    const a = await admin("people", { no: noA, name: nameA, joined: today });
    const b = await admin("people", { no: noB, name: nameB, joined: today });
    const catalog = await admin("accounts");
    const tool = catalog.tools.find(row => row.name === "Claude Code").id;
    await admin("accounts", { tool, login, ownership: "company", mode: "individual", manager: a.id });

    const manager = await open("admin", "", true);
    const adminLayout = await checkLoginLayout(manager.page);
    await manager.page.getByLabel("管理员密码").fill(process.env.TEAM_ADMIN_PASSWORD || "123456");
    await button(manager.page, "登录管理台").click();
    await manager.page.getByRole("heading", { name: "工作台", exact: true }).waitFor();

    const first = await open("first", login);
    const page = first.page;
    await page.getByRole("heading", { name: "确认员工身份", exact: true }).waitFor();
    assert.equal(await page.getByRole("combobox", { name: "员工", exact: true }).count(), 1);
    assert.equal(await page.getByLabel("员工密码", { exact: true }).isDisabled(), true);
    assert.equal(await button(page, "查找员工").count(), 0);
    assert.deepEqual(await checkLoginLayout(page), adminLayout);
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await page.setViewportSize({ width: 780, height: 620 });
    await checkLoginLayout(page);
    await page.setViewportSize(viewport);
    assert.deepEqual(await page.getByRole("navigation").getByRole("button").allTextContents(), ["我的设备", "我的账号", "个人信息"]);
    await page.waitForFunction(async () => (await window.team.state()).reports.some(row => row.login));
    assert.ok(!(await admin("inventory")).some(row => row.Login === login));

    await choose(page, noA, nameA);
    await page.getByText("默认密码 123456", { exact: true }).waitFor();
    assert.equal(await page.getByText(/测试员工/).count(), 0);
    assert.equal(await page.locator('input[type="password"]').count(), 1);
    assert.equal(await button(page, "申请开通").count(), 0);
    assert.deepEqual(await checkLoginLayout(page), adminLayout);
    await loginDefault(page);

    const card = page.locator("article.report").filter({ hasText: "Claude" });
    await card.locator(".address").filter({ hasText: login }).waitFor();
    await button(card, "上报账号").waitFor();
    assert.ok(!(await admin("inventory")).some(row => row.Login === login));
    assert.equal(await button(card, "确认领用").count(), 0);
    assert.equal(await page.getByText(/本机尚未分配/).count(), 0);
    assert.equal(await page.locator(".devicebanner").getByRole("button").count(), 0);
    await button(card, "上报账号").click();
    await card.getByText("已分配 · 已同步", { exact: true }).waitFor();
    const confirmed = (await admin("inventory")).find(row => row.Login === login && row.ConfirmedAt && !row.PriorCustody);
    assert.ok(confirmed && confirmed.EmployeeNo === noA);
    await button(page, "我的账号").click();
    await page.getByRole("table", { name: "本人账号列表" }).getByText(login, { exact: true }).waitFor();

    const second = await open("second", unknown);
    await second.page.getByRole("heading", { name: "确认员工身份", exact: true }).waitFor();
    await choose(second.page, noA, nameA);
    await second.page.getByLabel("员工密码").fill(nextPassword);
    await choose(second.page, noB, nameB);
    assert.equal(await second.page.getByLabel("员工密码", { exact: true }).inputValue(), password);
    await choose(second.page, noA, nameA);
    await second.page.getByLabel("员工密码").fill(nextPassword);
    await button(second.page, "登录员工端").click();
    await second.page.getByRole("alert").filter({ hasText: "工号或密码错误" }).waitFor();
    await second.page.getByLabel("员工密码").fill(password);
    await button(second.page, "登录员工端").click();
    await second.page.getByRole("table", { name: "其他领用设备" }).waitFor();
    await button(second.page, "我的账号").click();
    await second.page.getByRole("table", { name: "本人账号列表" }).getByText(login, { exact: true }).waitFor();
    assert.ok(!(await admin("inventory")).some(row => row.Login === unknown));
    await button(second.page, "我的设备").click();
    const newCard = second.page.locator("article.report").filter({ hasText: unknown });
    await button(newCard, "确认领用").click();
    await newCard.getByText("领用已确认", { exact: true }).waitFor();
    assert.ok((await admin("inventory")).some(row => row.Login === unknown && row.EmployeeNo === noA));
    assert.deepEqual((await admin("accounts")).records.find(row => row.login === unknown).memberIds, [a.id]);
    await button(second.page, "我的账号").click();
    await second.page.getByRole("table", { name: "本人账号列表" }).getByText(login, { exact: true }).waitFor();
    await second.page.getByRole("table", { name: "本人账号列表" }).getByText(unknown, { exact: true }).waitFor();
    const lateLogin = "employee-late-assignment@example.test";
    fs.writeFileSync(second.loginFile, lateLogin);
    await button(second.page, "我的设备").click();
    await button(second.page, "重新检测并同步").click();
    const lateCard = second.page.locator("article.report").filter({ hasText: lateLogin });
    await button(lateCard, "确认领用").waitFor();
    assert.ok(!(await admin("inventory")).some(row => row.Login === lateLogin));
    await admin("accounts", { tool, login: lateLogin, ownership: "company", mode: "individual", manager: a.id });
    await lateCard.getByText("已分配 · 已同步", { exact: true }).waitFor();
    assert.equal(await button(lateCard, "确认领用").count(), 0);

    await button(page, "个人信息").click();
    await button(page, "更换员工身份").click();
    await choose(page, noB, nameB);
    await loginDefault(page);
    await page.getByText("本机需管理员核对领用关系", { exact: false }).waitFor();
    assert.equal(await card.locator(".address").filter({ hasText: login }).count(), 0);
    assert.equal(await button(card, "退出账号").count(), 0);
    await button(page, "我的账号").click();
    await page.getByText("暂无已分配的本人账号", { exact: true }).waitFor();
    await button(page, "我的设备").click();

    const device = Number(confirmed.DeviceID);
    const preview = await admin(`devices/${device}/handover`);
    await admin(`devices/${device}/handover`, {
      custodyId: preview.custodyId, personId: b.id, loginAction: "keep", expectedLogins: preview.logins,
    });
    await card.getByText("已分配 · 已同步", { exact: true }).waitFor();
    assert.equal(await button(card, "确认领用").count(), 0);
    let inventory = await admin("inventory");
    assert.ok(inventory.some(row => row.EmployeeNo === noA && row.Login === login && row.ConfirmedAt && row.PriorCustody));
    assert.ok(inventory.some(row => row.EmployeeNo === noB && row.Login === login && row.ConfirmedAt && !row.PriorCustody));

    await button(card, "退出账号").click();
    await page.getByRole("dialog", { name: "退出本机账号？" }).getByRole("button", { name: "确认退出" }).click();
    await card.getByText("未登录", { exact: true }).waitFor();
    await page.waitForFunction(async () => (await window.team.state()).pending === 0);
    assert.equal(fs.readFileSync(first.loginFile, "utf8"), "");
    inventory = await admin("inventory");
    assert.ok(inventory.some(row => row.EmployeeNo === noB && row.Status === "signed_out" && !row.PriorCustody));

    const adminPage = manager.page;
    await button(adminPage.getByRole("navigation"), "账号管理").click();
    await adminPage.getByLabel("搜索账号").fill(login);
    const accountRow = adminPage.getByRole("table", { name: "账号列表" }).getByRole("row").filter({ hasText: login });
    await button(accountRow, "详情").click();
    await adminPage.getByRole("tab", { name: "使用人", exact: true }).click();
    const members = adminPage.getByRole("table", { name: "使用人名单" });
    await button(members, "移除 " + nameB).waitFor();
    await button(adminPage, "添加使用人").click();
    await adminPage.getByLabel("选择员工", { exact: true }).selectOption(String(a.id));
    await button(members, "移除 " + nameA).waitFor();
    await button(members, "移除 " + nameB).waitFor();
    assert.equal(await adminPage.getByRole("dialog").count(), 0);
    assert.deepEqual((await admin("accounts")).records.find(row => row.login === login).memberIds, [a.id, b.id]);

    for (const client of [first, second]) {
      fs.writeFileSync(client.loginFile, login);
      await button(client.page, "重新检测并同步").click();
      await client.page.locator("article.report").filter({ hasText: login })
        .getByText("已分配 · 已同步", { exact: true }).waitFor();
    }
    const third = await open("third", login);
    await choose(third.page, noA, nameA);
    await loginDefault(third.page);
    const thirdCard = third.page.locator("article.report").filter({ hasText: login });
    await button(thirdCard, "上报账号").click();
    await thirdCard.getByText("已分配 · 已同步", { exact: true }).waitFor();
    const logins = (await admin("inventory")).filter(row => row.Login === login && row.ConfirmedAt && !row.InactiveBinding);
    assert.equal(new Set(logins.map(row => row.DeviceID)).size, 3);
    assert.deepEqual(logins.map(row => row.EmployeeNo).sort(), [noA, noA, noB]);
    await adminPage.getByRole("tab", { name: "设备使用", exact: true }).click();
    const devices = adminPage.getByRole("tabpanel", { name: "设备使用", exact: true });
    const metrics = adminPage.getByRole("group", { name: "账号使用统计", exact: true });
    await metrics.locator(".accountidentitymetric").filter({ hasText: "使用人数" }).getByText("2", { exact: true }).waitFor();
    await metrics.locator(".accountidentitymetric").filter({ hasText: "使用设备" }).getByText("3", { exact: true }).waitFor();
    assert.equal(await adminPage.getByText("已确认入口", { exact: true }).count(), 0);
    assert.equal(await devices.getByText("使用人数", { exact: true }).count(), 0);
    await devices.getByRole("heading", { name: "设备使用记录", exact: true }).waitFor();
    await adminPage.getByRole("tab", { name: "使用人", exact: true }).click();
    assert.deepEqual(await metrics.locator("dd").allTextContents(), ["2", "3"]);
    await admin(`people/${b.id}/offboard`, { left: today });
    assert.ok((await admin(`people/${b.id}/checklist`)).some(row => row.kind === "rotate" && row.account === login));
    assert.deepEqual([...manager.errors, ...first.errors, ...second.errors, ...third.errors], []);
    console.log("PASS: adding employees directly to an existing account, shared login from three devices, and shared-account offboarding.");
    console.log("PASS: visible default employee password, wrong password rejected, login on a second device, automatic reporting for an assigned account, manual reporting for an unassigned account, late assignment, handover history and local logout.");
  } finally {
    for (const app of apps.reverse()) await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
