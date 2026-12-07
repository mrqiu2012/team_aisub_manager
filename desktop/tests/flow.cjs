// Runs against an explicitly chosen test server using deterministic CLI responses.
const { _electron: electron } = require("playwright-core");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { randomUUID } = require("node:crypto");
const { displayPlanName } = require("../build/subscriptionPlans.js");
const { productProviders } = require("../build/inventory.js");
const root = path.resolve(__dirname, "../..");
const base = process.env.TEAM_TEST_URL;
const adminKey = process.env.TEAM_TEST_ADMIN_KEY;
if (!base || !adminKey)
  throw Error("Set TEAM_TEST_URL and TEAM_TEST_ADMIN_KEY");
const workspace = fs.mkdtempSync(path.join(root, ".local/ui-"));
const id = "QA-" + randomUUID().slice(0, 8);
const detectedLogin = "flow-codex@example.test";
const assignedLogin = "flow-claude@example.test";
const claudeLoginFile = path.join(workspace, "claude-login");
fs.writeFileSync(claudeLoginFile, "");
fs.writeFileSync(path.join(workspace, "codex"), `#!${process.execPath}
if (process.argv[2] === "--version") console.log("codex 1.0.0");
if (process.argv[2] === "app-server") require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id } = JSON.parse(line);
  if (id) console.log(JSON.stringify({ id, result: id === 1 ? {} : { account: { email: ${JSON.stringify(detectedLogin)}, planType: "pro" } } }));
});
`, { mode: 0o700 });
fs.writeFileSync(path.join(workspace, "claude"), `#!${process.execPath}
const login = require("node:fs").readFileSync(${JSON.stringify(claudeLoginFile)}, "utf8");
if (process.argv[2] === "--version") console.log("2.1.0");
else console.log(JSON.stringify({ loggedIn: !!login, email: login, subscriptionType: "pro" }));
`, { mode: 0o700 });
fs.writeFileSync(path.join(workspace, "grok"), "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o700 });
async function checkOverviewLayout(page, wide) {
  const provider = page.locator(".providerpanel");
  await provider.waitFor();
  await page.waitForFunction(() => {
    const pie = document.querySelector(".providerpie");
    const svg = pie?.querySelector("svg");
    return svg && Math.abs(svg.getBoundingClientRect().width - pie.clientWidth) < 1;
  });
  const left = await provider.boundingBox();
  const pieChart = provider.locator(".providerpie svg");
  await pieChart.locator("path").first().waitFor({ state: "attached" });
  const pie = await pieChart.boundingBox();
  const bars = provider.getByRole("list", { name: "各服务商账号数及占比柱状图" });
  const legend = await bars.boundingBox();
  assert.ok(pie.width >= 136);
  assert.ok(wide ? legend.y >= pie.y + pie.height : legend.x >= pie.x + pie.width);
  const rows = await bars.locator("li").evaluateAll((items) =>
    items.map((item) => ({
      count: parseInt(item.querySelector(".providercaption > span:nth-child(3)").textContent, 10),
      color: item.querySelector(".piedot").style.backgroundColor,
    })),
  );
  const providerNames = await bars.locator(".providerbrand strong").allTextContents();
  const pieLabels = await pieChart.locator("text").allTextContents();
  assert.deepEqual(pieLabels.sort(), providerNames.sort());
  assert.equal(await pieChart.locator('polyline, path[fill="none"][stroke]').count(), providerNames.length);
  assert.ok(await pieChart.locator("text").evaluateAll((labels) =>
    labels.every((label) => {
      const bounds = label.getBoundingClientRect();
      const chart = label.ownerSVGElement.getBoundingClientRect();
      return bounds.left >= chart.left - 1 && bounds.right <= chart.right + 1 &&
        bounds.top >= chart.top - 1 && bounds.bottom <= chart.bottom + 1;
    }),
  ));
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  assert.ok(total > 0);
  const providerPlot = provider.locator(".rankcanvas svg");
  const barWidths = await providerPlot.locator("path").evaluateAll((paths) =>
    paths.map((path) => ({
      color: getComputedStyle(path).fill,
      width: path.getBBox().width,
    })),
  );
  const plotWidth = (await providerPlot.boundingBox()).width;
  for (const row of rows) {
    const bar = barWidths.find(({ color }) => color === row.color);
    assert.ok(bar && Math.abs(bar.width - plotWidth * row.count / total) < 1);
  }
  const cost = page.locator(".costpanel");
  const tokens = page.locator(".tokenpanel");
  if (!(await cost.getByText("该月无订阅支出").count())) await cost.locator(".rankcanvas svg path[fill='#ce8743']").first().waitFor({ state: "attached" });
  await tokens.locator(".rankcanvas svg path[fill='#8a70b5']").first().waitFor({ state: "attached" });
  const middle = await cost.boundingBox();
  const right = await tokens.boundingBox();
  const controls = await page.locator(".charttoolbar").boundingBox();
  assert.ok(controls.y + controls.height <= left.y);
  assert.ok(middle.y === right.y && middle.x + middle.width < right.x);
  if (wide) {
    assert.ok(left.y === middle.y && left.x + left.width < middle.x);
  } else {
    assert.ok(left.y + left.height < middle.y && left.x === middle.x);
  }
  assert.equal(await page.getByRole("region", { name: "3 天内到期" }).count(), 0);
  for (const card of [provider, cost, tokens]) {
    assert.ok(await card.evaluate((el) => el.scrollWidth <= el.clientWidth));
  }
}
async function launch(name, server = base) {
  const profile = path.join(workspace, name);
  fs.mkdirSync(profile, { recursive: true });
  return electron.launch({
    executablePath: process.env.TEAM_TEST_APP || undefined,
    args: process.env.TEAM_TEST_APP
      ? ["--use-mock-keychain", ...(name === "admin" ? ["--admin-workspace"] : [])]
      : [path.join(root, "desktop"), "--use-mock-keychain", ...(name === "admin" ? ["--admin-workspace"] : [])],
    env: {
      ...process.env,
      HOME: profile,
      PATH: workspace + path.delimiter + process.env.PATH,
      TEAM_USER_DATA: profile,
      TEAM_SERVER_URL: server,
      TEAM_LOCAL_ADMIN_URL: base,
    },
    timeout: 25000,
  });
}
(async () => {
  let manager, employee;
  const errors = [];
  const capture = async (page, name) => {
    if (!process.env.TEAM_TEST_CAPTURE) return;
    const dir = path.join(root, ".local/design-qa");
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, name + ".png") });
  };
  function monitor(page) {
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
  }
  let lostResponse = false,
    replayed = false,
    allowReplay = false;
  async function loginEmployee(page, employeeNo = id) {
    await page.getByRole("heading", { name: "确认员工身份", exact: true }).waitFor();
    await page.getByLabel("员工", { exact: true }).selectOption(employeeNo);
    assert.equal(await page.getByLabel("员工密码", { exact: true }).inputValue(), "123456");
    await page.getByRole("button", { name: "登录员工端", exact: true }).click();
    await page.getByRole("heading", { name: "我的设备", exact: true }).waitFor();
  }
  const proxy = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = { "content-type": "application/json" };
      for (const k of ["x-install", "x-time", "x-signature", "authorization"])
        if (req.headers[k]) headers[k] = req.headers[k];
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const outbox = req.url === "/v1/device-sync" && body &&
        JSON.parse(body).reports?.length && !headers.authorization;
      const upstream = await fetch(base + req.url, {
        method: req.method,
        body,
        headers,
      });
      const data = await upstream.text();
      if (outbox && upstream.ok) {
        if (!allowReplay) {
          lostResponse = true;
          res.writeHead(503);
          res.end("{}");
          return;
        }
        if (JSON.parse(data).status === "duplicate") replayed = true;
      }
      res.writeHead(upstream.status, { "content-type": "application/json" });
      res.end(data);
    } catch {
      res.writeHead(502);
      res.end("{}");
    }
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const employeeURL = "http://127.0.0.1:" + proxy.address().port;
  try {
    manager = await launch("admin");
    const admin = await manager.firstWindow();
    assert.equal(await admin.evaluate(() => window.team.inventory().then(() => false, () => true)), true);
    await admin.getByLabel("管理员密码").fill("incorrect-password");
    await admin.getByRole("button", { name: "登录管理台" }).click();
    await admin.getByRole("alert").filter({ hasText: "管理员密码错误" }).waitFor();
    await admin.getByLabel("管理员密码").fill(process.env.TEAM_ADMIN_PASSWORD || "123456");
    await admin.getByRole("button", { name: "登录管理台" }).click();
    monitor(admin);
    await admin.getByRole("heading", { name: "工作台", exact: true }).waitFor();
    assert.equal(await admin.getByRole("button", { name: "绑定邀请", exact: true }).count(), 0);
    await admin.evaluate(async (no) => await window.team.savePerson(0,{
      no,name:"首版验收",job:"",joined:new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai"}).format(new Date()),
    }),id);
    const navigation=admin.getByRole("navigation");
    await navigation.getByRole("button",{name:"设备管理",exact:true}).click();
    const deviceTable = admin.getByRole("table", { name: "设备列表" });
    await admin.getByLabel("搜索设备").waitFor();
    employee = await launch("employee", employeeURL);
    let emp = await employee.firstWindow();
    monitor(emp);
    await loginEmployee(emp);
    const employeeNavigation = emp.getByRole("navigation", { name: "主导航" });
    assert.deepEqual(await employeeNavigation.getByRole("button").allTextContents(), ["我的设备", "我的账号", "个人信息"]);
    assert.equal(await emp.getByLabel("设备邀请码").count(),0);
    assert.equal(await emp.getByLabel("服务地址").count(),0);
    await emp.getByText("本机账号检测").waitFor();
    await emp.locator("article.report").nth(1).waitFor();
    assert.equal(await emp.getByText("同步队列", { exact: true }).count(), 0);
    assert.equal(await emp.getByRole("region", { name: "本人账号台账", exact: true }).count(), 0);
    await emp.getByRole("status").filter({ hasText: "等待同步" }).waitFor();
    const pending = await emp.evaluate(() => window.team.state());
    assert.equal(pending.pending, 1);
    const autoDevice = deviceTable.getByRole("row").filter({ hasText: pending.host });
    assert.ok(pending.reports.some(row => row.login === detectedLogin));
    assert.ok(!(await admin.evaluate(() => window.team.inventory())).some(row => row.Login === detectedLogin));
    await navigation.getByRole("button",{name:"工作台",exact:true}).click();
    await employee.close();
    assert.equal(lostResponse, true);
    allowReplay = true;
    employee = await launch("employee", employeeURL);
    emp = await employee.firstWindow();
    let recovered;
    const deadline = Date.now() + 30000;
    do {
      await new Promise((resolve) => setTimeout(resolve, 200));
      recovered = await emp.evaluate(() => window.team.state());
    } while (
      (!replayed ||
        !recovered.lastSync ||
        recovered.pending ||
        recovered.busy) &&
      Date.now() < deadline
    );
    assert.equal(recovered.pending, 0, recovered.issue);
    assert.ok(recovered.lastSync);
    assert.ok(replayed);
    monitor(emp);
    const automaticReports=await admin.evaluate(async (host)=>
      (await window.team.inventory()).filter((row)=>row.Host===host),recovered.host);
    assert.ok(automaticReports.some(row => row.Tool === "Claude Code" && row.Status === "signed_out"));
    assert.ok(automaticReports.every(row => !row.Login));
    assert.ok(automaticReports.every((row)=>row.EmployeeNo===""));
    await navigation.getByRole("button",{name:"设备管理",exact:true}).click();
    await admin.getByLabel("搜索设备").fill(recovered.host);
    await deviceTable.getByRole("columnheader", { name: "登录账号" }).waitFor();
    await autoDevice.getByText("未分配",{exact:true}).waitFor();
    assert.equal(await autoDevice.getByRole("button", { name: detectedLogin, exact: true }).count(), 0);
    assert.equal(await emp.getByRole("button", { name: /本机登记|本机订阅日期|补充订阅日期/ }).count(), 0);
    assert.equal(await emp.evaluate(() => typeof window.team.saveLocalSubscriptionDates), "undefined");
    await assert.rejects(
      emp.evaluate(() => window.team.editAccount(1, {})),
      /请先登录管理员/,
    );
    await assert.rejects(
      emp.evaluate(() => window.team.editSubscription(1, {})),
      /请先登录管理员/,
    );
    console.log("PASS: employee client has no local registration and requires admin login for edits.");
    await autoDevice.getByRole("button",{name:"编辑",exact:true}).click();
    await admin.getByLabel("领用人").selectOption({label:"首版验收 · "+id});
    await admin.getByRole("button",{name:"保存设备",exact:true}).click();
    await admin.getByRole("heading",{name:"设备归属",exact:true}).waitFor();
    await admin.evaluate(async ({ no, login }) => {
      const catalog = await window.team.accountCatalog();
      await window.team.createAccount({
        login, tool: catalog.tools.find(row => row.name === "Claude").id, ownership: "company",
        mode: "individual", manager: catalog.people.find(person => person.no === no).id,
      });
    }, { no: id, login: assignedLogin });
    await navigation.getByRole("button",{name:"设备管理",exact:true}).click();
    await admin.getByLabel("搜索设备").fill(recovered.host);
    fs.writeFileSync(claudeLoginFile, assignedLogin);
    await emp.locator("article.report").filter({ hasText: assignedLogin }).getByText("已分配 · 已同步", { exact: true }).waitFor({ timeout: 45000 });
    await autoDevice.getByRole("button", { name: assignedLogin, exact: true }).waitFor({ timeout: 10000 });
    console.log("PASS: first employee sign-in, automatic detection and assigned-account upload appear in the open admin device list.");
    await navigation.getByRole("button",{name:"工作台",exact:true}).click();
    const reportCards = emp.locator("article.report");
    await reportCards.nth(1).waitFor();
    for (const width of [780, 920, 1160]) {
      await emp.setViewportSize({ width, height: 760 });
      const layouts = await reportCards.evaluateAll((cards) =>
        cards.map((card) => ({
          fits: card.scrollWidth <= card.clientWidth,
          columns: [...card.querySelectorAll(":scope > div")].map((cell) => {
            const box = cell.getBoundingClientRect();
            return [box.x, box.width, box.y - card.getBoundingClientRect().top];
          }),
        })),
      );
      assert.equal(layouts[0].columns.length, 6);
      for (const layout of layouts) {
        assert.ok(layout.fits, `Report card overflows at ${width}px`);
        assert.deepEqual(
          layout.columns.map(cell => cell.slice(0, 2)),
          layouts[0].columns.map(cell => cell.slice(0, 2)),
          `Report columns at ${width}px`,
        );
        const [tool, status, account, remaining, plan, action] = layout.columns;
        assert.equal(tool[2], status[2]);
        assert.equal(tool[2], remaining[2]);
        assert.equal(tool[2], action[2]);
        assert.equal(account[2], plan[2]);
        if (width === 780) assert.ok(account[2] > tool[2], "Account details need a second row at minimum width");
        if (width === 1160) {
          assert.equal(account[2], tool[2]);
          assert.ok(account[0] + account[1] <= remaining[0] && remaining[0] + remaining[1] <= plan[0]);
        }
      }
    }
    const confirmable = recovered.reports.find(r => r.login === detectedLogin);
    assert.ok(confirmable);
    if (confirmable) {
      await emp.locator(".devicebanner").getByText(/首版验收/).waitFor();
      await emp.waitForFunction(async (oldEvent) => {
        const s = await window.team.state();
        return s.name === "首版验收" && !s.busy && s.pending === 0 &&
          s.reports.some((r) => r.eventID !== oldEvent && r.status === "signed_in" && !r.confirmedAt);
      }, confirmable.eventID);
      const signedInCard = reportCards.filter({ hasText: confirmable.login });
      const unfinishedDates = signedInCard.locator(".reportdates");
      await unfinishedDates.getByText("未登记", { exact: true }).first().waitFor();
      assert.deepEqual(await unfinishedDates.locator("dt").allTextContents(), ["订阅时间", "到期时间"]);
      assert.deepEqual(await unfinishedDates.locator("dd").allTextContents(), ["未登记", "未登记"]);
      await signedInCard.locator(".reportremaining").getByText("—", { exact: true }).waitFor();
      await emp
        .locator("article.report")
        .filter({ hasText: confirmable.login })
        .first()
        .getByRole("button", { name: "确认领用", exact: true })
        .click();
      await emp.getByText("领用已确认", { exact: true }).first().waitFor();
      const confirmation = (await emp.evaluate(() => window.team.state())).reports.find(row => row.login === confirmable.login).confirmedAt;
      await emp.getByRole("button", { name: "重新检测并同步" }).click();
      await emp.waitForFunction(async ({ login, confirmation, oldEvent }) => {
        const s = await window.team.state();
        return (
          !s.busy &&
          s.pending === 0 &&
          s.reports.some((r) => r.login === login && r.confirmedAt === confirmation && r.eventID !== oldEvent)
        );
      }, { login: confirmable.login, confirmation, oldEvent: confirmable.eventID });
      assert.equal(await signedInCard.getByRole("button", { name: "确认领用", exact: true }).count(), 0);
      await emp.getByRole("button", { name: "重新检测并同步" }).waitFor();
    }
    await capture(emp, "employee");
    const state = await emp.evaluate(() => window.team.state());
    assert.equal(state.pending, 0);
    assert.ok(state.lastSync);
    await admin.getByRole("button", { name: "刷新", exact: true }).click();
    assert.equal(await admin.getByText("最近设备上报").count(), 0);
    const rows = (await admin.evaluate(() => window.team.inventory())).filter(
      (r) => r.EmployeeNo === id && ["Codex CLI", "Claude Code"].includes(r.Tool),
    );
    assert.equal(rows.length, 2);
    for (const record of state.reports.filter(row => row.tool === "codex" || row.tool === "claude")) {
      const row = rows.find(
        (r) =>
          r.Tool === (record.tool === "codex" ? "Codex CLI" : "Claude Code"),
      );
      assert.equal(row.Login || "", record.login);
      assert.equal(row.Plan || "", record.plan);
      assert.equal(row.Status, record.status);
      assert.ok(row.ObservedAt && row.LastSync);
      console.log(
        row.Tool,
        row.Status,
        "email present:",
        !!row.Login,
        "plan:",
        row.Plan || "—",
      );
    }
    const summary = admin.getByRole("region", { name: "工作台关键指标" });
    await summary.waitFor();
    assert.deepEqual(await summary.getByRole("heading").allTextContents(), [
      "AI 账号总数",
      "AI 服务商",
      "本月订阅成本",
      "本月 Token 消耗",
    ]);
    const tokenViews = admin.getByRole("group", { name: "Token 统计维度" });
    const costViews = admin.getByRole("group", { name: "成本统计维度" });
    const dimensions = ["按人员", "按厂商", "按产品", "按账号"];
    for (const controls of [costViews, tokenViews]) {
      assert.deepEqual(await controls.getByRole("button").allTextContents(), dimensions);
      assert.equal(await controls.getByRole("button", { name: "按厂商", exact: true }).getAttribute("aria-pressed"), "true");
    }
    const tokenRows = admin.getByRole("list", { name: "Token 分布" });
    const { usage, officialUsage } = await admin.evaluate(() => window.team.overview());
    const expectedProviders = new Set(usage.map((row) => row.provider || "未归属厂商"));
    const productNames = { OpenAI: "ChatGPT", Anthropic: "Claude", Google: "Gemini", Cursor: "Grok Build" };
    const expectedProducts = new Set(usage.map((row) => productNames[row.provider] || row.provider || "未归属产品"));
    for (const dimension of dimensions) {
      await tokenViews.getByRole("button", { name: dimension, exact: true }).click();
      if (dimension === "按人员") {
        await tokenRows.getByText("首版验收", { exact: true }).waitFor();
      } else if (dimension === "按厂商") {
        for (const name of expectedProviders) {
          await tokenRows.getByText(name, { exact: true }).waitFor();
        }
      } else if (dimension === "按产品") {
        for (const name of expectedProducts) {
          await tokenRows.getByText(name, { exact: true }).waitFor();
        }
        assert.equal(await tokenRows.getByText("Codex CLI", { exact: true }).count(), 0);
        assert.equal(await tokenRows.getByText("Claude Code", { exact: true }).count(), 0);
      } else {
        await tokenRows.getByText("sample@example.org", { exact: true }).waitFor();
        assert.equal(await tokenRows.getByText("未归属账号", { exact: true }).count(), 0);
        for (const row of officialUsage ?? []) {
          const account = tokenRows.getByRole("listitem").filter({ hasText: row.login });
          assert.equal(await account.count(), 1);
          await account.getByText(BigInt(row.tokens).toLocaleString("zh-CN"), { exact: true }).waitFor();
        }
        assert.equal(await admin.locator(".tokenpanel").getByText(/官方账号用量|其他账号 · 本机采集|截至/).count(), 0);
      }
      // Read both totals from the same render. The local CLI can keep reporting new usage.
      const { values, total } = await tokenRows.evaluate((list) => {
        const overview = list.closest(".overview");
        const card = [...overview.querySelectorAll(".summarycard")].find(
          (entry) => entry.querySelector("h2").textContent === "本月 Token 消耗",
        );
        return {
          values: [...list.querySelectorAll(".barcaption b")].map((entry) => entry.textContent),
          total: card.querySelector("strong").textContent,
        };
      });
      const parse = (text) => BigInt(text.replace(/[^0-9]/g, "") || "0");
      const shown = values.reduce((n, text) => n + parse(text), 0n);
      if (dimension !== "按账号") assert.equal(shown, parse(total), dimension);
    }
    if (!(await admin.evaluate(() => window.team.overview())).costs.length) {
      for (const name of ["按人员", "按厂商", "按产品", "按账号"]) {
        await costViews.getByRole("button", { name, exact: true }).click();
        await admin.locator(".costpanel").getByText("该月无订阅支出", {exact:true}).waitFor();
      }
    }
    await checkOverviewLayout(admin, true);
    await capture(admin, "dashboard");
    await admin.setViewportSize({ width: 1060, height: 650 });
    await checkOverviewLayout(admin, true);
    await admin.getByRole("button", { name: "查看用量", exact: true }).click();
    await admin.getByRole("heading", { name: "Token 用量", exact: true }).waitFor();
    const usageTabs = admin.getByRole("tablist", { name: "Token 用量视图" });
    const boardTab = usageTabs.getByRole("tab", { name: "数据看板", exact: true });
    const detailsTab = usageTabs.getByRole("tab", { name: "明细", exact: true });
    const usageDetails = admin.getByRole("table", { name: "Token 用量明细" });
    assert.equal(await boardTab.getAttribute("aria-selected"), "true");
    assert.equal(await usageDetails.count(), 0);
    assert.equal(await admin.getByRole("button", { name: "本月", exact: true }).getAttribute("aria-pressed"), "true");
    assert.equal(await admin.getByRole("button", { name: /^按(日|周|月)$/ }).count(), 0);
    const usageRanking = admin.getByRole("list", { name: "Token 用量排名" });
    const rankingDimension = admin.getByLabel("排名维度", { exact: true });
    await rankingDimension.getByRole("button", { name: "按产品", exact: true }).click();
    await usageRanking.getByRole("button", { name: "ChatGPT", exact: true }).click();
    const productFilter = admin.getByLabel("产品", { exact: true });
    assert.match(await productFilter.locator("option:checked").textContent(), /^ChatGPT/);
    await productFilter.selectOption("");
    await rankingDimension.getByRole("button", { name: "按账号", exact: true }).click();
    await usageRanking.getByRole("button", { name: "sample@example.org", exact: true }).click();
    await detailsTab.click();
    await usageDetails.getByText("sample@example.org", { exact: true }).waitFor();
    assert.equal(await usageRanking.count(), 0);
    assert.equal(await usageDetails.locator("tbody tr").count(), 1);
    assert.equal(await admin.getByLabel("明细时段", { exact: true }).count(), 0);
    await usageDetails.getByText("20", { exact: true }).waitFor();
    await detailsTab.press("ArrowLeft");
    assert.equal(await boardTab.getAttribute("aria-selected"), "true");
    await usageRanking.getByRole("button", { name: "sample@example.org", exact: true }).waitFor();
    await detailsTab.click();
    await usageDetails.getByText("20", { exact: true }).waitFor();
    await admin.setViewportSize({ width: 780, height: 650 });
    assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await capture(admin, "token-usage");
    await admin.getByRole("button", { name: "返回", exact: true }).click();
    await admin.setViewportSize({ width: 1060, height: 650 });
    console.log("PASS: Electron Token report separates dashboard and details, preserves filters and supports keyboard tabs and narrow layout.");
    await admin
      .getByRole("navigation")
      .getByRole("button", { name: "人员管理", exact: true })
      .click();
    await admin.getByLabel("搜索姓名或工号").fill(id);
    await admin.getByRole("table", { name: "人员列表" }).getByRole("row").filter({ hasText: id }).getByRole("button", { name: "详情", exact: true }).click();
    const personTabs = admin.getByRole("tablist", { name: "人员详情", exact: true });
    const personTab = name => personTabs.getByRole("tab", { name, exact: true });
    await personTab("基本信息").waitFor();
    assert.deepEqual(await personTabs.getByRole("tab").allTextContents(), ["基本信息", "设备", "账号", "使用记录"]);
    assert.equal(await personTab("基本信息").getAttribute("aria-selected"), "true");
    await personTab("基本信息").press("ArrowRight");
    await admin
      .getByRole("heading", { name: "使用设备", exact: true })
      .waitFor();
    await capture(admin, "person");
    await admin
      .locator("button.item")
      .filter({ hasText: state.host })
      .first()
      .click();
    await admin.getByRole("heading", { name: "设备归属" }).waitFor();
    await capture(admin, "device");
    if (confirmable) {
      assert.ok(rows.find((r) => r.Login === confirmable.login).ConfirmedAt);
      await admin
        .getByRole("button", { name: confirmable.login, exact: true })
        .first()
        .click();
      await admin.getByRole("tablist", { name: "账号详情" }).waitFor();
      assert.deepEqual(await admin.getByRole("tablist", { name: "账号详情" }).getByRole("tab").allTextContents(),
        ["基本信息", "订阅", "使用人", "设备使用", "Token 用量", "账号日志"]);
      await admin.getByRole("tab", { name: "设备使用", exact: true }).click();
      await admin.getByRole("heading", { name: "设备使用记录" }).waitFor();
      assert.ok(rows.some(row => row.Login === confirmable.login && row.ConfirmedAt));
      await capture(admin, "account");
      await admin.getByRole("button", { name: "返回", exact: true }).click();
      await admin.getByRole("heading", { name: "设备归属" }).waitFor();
    }
    await admin.getByRole("button", { name: "返回", exact: true }).click();
    await admin.getByRole("tabpanel", { name: "设备", exact: true }).getByRole("heading", { name: "使用设备" }).waitFor();
    await admin.getByRole("button", { name: "返回", exact: true }).click();
    assert.equal(await admin.getByLabel("搜索姓名或工号").inputValue(), id);
    await admin.setViewportSize({ width: 780, height: 580 });
    for (const [menu, section] of [["人员管理", "人员"], ["设备管理", "设备"], ["账号管理", "账号"], ["工作台", "工作台"]]) {
      await admin
        .getByRole("navigation")
        .getByRole("button", { name: menu, exact: true })
        .click();
      await admin
        .getByRole("heading", { name: section, exact: true })
        .waitFor();
      assert.ok(
        await admin.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
        section + " overflows window",
      );
      if (section === "工作台") await checkOverviewLayout(admin, false);
      if (section === "账号") {
        const list = admin.getByRole("table", { name: "账号列表" });
        await list.waitFor();
        assert.deepEqual(await list.getByRole("columnheader").allTextContents(),
          ["登录账号", "服务商", "当前套餐", "本期价格", "订阅时间", "到期时间", "登录设备", "使用人", "使用人数", "账号状态", "操作"]);
        await admin.getByRole("region", { name: "账号列表滚动区域" }).hover();
        await admin.mouse.wheel(320, 0);
        await admin.waitForFunction(() => document.querySelector(".accountlist").scrollLeft > 0);
        const horizontal = await list.evaluate((table) => {
          const container = table.parentElement;
          const fixed = table.tHead.rows[0].cells[0];
          const start = fixed.getBoundingClientRect().left;
          container.scrollLeft = container.scrollWidth;
          const result = {
            offset: container.scrollLeft,
            fixed: fixed.getBoundingClientRect().left,
            start,
            last: table.getBoundingClientRect().right,
            edge: container.getBoundingClientRect().right,
          };
          container.scrollLeft = 0;
          return result;
        });
        assert.ok(horizontal.offset > 0);
        assert.ok(Math.abs(horizontal.fixed - horizontal.start) < 1);
        assert.ok(horizontal.last <= horizontal.edge);
        assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        if (confirmable) {
          await admin.getByLabel("搜索账号").fill(state.host);
          const detected = list.getByRole("row").filter({ hasText: confirmable.login });
          await detected.getByRole("cell", { name: state.host, exact: true }).waitFor();
          await detected.getByRole("cell", { name: "首版验收", exact: true }).waitFor();
          if (confirmable.plan) {
            await detected.getByText(displayPlanName(productProviders[confirmable.tool], confirmable.plan), { exact: true }).waitFor();
          }
          const fields = await detected.locator("td").allTextContents();
          assert.deepEqual(fields.slice(3, 6), ["—", "—", "—"]);
          assert.equal(fields[8], "1");
        }
      }
    }
    await admin
      .getByRole("navigation")
      .getByRole("button", { name: "账号管理", exact: true })
      .click();
    await admin.getByRole("button", { name: "录入账号", exact: true }).click();
    const vendorField = admin.getByLabel("厂商", { exact: true });
    const productField = admin.getByLabel("产品", { exact: true });
    assert.equal(await productField.isEditable(), false);
    for (const [vendor, product] of Object.entries(productNames)) {
      await vendorField.selectOption(vendor);
      assert.equal(await productField.inputValue(), product);
    }
    await vendorField.selectOption("OpenAI");
    const manual = "manual." + id + "@example.org";
    await admin.getByLabel("登录账号").fill(manual);
    await admin.getByLabel("账号归属").selectOption("personal");
    await admin.getByLabel("当前使用人").selectOption({ label: "首版验收 · " + id });
    const basicFields = admin.locator("section").filter({
      has: admin.getByRole("heading", { name: "账号基本信息", exact: true }),
    });
    await basicFields.getByRole("heading", { name: "账号基本信息", exact: true }).waitFor();
    assert.equal(await admin.getByRole("region", { name: "使用设置" }).count(), 0);
    assert.equal(await admin.getByLabel("使用方式").count(), 0);
    assert.equal(await admin.getByLabel("套餐名称").count(), 0);
    await admin.getByRole("button", { name: "保存账号" }).click();
    await admin.getByRole("heading", { name: manual, exact: true }).waitFor();
    await admin.getByRole("tab", { name: "使用人", exact: true }).click();
    await admin.getByRole("button", { name: "使用设置", exact: true }).click();
    const usageSettings = admin.getByRole("dialog", { name: "使用设置" });
    await usageSettings.getByLabel("使用方式").selectOption("team_seats");
    await usageSettings.getByRole("button", { name: "保存使用方式", exact: true }).click();
    await usageSettings.waitFor({ state: "detached" });
    await admin.evaluate(async (no) => {
      const { people } = await window.team.directory();
      const person = people.find((item) => item.no === no);
      await window.team.saveDevice(0, {
        label: "备用笔记本", asset: "SPARE-" + no, os: "windows", personId: person.id,
      });
    }, id);
    await navigation.getByRole("button", { name: "人员管理", exact: true }).click();
    await admin.getByLabel("搜索姓名或工号").fill(id);
    const personTable = admin.getByRole("table", { name: "人员列表" });
    await personTable.getByRole("columnheader", { name: "关联账号" }).waitFor();
    const assignedPerson = personTable.getByRole("row").filter({ hasText: id });
    const deviceLink = assignedPerson.getByRole("button", { name: state.host, exact: true });
    const spareLink = assignedPerson.getByRole("button", { name: "备用笔记本", exact: true });
    await deviceLink.waitFor();
    await spareLink.waitFor();
    assert.notEqual((await deviceLink.boundingBox()).y, (await spareLink.boundingBox()).y);
    await spareLink.click();
    await admin.getByRole("heading", { name: "备用笔记本", exact: true }).waitFor();
    await admin.getByRole("button", { name: "返回", exact: true }).click();
    const manualLink = assignedPerson.getByRole("button", { name: manual, exact: true });
    await manualLink.waitFor();
    if (confirmable) {
      const observedLink = assignedPerson.getByRole("button", { name: confirmable.login, exact: true });
      await observedLink.waitFor();
      assert.notEqual((await observedLink.boundingBox()).y, (await manualLink.boundingBox()).y);
    }
    await manualLink.click();
    await admin.getByRole("heading", { name: manual, exact: true }).waitFor();
    await admin.getByRole("tab", { name: "订阅", exact: true }).click();
    await admin.getByRole("button", { name: "登记订阅", exact: true }).click();
    assert.equal(await admin.getByLabel("关联账号").locator("option:checked").textContent(), manual);
    assert.equal(await vendorField.inputValue(), "OpenAI");
    assert.equal(await vendorField.isDisabled(), true);
    assert.equal(await productField.inputValue(), "ChatGPT");
    assert.equal(await admin.getByLabel("使用方式", { exact: true }).count(), 0);
    const officialTiers = admin.getByLabel("套餐档位");
    for (const name of ["ChatGPT Pro 100", "ChatGPT Pro 200", "ChatGPT Pro 500"]) {
      await officialTiers.locator("option").filter({ hasText: name }).waitFor({ state: "attached" });
    }
    assert.equal(await officialTiers.locator("option").filter({ hasText: "Claude Max" }).count(), 0);
    await officialTiers.selectOption("ChatGPT Pro 200");
    await admin.getByText("官网参考价 USD 200/月", { exact: true }).waitFor();
    assert.equal(await admin.getByLabel("每期金额").inputValue(), "");
    assert.equal(await admin.getByLabel("套餐名称").count(), 0);
    assert.equal(await officialTiers.locator("option[value='']").isDisabled(), true);
    await officialTiers.selectOption("ChatGPT Business Standard");
    await admin.getByLabel("每期金额").fill("128.50");
    await admin.getByLabel("购买席位数").fill("2");
    await admin.getByLabel("购买方式").selectOption("personal");
    await admin
      .getByLabel("付款员工")
      .selectOption({ label: "首版验收 · " + id });
    await admin.getByLabel("是否报销").selectOption("employee_reimbursed");
    const expiry = admin.getByLabel("订阅到期日");
    const purchased = admin.getByLabel("购买日期");
    const cycle = admin.getByLabel("付款周期");
    assert.equal(await admin.getByLabel("下次扣款日").count(), 0);
    assert.equal(await expiry.isEditable(), false);
    assert.equal(await expiry.inputValue(), "");
    await purchased.fill("2027-01-31");
    assert.equal(await expiry.inputValue(), "2027-02-28");
    await purchased.fill("2028-01-31");
    assert.equal(await expiry.inputValue(), "2028-02-29");
    await cycle.selectOption("3");
    assert.equal(await expiry.inputValue(), "2028-04-30");
    await cycle.selectOption("6");
    assert.equal(await expiry.inputValue(), "2028-07-31");
    await purchased.fill("2028-02-29");
    await cycle.selectOption("12");
    assert.equal(await expiry.inputValue(), "2029-02-28");
    await purchased.fill("");
    assert.equal(await expiry.inputValue(), "");
    await cycle.selectOption("1");
    await purchased.fill("2027-05-01");
    await admin.getByRole("button", { name: "保存为未入账", exact: true }).click();
    await admin.getByRole("heading", { name: "ChatGPT Business Standard", exact: true }).waitFor();
    await admin.getByText("未入账", { exact: true }).waitFor();
    assert.equal((await admin.evaluate(() => window.team.wallet())).entries.length, 0);
    await admin
      .getByRole("navigation")
      .getByRole("button", { name: "账号管理", exact: true })
      .click();
    await admin.getByLabel("搜索账号").fill(manual);
    const accountList = admin.getByRole("table", { name: "账号列表" });
    const accountRow = accountList.getByRole("row").filter({ hasText: manual });
    await accountRow.getByRole("cell", { name: "已登记" }).waitFor();
    await accountRow.getByRole("cell", { name: "ChatGPT Business Standard", exact: true }).waitFor();
    await accountRow.getByText("CNY 128.50", { exact: true }).waitFor();
    await accountRow.getByText("每月 · 团队订阅", { exact: true }).waitFor();
    await accountRow.getByRole("cell", { name: "2027-05-01", exact: true }).waitFor();
    await accountRow.getByRole("cell", { name: "2027-06-01", exact: true }).waitFor();
    await accountRow.getByRole("cell", { name: "暂无登录设备" }).waitFor();
    await accountRow.getByRole("cell", { name: "首版验收", exact: true }).waitFor();
    assert.equal(await accountList.locator("tbody tr").count(), 1);
    assert.deepEqual(await accountRow.getByRole("cell").last().getByRole("button").allTextContents(), ["详情", "新增订阅", "停用"]);
    await accountRow.getByRole("button", { name: "详情", exact: true }).click();
    await admin
      .getByRole("heading", { name: "账号基本信息", exact: true })
      .waitFor();
    const detailTabs = admin.getByRole("tablist", { name: "账号详情" });
    assert.deepEqual(await detailTabs.getByRole("tab").allTextContents(),
      ["基本信息", "订阅", "使用人", "设备使用", "Token 用量", "账号日志"]);
    const tab = (name) => detailTabs.getByRole("tab", { name, exact: true });
    assert.equal(await tab("基本信息").getAttribute("aria-selected"), "true");
    assert.equal(await admin.getByRole("tabpanel", { name: "基本信息" }).getByText("使用方式", { exact: true }).count(), 0);
    await tab("使用人").click();
    await admin.getByRole("tabpanel", { name: "使用人" }).getByText("使用方式 · 团队席位", { exact: true }).waitFor();
    await tab("基本信息").click();
    await tab("基本信息").press("ArrowRight");
    await admin.getByRole("tabpanel", { name: "订阅", exact: true }).getByText("本期价格", { exact: true }).waitFor();
    assert.equal(await admin.getByRole("tabpanel").count(), 1);
    assert.equal(await tab("订阅").evaluate((element) => document.activeElement === element), true);
    await tab("订阅").press("End");
    await admin.getByRole("tabpanel", { name: "账号日志", exact: true }).waitFor();
    await tab("账号日志").press("ArrowLeft");
    const dailyUsage = admin.getByRole("table", { name: "每日 Token 用量" });
    await dailyUsage.getByText("未采集", { exact: true }).first().waitFor();
    const usageDates = () => dailyUsage.locator("tbody tr td:first-child").allTextContents();
    const firstPage = await usageDates();
    assert.equal(firstPage.length, 20);
    const dailyPagination = admin.getByRole("navigation", { name: "每日 Token 用量分页" });
    const previousDayPage = dailyPagination.getByRole("button", { name: "上一页", exact: true });
    const nextDayPage = dailyPagination.getByRole("button", { name: "下一页", exact: true });
    assert.equal(await previousDayPage.isDisabled(), true);
    await nextDayPage.click();
    await dailyPagination.locator('button[aria-current="page"][aria-label="第 2 页"]').waitFor();
    const secondPage = await usageDates();
    assert.equal(secondPage.length, 11);
    assert.equal(new Set([...firstPage, ...secondPage]).size, 31);
    assert.ok(firstPage[19] > secondPage[0]);
    assert.equal(await nextDayPage.isDisabled(), true);
    await previousDayPage.click();
    await dailyPagination.locator('button[aria-current="page"][aria-label="第 1 页"]').waitFor();
    assert.deepEqual(await usageDates(), firstPage);
    await tab("Token 用量").press("Home");
    await admin.getByRole("tabpanel", { name: "基本信息", exact: true }).waitFor();
    const accountViewport = admin.viewportSize();
    await admin.setViewportSize({ width: 780, height: 640 });
    assert.ok(await detailTabs.evaluate((list) => {
      const tops = [...list.querySelectorAll("button")].map((button) => button.getBoundingClientRect().top);
      return tops.every((top) => top === tops[0]) && document.documentElement.scrollWidth <= window.innerWidth;
    }));
    if (accountViewport) await admin.setViewportSize(accountViewport);
    await tab("账号日志").click();
    const catalog = await admin.evaluate(() => window.team.accountCatalog());
    const registered = catalog.records.find((a) => a.login === manual);
    const accountLog = admin.getByRole("region", { name: "账号日志", exact: true });
    const logTable = accountLog.getByRole("table", { name: "账号操作日志" });
    await logTable.getByText("创建账号", { exact: true }).waitFor();
    await logTable.getByText("关联订阅", { exact: true }).waitFor();
    const logDialog = admin.getByRole("dialog", { name: "登记账号事件" });
    for (const [kind, label] of [["password_pending", "待更新密码"], ["password_updated", "密码已更新"]]) {
      await accountLog.getByRole("button", { name: "登记事件", exact: true }).click();
      await logDialog.getByLabel("事件类型", { exact: true }).selectOption(kind);
      await logDialog.getByLabel("执行人员", { exact: true }).selectOption({ label: "首版验收 · " + id });
      assert.equal(await logDialog.locator('input[type="password"]').count(), 0);
      await logDialog.getByRole("button", { name: "保存日志", exact: true }).click();
      await logDialog.waitFor({ state: "detached" });
      await logTable.getByRole("row").filter({ hasText: label }).getByText("首版验收", { exact: true }).waitFor();
    }
    assert.equal(registered.plan, "ChatGPT Business Standard");
    assert.equal(Number(registered.price), 128.5);
    assert.equal(registered.funding, "employee_reimbursed");
    assert.equal(registered.payer, "首版验收");
    assert.equal(registered.expiry, "2027-06-01");
    const url = base + "/v1/admin/accounts";
    const makeAccount = (body, authorized = true) =>
      fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(authorized ? { Authorization: "Bearer " + adminKey } : {}),
        },
        body: JSON.stringify(body),
      });
    const body = {
      tool: catalog.tools.find((t) => t.name === "ChatGPT").id,
      login: manual.toUpperCase(),
      ownership: "unknown",
      mode: "individual",
    };
    assert.equal((await makeAccount(body, false)).status, 401);
    assert.equal((await makeAccount(body)).status, 409);
    assert.equal(
      (
        await makeAccount({
          ...body,
          login: "seat2@example.org",
          mode: "team_seats",
          existingSubscription: registered.subscription,
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await makeAccount({
          ...body,
          login: "over-capacity@example.org",
          mode: "team_seats",
          existingSubscription: registered.subscription,
        })
      ).status,
      409,
    );
    const after = await admin.evaluate(() => window.team.accountCatalog());
    assert.equal(
      after.records.filter((a) => a.subscription === registered.subscription)
        .length,
      2,
    );
    assert.ok(
      !after.records.some((a) => a.login === "over-capacity@example.org"),
    );
    console.log(
      "PASS: Electron manual entry, whole reimbursement, persisted searchable detail without reports, duplicate conflict, shared subscription capacity and rollback.",
    );
    const openAccountList = () => admin.getByRole("navigation")
      .getByRole("button", { name: "账号管理", exact: true }).click();
    const searchAccounts = admin.getByLabel("搜索账号");
    await openAccountList();
    await searchAccounts.fill(manual);
    await accountRow.getByRole("button", { name: "详情", exact: true }).click();
    await admin.getByRole("button", { name: "编辑账号", exact: true }).click();
    await admin.getByRole("heading", { name: "编辑账号", exact: true }).waitFor();
    assert.equal(await admin.getByLabel("使用方式").count(), 0);
    assert.equal(await vendorField.isDisabled(), true);
    assert.equal(await productField.inputValue(), "ChatGPT");
    assert.equal(await productField.isEditable(), false);
    assert.equal(await admin.getByLabel("登录账号").inputValue(), manual);
    assert.equal(await admin.getByLabel("每期金额").count(), 0);
    assert.equal(await admin.getByLabel("持有人").count(), 0);
    await admin.getByLabel("登录方式").selectOption("邮箱");
    await admin.getByRole("button", { name: "保存账号" }).click();
    await admin.getByRole("button", { name: "编辑账号", exact: true }).waitFor();
    await admin.getByRole("heading", { name: manual, exact: true }).waitFor();
    await tab("订阅").click();
    const accountSubscription = admin.getByRole("tabpanel", { name: "订阅", exact: true });
    await accountSubscription.getByText("入账状态", { exact: true }).waitFor();
    await accountSubscription.getByText("未入账", { exact: true }).waitFor();
    assert.equal(await accountSubscription.getByRole("button", { name: "查看订阅", exact: true }).count(), 0);
    assert.equal(await accountSubscription.getByRole("button", { name: "登记续费状态", exact: true }).count(), 0);
    const editSubscription = accountSubscription.getByRole("button", { name: "编辑订阅", exact: true });
    assert.equal(await editSubscription.getAttribute("class"), "secondary");
    await editSubscription.click();
    assert.equal(await admin.getByLabel("使用方式", { exact: true }).count(), 0);
    assert.equal(await admin.getByLabel("购买席位数").inputValue(), "2");
    assert.equal(await vendorField.isDisabled(), true);
    assert.equal(await productField.isEditable(), false);
    assert.equal(await admin.getByLabel("每期金额").inputValue(), "128.50");
    await admin.getByLabel("套餐档位").selectOption("ChatGPT Business Premium");
    await admin.getByLabel("每期金额").fill("158.75");
    await admin.getByLabel("购买日期").fill("2027-06-15");
    assert.equal(await admin.getByLabel("订阅到期日").inputValue(), "2027-07-15");
    await admin.getByRole("button", { name: "保存订阅" }).click();
    await admin.getByRole("heading", { name: "ChatGPT Business Premium", exact: true }).waitFor();
    await admin.getByText("2027-07-15", { exact: true }).waitFor();
    const edited = await admin.evaluate(() => window.team.accountCatalog());
    const changed = edited.records.filter((row) => row.subscription === registered.subscription);
    assert.equal(changed.length, 2);
    assert.equal(changed.find((row) => row.login === manual).id, registered.id);
    for (const row of changed) {
      assert.equal(Number(row.price), 158.75);
      assert.equal(row.plan, "ChatGPT Business Premium");
      assert.equal(row.expiry, "2027-07-15");
    }
    const financeNav = navigation.getByRole("button", { name: "财务流水", exact: true });
    const historicalDeposit = await admin.evaluate(() => window.team.depositWallet({
      operation: crypto.randomUUID(),
      amount: "500",
      currency: "CNY",
      bookedOn: new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date()),
      note: "历史充值验收",
    }));
    await financeNav.click();
    const financeTab = (name) => admin.getByRole("tablist", { name: "财务视图" }).getByRole("tab", { name, exact: true });
    const financeCard = (name) => admin.getByRole("region", { name: "财务概览" })
      .locator(".summarycard").filter({ has: admin.getByRole("heading", { name, exact: true }) });
    assert.equal(await financeTab("数据看板").getAttribute("aria-selected"), "true");
    assert.equal(await admin.getByRole("group", { name: "财务时间粒度", exact: true }).count(), 0);
    await financeCard("期间实付").getByText("CNY 0.00", { exact: true }).waitFor();
    const expenseTrend = admin.getByRole("region", { name: "支出趋势", exact: true });
    await expenseTrend.getByText("该期间暂无实付支出", { exact: true }).waitFor();
    assert.deepEqual(await admin.getByRole("region", { name: "财务概览" }).getByRole("heading").allTextContents(), [
      "期间实付",
    ]);
    assert.equal(await admin.getByRole("button", { name: "登记充值", exact: true }).count(), 0);

    await navigation.getByRole("button", { name: "订阅记录", exact: true }).click();
    const subscriptionRow = admin.getByRole("table", { name: "订阅记录" }).getByRole("row").filter({ hasText: manual });
    await subscriptionRow.getByRole("button", { name: "查看详情", exact: true }).click();
    await admin.getByRole("heading", { name: "ChatGPT Business Premium", exact: true }).waitFor();
    const detailViewport = admin.viewportSize();
    for (const width of [1060, 780]) {
      await admin.setViewportSize({ width, height: 650 });
      const fields = await admin.locator(".subscriptiondetail dl").evaluate((list) => {
        const centerY = (box) => box.top + box.height / 2;
        return [...list.querySelectorAll("dt")].map((label) => {
          const value = label.nextElementSibling;
          return {
            label: label.textContent,
            valueLeft: value.getBoundingClientRect().left,
            offset: Math.abs(centerY(label.getBoundingClientRect()) -
              centerY((value.firstElementChild || value).getBoundingClientRect())),
          };
        });
      });
      assert.equal(new Set(fields.map((field) => field.valueLeft)).size, 1);
      for (const label of ["服务商", "购买价格", "自动续费"]) {
        assert.ok(fields.find((field) => field.label === label).offset <= 3, label);
      }
    }
    if (detailViewport) await admin.setViewportSize(detailViewport);
    await admin.getByRole("button", { name: "登记续费状态", exact: true }).click();
    const renewalStatus = admin.getByRole("dialog", { name: "登记续费状态" });
    await renewalStatus.getByLabel("自动续费").selectOption("off");
    await renewalStatus.getByRole("button", { name: "保存状态", exact: true }).click();
    await admin.getByText("已关闭", { exact: true }).waitFor();
    await openAccountList();
    await searchAccounts.fill(manual);
    await accountRow.getByRole("button", { name: "详情", exact: true }).click();
    await tab("订阅").click();
    await accountSubscription.getByText("已关闭", { exact: true }).waitFor();
    await accountSubscription.getByRole("button", { name: "入账", exact: true }).click();
    const booking = admin.getByRole("dialog", { name: "订阅入账" });
    const paidOn = await booking.getByLabel("实际付款日期").inputValue();
    await booking.getByRole("button", { name: "确认入账", exact: true }).click();
    await admin.getByText("已入账", { exact: true }).waitFor();
    const retries = await admin.evaluate(({ subscription, paidOn }) =>
      Promise.all([1, 2].map(() => window.team.postSubscription(subscription,
        { paidOn, reimbursedOn: paidOn, note: "" }))), { subscription: registered.subscription, paidOn });
    assert.equal(retries[0].id, retries[1].id);
    await navigation.getByRole("button", { name: "订阅记录", exact: true }).click();
    await subscriptionRow.getByText("已入账", { exact: true }).waitFor();
    assert.equal(await subscriptionRow.getByRole("button", { name: "查看流水", exact: true }).count(), 0);
    await capture(admin, "subscription-list-actions");
    await subscriptionRow.getByRole("button", { name: "查看详情", exact: true }).click();
    await admin.getByRole("heading", { name: "ChatGPT Business Premium", exact: true }).waitFor();
    assert.equal(await admin.getByRole("button", { name: "查看流水", exact: true }).count(), 0);
    await admin.getByRole("button", { name: "返回", exact: true }).click();
    await financeNav.click();
    await financeTab("明细").click();
    const financeTable = admin.getByRole("table", { name: "财务流水" });
    const chargeRow = financeTable.getByRole("row").filter({ hasText: manual });
    await chargeRow.getByRole("cell", { name: "CNY 158.75", exact: true }).waitFor();
    assert.equal(await financeTab("明细").getAttribute("aria-selected"), "true");
    assert.deepEqual(await financeTable.getByRole("columnheader").allTextContents(), [
      "入账日期", "类型", "订阅", "账号", "AI 厂商", "支出金额", "备注",
    ]);
    const accountLines = chargeRow.getByRole("cell").nth(3).locator("div");
    const postedAccounts = [manual, "seat2@example.org"];
    assert.deepEqual(await accountLines.allTextContents(), postedAccounts);
    assert.notEqual((await accountLines.nth(0).boundingBox()).y, (await accountLines.nth(1).boundingBox()).y);
    await chargeRow.getByRole("cell", { name: "OpenAI", exact: true }).waitFor();
    await chargeRow.getByRole("button", { name: "ChatGPT Business Premium", exact: true }).waitFor();
    assert.equal(await admin.getByRole("region", { name: "财务概览" }).count(), 0);
    await capture(admin, "finance-entry-details");
    const depositRow = financeTable.getByRole("row").filter({
      has: admin.getByRole("cell", { name: "充值", exact: true }),
    });
    await chargeRow.waitFor();
    assert.equal(await depositRow.count(), 0);
    assert.equal(await admin.getByRole("combobox", { name: "流水类型" }).getByRole("option", { name: "充值", exact: true }).count(), 0);
    await financeTab("数据看板").click();
    await financeCard("期间实付").getByText("CNY 158.75", { exact: true }).waitFor();
    const financeDates = admin.getByRole("group", { name: "财务日期范围" });
    await financeDates.getByRole("button", { name: "上月", exact: true }).click();
    await financeCard("期间实付").getByText("CNY 0.00", { exact: true }).waitFor();
    await financeDates.getByRole("button", { name: "全部日期", exact: true }).click();
    assert.equal(await financeTable.count(), 0);
    await expenseTrend.locator(".finance-trend svg path[fill='#bf7745']").first().click();
    assert.equal(await financeTab("明细").getAttribute("aria-selected"), "true");
    await chargeRow.waitFor();
    assert.equal(await financeTable.locator("tbody tr").count(), 1);
    assert.equal(await depositRow.count(), 0);
    await financeTab("数据看板").click();
    const rankDimensions = admin.getByRole("group", { name: "支出排名维度" });
    const checkFinanceRank = async (dimension, name, amount) => {
      await rankDimensions.getByRole("button", { name: dimension, exact: true }).click();
      const list = admin.getByRole("list", { name: dimension + "的支出排名" });
      const rank = list.getByRole("listitem").filter({
        has: admin.getByRole("button", { name, exact: true }),
      });
      await rank.getByText(amount, { exact: true }).waitFor();
      await rank.getByRole("button").click();
      assert.equal(await financeTab("明细").getAttribute("aria-selected"), "true");
      const filter = admin.getByRole("button", { name: "清除支出排名筛选" });
      assert.equal(await filter.textContent(), dimension + " · " + name + " ×");
      await admin.locator(".finance-rank-total").getByText(amount, { exact: true }).waitFor();
      return filter;
    };
    for (const [dimension, name, amount] of [
      ["按厂商", "OpenAI", "CNY 158.75"],
      ["按产品", "ChatGPT", "CNY 158.75"],
      ["按账号", "多账号共用", "CNY 158.75"],
      ["按人员", "共享费用", "CNY 158.75"],
    ]) {
      const filter = await checkFinanceRank(dimension, name, amount);
      assert.equal(await chargeRow.getByRole("cell").nth(5).textContent(), amount);
      assert.equal(await chargeRow.getByRole("cell").count(), 7);
      assert.equal(await financeTable.locator("tbody tr").count(), 1);
      assert.equal(await depositRow.count(), 0);
      await filter.click();
      await chargeRow.waitFor();
      assert.equal(await depositRow.count(), 0);
      await financeTab("数据看板").click();
      assert.equal(await rankDimensions.getByRole("button", { name: dimension, exact: true }).getAttribute("aria-pressed"), "true");
    }
    const ledger = await admin.evaluate(() => window.team.wallet());
    assert.equal(ledger.entries.length, 2);
    assert.equal(ledger.entries.find((row) => row.id === historicalDeposit.id).kind, "deposit");
    assert.equal(ledger.entries.filter((row) => row.subscriptionId === registered.subscription).length, 1);
    await openAccountList();
    await searchAccounts.fill(manual);
    await accountRow.getByRole("button", { name: "详情", exact: true }).click();
    await tab("订阅").click();
    await accountSubscription.getByText("已入账", { exact: true }).waitFor();
    assert.equal(await accountSubscription.getByRole("button", { name: "查看订阅", exact: true }).count(), 0);
    console.log("PASS: finance shows only expense metrics, supports trend and ranking drill-down, and excludes historical deposits from the UI while retaining them in the ledger.");

    await navigation.getByRole("button", { name: "订阅记录", exact: true }).click();
    await admin.getByRole("button", { name: "登记订阅", exact: true }).click();
    assert.equal(await admin.getByLabel("使用方式", { exact: true }).count(), 0);
    await vendorField.selectOption("OpenAI");
    await officialTiers.selectOption("ChatGPT Business Standard");
    await admin.getByLabel("购买席位数").waitFor();
    await officialTiers.selectOption("ChatGPT Plus");
    assert.equal(await admin.getByLabel("购买席位数").count(), 0);
    assert.equal(await productField.inputValue(), "ChatGPT");
    await vendorField.selectOption("Google");
    assert.equal(await productField.inputValue(), "Gemini");
    assert.equal(await officialTiers.inputValue(), "");
    await officialTiers.selectOption("Google AI Pro");
    await admin.getByRole("button", { name: "取消", exact: true }).click();
    console.log("PASS: vendor sets a single read-only product and changing vendor resets subscription plan choices.");

    const standalone = await admin.evaluate(async ({ paidOn, operation, depositOperation }) => {
      const catalog = await window.team.accountCatalog();
      const tool = catalog.tools.find((item) => item.name === "Gemini").id;
      const input = { operation, tool, accountId: 0, mode: "individual", purchase: {
        plan: "Google AI Pro", price:"70", currency:"USD", funding:"company",
        payer:0, cycle:1, seats:1, purchasedOn: paidOn, autoRenew: null,
      }};
      const saved = await window.team.createSubscription(input);
      const repeated = await window.team.createSubscription(input);
      const pending = (await window.team.subscriptions()).find((row) => row.id === saved.id);
      const account = await window.team.createAccount({
        tool, login:"finance-link@example.org", mode:"individual", ownership:"company",
        method:"", owner:0, manager:0, registeredBy:0, purchase:null, existingSubscription:0,
      });
      await window.team.attachSubscription(saved.id, account.id);
      const deposit = {operation:depositOperation, amount:"100", currency:"USD", bookedOn:paidOn, note:""};
      const deposits = await Promise.all([1,2].map(() => window.team.depositWallet(deposit)));
      const postings = await Promise.all([1,2].map(() => window.team.postSubscription(saved.id,
        {paidOn, reimbursedOn:"", note:""})));
      const own = await window.team.createSubscription({
        ...input, operation:crypto.randomUUID(), purchase:{ ...input.purchase, plan:"Google AI Plus",
          currency:"CNY", price:"30", funding:"employee_self", payer:catalog.people[0].id },
      });
      await window.team.postSubscription(own.id,{paidOn,reimbursedOn:"",note:""});
      return {saved,repeated,deposits,postings,pending,ledger:await window.team.wallet(),
        subscription:(await window.team.subscriptions()).find((row)=>row.id===saved.id)};
    }, {paidOn, operation:randomUUID(), depositOperation:randomUUID()});
    assert.equal(standalone.saved.id, standalone.repeated.id);
    assert.equal(standalone.pending.entryId, null);
    assert.deepEqual(standalone.pending.accounts, []);
    assert.deepEqual(standalone.subscription.accounts, ["finance-link@example.org"]);
    assert.equal(standalone.deposits[0].id, standalone.deposits[1].id);
    assert.equal(standalone.postings[0].id, standalone.postings[1].id);
    assert.equal(Number(standalone.ledger.balances.find((row)=>row.currency==="USD").balance),30);
    assert.equal(Number(standalone.ledger.balances.find((row)=>row.currency==="CNY").balance),341.25);
    const ownEntry = standalone.ledger.entries.find((row) => row.kind === "employee_self");
    assert.equal(Number(ownEntry.delta), 0);
    assert.deepEqual(ownEntry.accounts, []);
    assert.equal(ownEntry.provider, "Google");
    assert.equal(ownEntry.plan, "Google AI Plus");
    for (const route of ["wallet","subscriptions"]) {
      assert.equal((await fetch(base + "/v1/admin/" + route)).status,401);
    }
    console.log("PASS: standalone subscription and later linking, concurrent deposit/post retries, separate currencies and employee-funded entries.");

    await financeNav.click();
    await rankDimensions.getByRole("button", { name: "按厂商", exact: true }).click();
    const vendorRanking = admin.getByRole("list", { name: "按厂商的支出排名" });
    await vendorRanking.getByRole("button", { name: "OpenAI", exact: true }).waitFor();
    assert.equal(await vendorRanking.getByRole("button", { name: "Google", exact: true }).count(), 0);
    const financeCurrency = admin.getByRole("combobox", { name: "财务币种" });
    await financeCard("期间实付").getByText("CNY 158.75", { exact: true }).waitFor();
    await financeCurrency.selectOption("USD");
    await financeCard("期间实付").getByText("USD 70.00", { exact: true }).waitFor();
    await checkFinanceRank("按产品", "Gemini", "USD 70.00");
    await financeTable.getByText("finance-link@example.org", { exact: true }).waitFor();
    assert.equal(await financeTable.locator("tbody tr").count(), 1);
    await financeCurrency.selectOption("CNY");
    await admin.getByRole("combobox", { name: "流水类型" }).selectOption("employee_self");
    const ownExpense = financeTable.getByRole("row").filter({ hasText: "Google AI Plus" });
    await ownExpense.getByRole("cell", { name: "CNY 0.00", exact: true }).waitFor();
    assert.equal(await ownExpense.getByRole("cell", { name: "CNY 30.00", exact: true }).count(), 0);

    await openAccountList();
    await searchAccounts.fill(manual);
    const suspendFromList = accountRow.getByRole("button", { name: "停用", exact: true });
    const dialog = admin.getByRole("dialog", { name: "停用账号" });
    await suspendFromList.click();
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await accountRow.getByText("已登记", { exact: true }).waitFor();
    await suspendFromList.click();
    await dialog.getByRole("button", { name: "确认停用", exact: true }).click();
    await accountRow.getByText("已停用", { exact: true }).waitFor();
    assert.deepEqual(await accountRow.locator(".accountactions button").allTextContents(), ["详情", "启用"]);
    await accountRow.getByRole("button", { name: "详情", exact: true }).click();
    const suspend = admin.getByRole("button", { name: "停用账号", exact: true });
    await admin.getByText("停用日期", { exact: true }).waitFor();
    assert.equal(await suspend.count(), 0);
    assert.equal(await admin.getByRole("button", { name: "编辑账号", exact: true }).count(), 0);
    await admin.getByRole("heading", { name: manual, exact: true }).waitFor();
    await admin.getByText("停用日期", { exact: true }).waitFor();
    await tab("账号日志").click();
    await logTable.getByText("停用账号", { exact: true }).waitFor();
    await logTable.getByText("释放订阅席位", { exact: true }).waitFor();
    await logTable.getByText("密码已更新", { exact: true }).waitFor();
    await capture(admin, "account-activity-history");
    await tab("订阅").click();
    await accountSubscription.getByText("已入账", { exact: true }).waitFor();
    await accountSubscription.getByText("历史订阅", { exact: true }).waitFor();
    assert.deepEqual(await admin.evaluate(async (id) => (await window.team.subscriptions(id)).map(s => s.id), registered.id), [registered.subscription]);
    await admin.getByRole("button", { name: "返回", exact: true }).click();
    await accountRow.getByText("已停用", { exact: true }).waitFor();
    const remaining = await admin.evaluate(() => window.team.accountCatalog());
    assert.ok(!remaining.records.some((row) => row.id === registered.id));
    assert.equal(remaining.disabledRecords.find((row) => row.id === registered.id).subscription, registered.subscription);
    assert.equal(remaining.records.find((row) => row.login === "seat2@example.org").subscription, registered.subscription);
    const afterRetire = await admin.evaluate(() => window.team.subscriptions());
    assert.ok(afterRetire.find((row) => row.id === registered.subscription).previousAccounts.includes(manual));
    assert.equal((await makeAccount({ ...body, login: "reused-seat@example.org",
      mode: "team_seats", existingSubscription: registered.subscription })).status, 200);
    const historicalLedger = await admin.evaluate(() => window.team.wallet());
    assert.deepEqual(historicalLedger.entries.find((row) => row.subscriptionId === registered.subscription).accounts, postedAccounts);

    const enableFromList = accountRow.getByRole("button", { name: "启用", exact: true });
    const enableDialog = admin.getByRole("dialog", { name: "启用账号" });
    await enableFromList.click();
    await enableDialog.getByRole("button", { name: "取消", exact: true }).click();
    await accountRow.getByText("已停用", { exact: true }).waitFor();
    await enableFromList.click();
    await enableDialog.getByRole("button", { name: "确认启用", exact: true }).click();
    await accountRow.getByText("已登记", { exact: true }).waitFor();
    const restored = (await admin.evaluate(() => window.team.accountCatalog())).records.find((row) => row.login === manual);
    assert.equal(restored.id, registered.id);
    assert.equal(restored.subscription, null);
    await accountRow.getByRole("button", { name: "详情", exact: true }).click();
    const identity = admin.locator(".identity").filter({ has: admin.getByRole("heading", { name: manual, exact: true }) });
    const headerSuspend = identity.getByRole("button", { name: "停用账号", exact: true });
    await headerSuspend.waitFor();
    assert.equal(await admin.getByRole("tabpanel", { name: "基本信息" }).getByRole("button", { name: "停用账号", exact: true }).count(), 0);
    assert.ok((await headerSuspend.boundingBox()).x > (await identity.boundingBox()).x + (await identity.boundingBox()).width / 2);
    await tab("账号日志").click();
    await logTable.getByText("启用账号", { exact: true }).waitFor();
    await logTable.getByText("停用账号", { exact: true }).waitFor();
    await headerSuspend.click();
    await dialog.getByRole("button", { name: "确认停用", exact: true }).click();
    await identity.getByText(/已停用/).waitFor();
    await identity.getByRole("button", { name: "启用账号", exact: true }).click();
    await enableDialog.getByRole("button", { name: "确认启用", exact: true }).click();
    await headerSuspend.waitFor();
    await admin.getByRole("button", { name: "返回", exact: true }).click();
    await accountRow.getByText("已登记", { exact: true }).waitFor();

    if (confirmable) {
      await searchAccounts.fill(confirmable.login);
      const detected = accountList.getByRole("row").filter({ hasText: confirmable.login });
      await detected.getByRole("button", { name: "详情", exact: true }).click();
      await admin.getByRole("button", { name: "编辑账号", exact: true }).click();
      await admin.getByRole("heading", { name: "编辑账号", exact: true }).waitFor();
      assert.equal(await admin.getByLabel("登录账号").inputValue(), confirmable.login);
      await admin.getByRole("button", { name: "取消", exact: true }).click();
      await suspend.click();
      await dialog.getByRole("button", { name: "确认停用", exact: true }).click();
      await admin.getByText("停用日期", { exact: true }).waitFor();
      await admin.getByRole("button", { name: "返回", exact: true }).click();
      await detected.getByText("已停用", { exact: true }).waitFor();
      await detected.getByText("历史设备", { exact: true }).waitFor();
      const retained = await admin.evaluate(() => window.team.inventory());
      assert.ok(retained.some((row) => row.Login === confirmable.login && row.AccountRetired && row.Status === "signed_in"));
      await admin.getByRole("button", { name: "刷新登记", exact: true }).click();
      await detected.getByText("已停用", { exact: true }).waitFor();
      await detected.getByRole("button", { name: "详情", exact: true }).click();
      await tab("设备使用").click();
      await admin.getByText("历史上报", { exact: true }).waitFor();
    }
    for (const suffix of ["/" + registered.id + "/edit", "/retire", "/reactivate"]) {
      const response = await fetch(url + suffix, { method: "POST", body: "{}" });
      assert.equal(response.status, 401);
    }
    console.log("PASS: Electron detail, subscription edit, account deactivation retained in ledger, shared seat reuse and historical device observations.");
    const nav = admin.getByRole("navigation");
    await nav.getByRole("button", { name:"人员管理",exact:true }).click();
    await admin.getByRole("button", { name:"新增人员",exact:true }).click();
    const newNo = "STAFF-" + id;
    await admin.getByLabel("员工工号").fill(newNo);
    await admin.getByLabel("员工姓名").fill("人员界面验收");
    await admin.getByLabel("岗位").fill("运维");
    await admin.getByRole("button", { name:"保存人员",exact:true }).click();
    await admin.getByRole("heading", { name:"人员界面验收",exact:true }).waitFor();
    await nav.getByRole("button", { name:"人员管理",exact:true }).click();
    await admin.getByLabel("搜索姓名或工号").fill(newNo);
    const staffRow = admin.getByRole("table", { name:"人员列表" }).getByRole("row").filter({hasText:newNo});
    await staffRow.getByRole("button",{name:"编辑",exact:true}).click();
    await admin.getByLabel("员工姓名").fill("人员界面已编辑");
    await admin.getByRole("button", { name:"保存人员",exact:true }).click();
    await admin.getByRole("heading", { name:"人员界面已编辑",exact:true }).waitFor();

    await nav.getByRole("button", { name:"设备管理",exact:true }).click();
    await admin.getByRole("button", { name:"新增设备",exact:true }).click();
    const asset = "ASSET-" + id;
    await admin.getByLabel("设备名称").fill("设备界面验收");
    await admin.getByLabel("资产编号").fill(asset);
    await admin.getByLabel("操作系统").selectOption("windows");
    await admin.getByLabel("领用人").selectOption({label:"人员界面已编辑 · " + newNo});
    await admin.getByRole("button", { name:"保存设备",exact:true }).click();
    await admin.getByRole("heading", { name:"设备界面验收",exact:true }).waitFor();
    assert.equal(await admin.getByRole("button", { name:"绑定此设备",exact:true }).count(),0);
    await nav.getByRole("button", { name:"设备管理",exact:true }).click();
    await admin.getByLabel("搜索设备").fill(asset);
    const deviceRow = admin.getByRole("table", { name:"设备列表" }).getByRole("row").filter({hasText:asset});
    await deviceRow.getByRole("button", { name:"编辑",exact:true }).click();
    await admin.getByLabel("设备名称").fill("设备界面已编辑");
    await admin.getByRole("button", { name:"保存设备",exact:true }).click();
    await admin.getByRole("heading", { name:"设备界面已编辑",exact:true }).waitFor();
    await nav.getByRole("button", { name:"设备管理",exact:true }).click();
    await admin.getByLabel("搜索设备").fill(asset);
    await deviceRow.getByRole("button", { name:"停用",exact:true }).click();
    const stopDevice=admin.getByRole("dialog",{name:"停用设备"});
    await stopDevice.getByRole("button",{name:"取消",exact:true}).click();
    await deviceRow.getByText("待上报", {exact:true}).waitFor();
    await deviceRow.getByRole("button", { name:"停用",exact:true }).click();
    await stopDevice.getByRole("button",{name:"确认停用",exact:true}).click();
    await deviceRow.getByText("已停用", {exact:true}).waitFor();

    await nav.getByRole("button", { name:"人员管理",exact:true }).click();
    await admin.getByLabel("搜索姓名或工号").fill(newNo);
    await staffRow.getByRole("button",{name:"离职",exact:true}).click();
    const leave=admin.getByRole("dialog",{name:"办理离职"});
    await leave.getByRole("button",{name:"确认离职",exact:true}).click();
    const leaveConfirmation = admin.getByRole("dialog", { name: "退出离职员工设备上的账号？" });
    assert.equal((await admin.evaluate(() => window.team.directory())).people.find(item => item.no === newNo).offboarded, false);
    await leaveConfirmation.getByRole("button", { name: "仅办理离职", exact: true }).click();
    await staffRow.getByText("已离职",{exact:true}).waitFor();
    await staffRow.getByRole("button",{name:"详情",exact:true}).click();
    await admin.getByText("离职日期",{exact:true}).waitFor();
    await personTab("设备").click();
    await admin.getByRole("button",{name:/设备界面已编辑/}).waitFor();
    await personTab("离职交接").click();
    await admin.getByRole("region", { name: "离职交接", exact: true }).waitFor();
    assert.equal(await admin.getByRole("region", { name: "个人访问", exact: true }).count(), 0);
    console.log("PASS: people and device tables, create, search, edit and lifecycle confirmation.");
    if (process.env.TEAM_TEST_EXPIRY_FIXTURES) {
      await nav.getByRole("button", { name: "待办事项", exact: true }).click();
      await admin.getByRole("heading", { name: "待办事项", exact: true }).waitFor();
      assert.equal(await admin.getByRole("button", { name: /待确认领用/ }).count(), 0);
      const tasks = admin.getByRole("table", { name: "待办事项列表" });
      const due = tasks.getByRole("row").filter({ hasText: "提醒验收 0" });
      await due.getByText("今天到期", { exact: true }).waitFor();
      assert.ok(await tasks.evaluate((table) => table.parentElement.scrollWidth <= table.parentElement.clientWidth));
      await capture(admin, "subscription-tasks");
      await due.getByRole("button", { name: "提醒验收 0", exact: true }).click();
      await admin.getByRole("heading", { name: "提醒验收 0", exact: true }).waitFor();
      await admin.getByRole("button", { name: "登记续费状态", exact: true }).click();
      const renewal = admin.getByRole("dialog", { name: "登记续费状态" });
      await renewal.getByRole("combobox").selectOption("off");
      await renewal.getByRole("button", { name: "保存状态", exact: true }).click();
      await renewal.waitFor({ state: "detached" });
      await admin.getByText("已关闭", { exact: true }).waitFor();
      await admin.getByRole("button", { name: "返回", exact: true }).click();
      await due.getByRole("button", { name: "处理", exact: true }).click();
      const review = admin.getByRole("dialog", { name: "处理待办" });
      await review.getByLabel("处理说明").fill("已在服务商处核实续费关闭");
      await review.getByRole("button", { name: "保存结果", exact: true }).click();
      await due.waitFor({ state: "detached" });
      await admin.getByRole("button", { name: "已处理", exact: true }).click();
      await due.getByText("已在服务商处核实续费关闭", { exact: true }).waitFor();
      console.log("PASS: Electron task review, subscription navigation, renewal status and processed history.");
    }
    if (confirmable) {
      const dates = await admin.evaluate(async ({ login, tool, no }) => {
        const catalog = await window.team.accountCatalog();
        const holder = catalog.people.find((person) => person.no === no);
        const purchasedOn = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
        const saved = await window.team.createAccount({
          tool: catalog.tools.find((entry) => entry.name === (tool === "codex" ? "Codex CLI" : "Claude Code")).id,
          login, mode: "individual", ownership: "personal", owner: holder.id, method: "邮箱",
          purchase: { plan: tool === "codex" ? "ChatGPT Plus" : "Claude Pro", price: "20", currency: "USD", funding: "employee_self", payer: holder.id,
            cycle: 1, seats: 1, purchasedOn },
        });
        const { expiry } = (await window.team.accountCatalog()).records.find((item) => item.id === saved.id);
        return { purchasedOn, expiry };
      }, { login: confirmable.login, tool: confirmable.tool, no: id });
      await emp.getByRole("button", { name: "重新检测并同步", exact: true }).click();
      const signedInCard = emp.locator("article.report").filter({ hasText: confirmable.login });
      const dateFields = signedInCard.locator(".reportdates");
      const days = (Date.parse(dates.expiry) - Date.parse(dates.purchasedOn)) / 86400000;
      await dateFields.getByText(dates.purchasedOn, { exact: true }).waitFor();
      await dateFields.getByText(dates.expiry, { exact: true }).waitFor();
      await signedInCard.locator(".reportremaining").getByText(`${days} 天`, { exact: true }).waitFor();
      assert.equal(await dateFields.getByText("剩余天数", { exact: true }).count(), 0);
      assert.equal(await dateFields.evaluate((element) => element.parentElement.tagName), "FOOTER");
      assert.equal(await dateFields.getByText("未登记").count(), 0);
      await capture(emp, "employee-subscription-dates");
      await nav.getByRole("button", { name: "人员管理", exact: true }).click();
      await admin.getByLabel("搜索姓名或工号").fill(id);
      await admin.getByRole("table", { name: "人员列表" }).getByRole("row").filter({
        has: admin.getByRole("cell", { name: id, exact: true }),
      }).getByRole("button", { name: "详情", exact: true }).click();
      await personTab("设备").click();
      await admin.getByRole("heading", { name: "使用设备", exact: true }).waitFor();
      assert.equal(await admin.getByRole("heading", { name: "个人访问", exact: true }).count(), 0);
      assert.equal(await admin.getByRole("heading", { name: "入职开通建议", exact: true }).count(), 0);
      assert.equal(await admin.getByRole("button", { name: "管理个人访问", exact: true }).count(), 0);
      assert.equal(await admin.getByRole("button", { name: "生成清单", exact: true }).count(), 0);
      const personalKey = await admin.evaluate(async no => {
        const person = (await window.team.directory()).people.find(row => row.no === no);
        return (await window.team.personAccess(person.id, "employee")).key;
      }, id);
      const personal = await emp.evaluate((key) => window.team.personalLogin(key), personalKey);
      assert.ok(personal.accounts.some((account) => account.login === confirmable.login));
      for (const path of ["/v1/admin/accounts/1/edit", "/v1/admin/subscriptions/1/edit"]) {
        const response = await fetch(base + path, {
          method: "POST",
          headers: { Authorization: "Bearer " + personalKey, "Content-Type": "application/json" },
          body: "{}",
        });
        assert.equal(response.status, 403, path);
      }
      console.log("PASS: server denies account and subscription edits with an employee key.");
      await emp.evaluate(() => window.team.personalLogout());
      assert.equal(await emp.evaluate(() => window.team.personalAccounts()), null);
      console.log("PASS: active staff detail omits personal access and onboarding panels; employee account access remains isolated.");
      console.log("PASS: employee device shows registered purchase date, expiry and remaining days.");

      const move = await admin.evaluate(async ({ host, no, login }) => {
        const directory = await window.team.directory();
        const device = directory.devices.find((r) => r.label === host);
        const before = (await window.team.inventory()).find((r) => r.DeviceID === String(device.id) && r.Login === login);
        const next = await window.team.savePerson(0, {
          no: no + "-NEXT", name: "新领用人测试", job: "", joined: new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date()),
        });
        return { before, next };
      }, { host: state.host, no: id, login: confirmable.login });
      assert.ok(move.before.ConfirmedAt);
      await admin.locator("button.item").filter({ has: admin.getByText(state.host, { exact: true }) }).click();
      await admin.getByRole("button", { name: "移交设备", exact: true }).click();
      const handover = admin.getByRole("dialog", { name: "移交设备" });
      await handover.getByLabel("新领用人").selectOption(String(move.next.id));
      await handover.getByRole("button", { name: "确认移交", exact: true }).click();
      const handoverChoice = admin.getByRole("dialog", { name: "退出移交设备上的账号？" });
      await handoverChoice.getByRole("button", { name: "保留登录并移交", exact: true }).click();
      await handover.waitFor({ state: "detached" });
      await admin.getByRole("heading", { name: "设备归属", exact: true }).waitFor();
      await admin.getByRole("button", { name: "返回", exact: true }).click();
      await personTab("使用记录").click();
      await admin.getByRole("heading", { name: "已确认使用记录", exact: true }).waitFor();
      await admin.getByRole("button", { name: /Codex CLI.*历史上报/ }).waitFor({ timeout: 10000 });
      await emp.getByText("本机需管理员核对领用关系", { exact: false }).waitFor({ timeout: 12000 });
      const current = await admin.evaluate(async ({ login, device }) => {
        return (await window.team.inventory()).find((row) => row.Login === login && row.DeviceID === device && !row.InactiveBinding);
      }, { login: confirmable.login, device: move.before.DeviceID });
      assert.equal(current.EmployeeNo, id + "-NEXT");
      assert.equal(current.ConfirmedAt, null);
      await emp.getByRole("button", { name: "个人信息", exact: true }).click();
      await emp.getByRole("button", { name: "更换员工身份", exact: true }).click();
      await loginEmployee(emp, id + "-NEXT");
      await signedInCard.getByText("已分配 · 已同步", { exact: true }).waitFor();
      assert.ok(!(await admin.evaluate(() => window.team.tasks())).some(task =>
        task.kind === "cleanup" && task.label === confirmable.login && String(task.deviceId) === move.before.DeviceID && !task.state));
      const after = await admin.evaluate(async ({ login, device }) => {
        return (await window.team.inventory()).filter((row) => row.Login === login && row.DeviceID === device);
      }, { login: confirmable.login, device: move.before.DeviceID });
      assert.equal(after.find((row) => row.PriorCustody).ConfirmedAt, move.before.ConfirmedAt);
      assert.ok(Date.parse(after.find((row) => !row.InactiveBinding).ConfirmedAt) > Date.parse(move.before.ConfirmedAt));
      await capture(admin, "handover-original-holder");
      await capture(emp, "handover-new-holder");
      console.log("PASS: Electron handover preserves former history, waits for the new identity and synchronizes the retained login for the new holder.");
    }
    const renewalLogin = "account-action-renewal@example.org";
    const renewalFixture = await admin.evaluate(async (login) => {
      const entries = await window.team.accountCatalog();
      const tool = entries.tools.find(item => item.name === "Gemini").id;
      const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
      const purchase = {
        plan: "Google AI Pro", price: "36", currency: "CNY", funding: "company", cycle: 1, seats: 1, purchasedOn: today,
      };
      const created = await window.team.createAccount({ tool, login, ownership: "company", mode: "individual", purchase });
      const account = (await window.team.accountCatalog()).records.find(row => row.id === created.id);
      await window.team.postSubscription(account.subscription, { paidOn: today });
      return { account, today, tool };
    }, renewalLogin);
    await nav.getByRole("button", { name: "账号管理", exact: true }).click();
    const linkedRow = admin.getByRole("table", { name: "账号列表" }).getByRole("row").filter({ hasText: renewalLogin });
    await linkedRow.getByRole("button", { name: "新增订阅", exact: true }).click();
    await admin.getByRole("heading", { name: "新增订阅", exact: true }).waitFor();
    const target = admin.getByLabel("关联账号");
    assert.equal(await target.locator("option:checked").textContent(), renewalLogin);
    assert.equal(await target.isDisabled(), true);
    assert.equal(await admin.getByLabel("订阅开始日期").inputValue(), renewalFixture.account.expiry);
    const nextPrice = admin.getByLabel("每期金额");
    assert.equal(await nextPrice.inputValue(), "36.00");
    await nextPrice.fill("42.125");
    assert.equal(await nextPrice.evaluate((input) => input.validity.stepMismatch), true);
    await nextPrice.fill("42");
    await nextPrice.press("Tab");
    await admin.getByLabel("套餐档位").selectOption("Google AI Ultra 5×");
    assert.equal(await nextPrice.inputValue(), "42.00");
    await admin.getByRole("button", { name: "保存为未入账", exact: true }).click();
    await admin.getByRole("heading", { name: "Google AI Ultra 5×", exact: true }).waitFor();
    await admin.getByText("Gemini 用量为 Google AI Pro 的 5 倍", { exact: true }).waitFor();
    await admin.getByText("CNY 42.00", { exact: true }).waitFor();
    await admin.getByText("未入账", { exact: true }).waitFor();
    await admin.getByText("待生效", { exact: true }).waitFor();
    const latest = await admin.evaluate(async ({ account, today, tool }) => {
      const updated = (await window.team.accountCatalog()).records.find(row => row.id === account.id);
      const subscriptions = await window.team.subscriptions();
      const prior = subscriptions.find(row => row.id === account.subscription);
      const next = subscriptions.find(row => row.plan === "Google AI Ultra 5×");
      const overlapping = await window.team.createSubscription({
        operation: crypto.randomUUID(), accountShortcut: true, tool, mode: "individual", accountId: account.id,
        purchase: { plan: "Google AI Ultra 20×", price: "42", currency: "CNY", funding: "company", cycle: 1, seats: 1, purchasedOn: today },
      }).then(() => "", error => error.message);
      await window.team.postSubscription(next.id, { paidOn: today });
      const ledger = await window.team.wallet();
      const payment = ledger.entries.find(row => row.subscriptionId === next.id);
      return { updated, prior, next, overlapping, payment,
        hasDuplicate: (await window.team.subscriptions()).some(row => row.label === "Google AI Ultra 20×") };
    }, renewalFixture);
    assert.equal(latest.updated.subscription, renewalFixture.account.subscription);
    assert.equal(latest.updated.hasScheduledSubscription, true);
    assert.equal(latest.updated.renewalStart, latest.next.expiry);
    assert.equal(latest.next.purchased, renewalFixture.account.expiry);
    assert.equal(Number(latest.next.price), 42);
    assert.equal(latest.next.currency, "CNY");
    assert.deepEqual(latest.next.accounts, [renewalLogin]);
    assert.deepEqual(latest.prior.accounts, [renewalLogin]);
    assert.ok(latest.prior.entryId);
    assert.equal(latest.next.entryId, null);
    assert.equal(latest.updated.subscriptionEntryId, latest.prior.entryId);
    assert.match(latest.overlapping, /开始日期须在原订阅到期日或之后/);
    assert.equal(latest.hasDuplicate, false);
    assert.deepEqual(latest.payment.accounts, [renewalLogin]);
    console.log("PASS: vendor-specific official tiers save through subscription renewal, retain the actual price, preserve prior records, and reach the wallet ledger.");

    const sharedLogin = "shared-finance-ranking@example.org";
    const sharedFinance = await admin.evaluate(async ({ login, no }) => {
      const catalog = await window.team.accountCatalog();
      const tool = catalog.tools.find((row) => row.name === "Codex CLI").id;
      const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
      const { id: a } = await window.team.savePerson(0, { no: no + "-FIN-A", name: "财务测试甲", job: "", joined: today });
      const { id: b } = await window.team.savePerson(0, { no: no + "-FIN-B", name: "财务测试乙", job: "", joined: today });
      const { id: accountId } = await window.team.createAccount({
        tool, login, ownership: "company", mode: "shared_login",
        purchase: { plan: "ChatGPT Plus", price: "13.01", currency: "CNY", funding: "company", cycle: 1, seats: 1, purchasedOn: today },
      });
      const account = (await window.team.accountCatalog()).records.find((row) => row.id === accountId);
      await window.team.changeAccountMembers(accountId, { expected: [], members: [a, b], logoutRemoved: false });
      const posting = await window.team.postSubscription(account.subscription, { paidOn: today });
      return { a, b, accountId, today, payment: (await window.team.wallet()).entries.find((row) => row.id === posting.id) };
    }, { login: sharedLogin, no: id });
    await openAccountList();
    await searchAccounts.fill(sharedLogin);
    const sharedRow = accountList.getByRole("row").filter({ hasText: sharedLogin });
    await sharedRow.waitFor();
    const headers = await accountList.getByRole("columnheader").allTextContents();
    const countColumn = headers.indexOf("使用人数");
    assert.ok(countColumn >= 0);
    await sharedRow.getByRole("cell").nth(countColumn).getByText("2", { exact: true }).waitFor();
    await sharedRow.getByRole("button", { name: "详情", exact: true }).click();
    const countField = admin.getByRole("group", { name: "账号使用统计" }).locator("dl")
      .filter({ has: admin.getByText("使用人数", { exact: true }) }).locator("dd");
    await countField.getByText("2", { exact: true }).waitFor();
    await admin.evaluate(({ accountId, a, b }) =>
      window.team.changeAccountMembers(accountId, { expected: [a, b], members: [b], logoutRemoved: false }), sharedFinance);
    await countField.getByText("1", { exact: true }).waitFor();
    assert.deepEqual(sharedFinance.payment.seats[0].people.map((person) => person.id), [sharedFinance.a, sharedFinance.b]);
    await financeNav.click();
    for (const [dimension, name, amount] of [
      ["按人员", "共享费用", "CNY 171.76"],
      ["按产品", "ChatGPT", "CNY 171.76"],
      ["按账号", sharedLogin, "CNY 13.01"],
    ]) {
      await checkFinanceRank(dimension, name, amount);
      await financeTable.getByText(sharedLogin, { exact: true }).waitFor();
      assert.equal(await financeTable.locator("tbody tr").count(), dimension === "按账号" ? 1 : 2);
      await financeTab("数据看板").click();
    }
    console.log("PASS: shared payments remain whole after member changes.");
    await openAccountList();
    await searchAccounts.fill(sharedLogin);
    await sharedRow.getByRole("cell").nth(countColumn).getByText("1", { exact: true }).waitFor();
    await admin.evaluate(({ b, today }) => window.team.offboardPerson(b, today, false), sharedFinance);
    await sharedRow.getByRole("cell").nth(countColumn).getByText("0", { exact: true }).waitFor();
    console.log("PASS: account list and detail recalculate active user count after member removal and offboarding.");

    const pagingPrefix = id.toLowerCase() + "-paging";
    const pagingLogAccount = await admin.evaluate(async (prefix) => {
      const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
      const { tools } = await window.team.accountCatalog();
      const tool = tools.find((item) => item.name === "Codex CLI").id;
      const purchase = { plan: "ChatGPT Plus", price: "20.00", currency: "CNY", funding: "company", cycle: 1, seats: 1, purchasedOn: today };
      const { id: actor } = await window.team.savePerson(0, { no: prefix, name: "分页验收人", job: "", joined: today });
      for (let index = 1; index <= 21; index++) {
        const label = prefix + "-" + index;
        const { id: personId } = await window.team.savePerson(0, { no: label, name: label, job: "", joined: today });
        await window.team.saveDevice(0, { label, asset: label, os: "windows", personId });
        await window.team.createAccount({ tool, login: label + "@example.test", ownership: "company", mode: "individual", purchase });
      }
      const accounts = (await window.team.accountCatalog()).records.filter((row) => row.login.startsWith(prefix));
      for (const account of accounts) await window.team.postSubscription(account.subscription, { paidOn: today });
      const logAccount = accounts[0];
      for (let index = 1; index <= 21; index++) {
        await window.team.recordAccountActivity(logAccount.id, {
          operation: crypto.randomUUID(), kind: "password_pending", performedBy: actor,
          occurredAt: new Date(Date.now() - index * 1000).toISOString(),
        });
      }
      return { id: logAccount.id, login: logAccount.login };
    }, pagingPrefix);
    async function checkPaging(tableName, exactSecondPageCount) {
      const rows = admin.getByRole("table", { name: tableName, exact: true }).locator("tbody tr");
      const paginator = admin.getByRole("navigation", { name: tableName + "分页", exact: true });
      const prev = paginator.getByRole("button", { name: "上一页" });
      const next = paginator.getByRole("button", { name: "下一页" });
      await next.waitFor();
      assert.equal(await rows.count(), 20, tableName);
      assert.equal(await prev.isDisabled(), true, tableName);
      const first = await rows.allTextContents();
      await next.click();
      await paginator.locator('button[aria-current="page"][aria-label="第 2 页"]').waitFor();
      const second = await rows.allTextContents();
      assert.ok(second.length > 0 && second.length <= 20, tableName);
      assert.ok(second.every((row) => !first.includes(row)), tableName);
      if (exactSecondPageCount !== undefined) {
        assert.equal(second.length, exactSecondPageCount, tableName);
        assert.equal(await next.isDisabled(), true, tableName);
      }
      await prev.click();
      await paginator.locator('button[aria-current="page"][aria-label="第 1 页"]').waitFor();
      assert.deepEqual(await rows.allTextContents(), first, tableName);
      return { rows, paginator, next };
    }
    for (const [menu, searchLabel, tableName, secondCount] of [
      ["人员管理", "搜索姓名或工号", "人员列表", 2],
      ["设备管理", "搜索设备", "设备列表", 1],
    ]) {
      await navigation.getByRole("button", { name: menu, exact: true }).click();
      await admin.getByLabel(searchLabel).fill(pagingPrefix);
      await checkPaging(tableName, secondCount);
    }
    await openAccountList();
    const unfiltered = await checkPaging("账号列表");
    await unfiltered.next.click();
    await searchAccounts.fill(pagingPrefix);
    await unfiltered.paginator.locator('button[aria-current="page"][aria-label="第 1 页"]').waitFor();
    const accountPaging = await checkPaging("账号列表", 1);
    await accountPaging.next.click();
    await accountPaging.rows.first().getByRole("button", { name: "详情", exact: true }).click();
    await admin.getByRole("button", { name: "返回", exact: true }).click();
    await accountPaging.paginator.locator('button[aria-current="page"][aria-label="第 2 页"]').waitFor();
    await searchAccounts.fill(pagingLogAccount.login);
    await accountPaging.rows.first().getByRole("button", { name: "详情", exact: true }).click();
    await tab("账号日志").click();
    const logPath = "/v1/admin/account-activity?accountId=" + pagingLogAccount.id;
    const response = await fetch(base + logPath, { headers: { Authorization: "Bearer " + adminKey } });
    assert.equal(response.status, 200);
    const completeLog = await response.json();
    assert.ok(completeLog.events.length > 20 && !completeLog.more);
    const pagedLogTable = admin.getByRole("table", { name: "账号操作日志" });
    const logPaging = admin.getByRole("navigation", { name: "账号日志分页" });
    await logPaging.getByRole("button", { name: "下一页" }).click();
    await logPaging.locator('button[aria-current="page"][aria-label="第 2 页"]').waitFor();
    assert.equal(await pagedLogTable.locator("tbody tr").count(), completeLog.events.length - 20);
    await logPaging.getByRole("button", { name: "上一页" }).click();
    await logPaging.locator('button[aria-current="page"][aria-label="第 1 页"]').waitFor();
    assert.equal(await pagedLogTable.locator("tbody tr").count(), 20);
    await navigation.getByRole("button", { name: "订阅记录", exact: true }).click();
    await checkPaging("订阅记录");
    await financeNav.click();
    await financeTab("明细").click();
    await checkPaging("财务流水");
    console.log("PASS: 20 rows per page for people, devices, accounts, subscriptions, finance and account logs, with search reset and list restoration.");

    await navigation.getByRole("button",{name:"操作日志",exact:true}).click();
    const auditTable = admin.getByRole("table",{name:"系统操作日志"});
    await auditTable.getByRole("row").nth(1).waitFor();
    assert.deepEqual(await auditTable.locator("th").allTextContents(), ["时间","操作人","操作","对象","结果"]);
    await admin.getByRole("button",{name:"下一页",exact:true}).click();
    await auditTable.getByRole("row").nth(1).waitFor();
    await admin.getByRole("button",{name:"上一页",exact:true}).click();
    await auditTable.getByRole("row").nth(1).waitFor();
    console.log("PASS: desktop administrator opens and pages through the system operation log.");
    const workspaceControls = admin.locator(".rolebox");
    assert.equal(await workspaceControls.getByRole("button").count(), 1);
    await workspaceControls.getByRole("button", { name: "切换到员工工作区", exact: true }).click();
    await admin.getByRole("heading", { name: "确认员工身份", exact: true }).waitFor();
    await workspaceControls.getByRole("button", { name: "切换到管理员工作区", exact: true }).click();
    await admin.getByLabel("管理员密码").fill(process.env.TEAM_ADMIN_PASSWORD || "123456");
    await admin.getByRole("button", { name: "登录管理台" }).click();
    await admin.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "工作台", exact: true }).waitFor();
    await admin.evaluate(() => window.team.adminLogout());
    assert.equal(
      await admin.evaluate(() =>
        window.team.inventory().then(
          () => false,
          () => true,
        ),
      ),
      true,
    );
    assert.deepEqual(errors, []);
    assert.equal((await fetch(base + "/v1/admin/inventory")).status, 401);
    console.log(
      "PASS: two Electron profiles, automatic registration, CLI detection through the production adapter, durable offline queue and lost acknowledgement replay, admin inventory, unauthorized read.",
    );
  } finally {
    if (employee) await employee.close();
    if (manager) await manager.close();
    await new Promise((resolve) => proxy.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
