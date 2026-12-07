// Runs only in the disposable database created by scripts/test-sync.sh.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const db = process.env.TEAM_OVERVIEW_TEST_DB;
if (!/^team_test_\d+$/.test(db || ""))
  throw Error("Disposable database required");
const sql = (q) =>
  execFileSync(
    "psql",
    ["-X", "-v", "ON_ERROR_STOP=1", "-At", "-d", db, "-c", q],
    { encoding: "utf8" },
  ).trim();
const base = process.env.TEAM_TEST_URL,
  headers = {
    Authorization: "Bearer " + process.env.TEAM_TEST_ADMIN_KEY,
    "content-type": "application/json",
  };
async function read(p) {
  const r = await fetch(base + p, { headers });
  assert.ok(r.ok);
  return r.json();
}
(async () => {
  const c = await read("/v1/admin/accounts"),
    tool = c.tools.find((t) => t.name === "Claude").id;
  const from = sql("select date_trunc('month',current_date)::date");
  async function add(login, price, currency, funding, cycle = 1, seats = 1, mode = "individual") {
    const res = await fetch(base + "/v1/admin/accounts", {
      method: "POST",
      headers,
      body: JSON.stringify({
        tool,
        login,
        mode: seats > 1 ? "team_seats" : mode,
        currentUser: c.people[0].id,
        ownership: "company",
        purchase: {
          plan: seats > 1 ? "Claude Team Standard" : "Claude Pro",
          price,
          currency,
          funding,
          cycle,
          seats,
          purchasedOn: from,
          payer: funding === "company" ? 0 : c.people[0].id,
        },
      }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).id;
  }
  const single = await add("single-expense@example.org", "100", "CNY", "company", 12);
  const shared = await add("shared-expense@example.org", "100", "CNY", "company", 1, 1, "shared_login");
  const self = await add("selftest@example.org", "100", "USD", "employee_self");
  const reimbursed = await add("refundtest@example.org", "30", "EUR", "employee_reimbursed");
  const before = await read("/v1/admin/overview");
  assert.ok(!before.costs.some(r => ["single-expense@example.org","shared-expense@example.org","refundtest@example.org"].includes(r.login)));
  const previous = sql(`select '${from}'::date - 1`);
  async function post(account, paidOn, reimbursedOn) {
    const sub = sql(`select subscription_id from seat_assignment where account_id=${account}`);
    const res = await fetch(base + "/v1/admin/subscriptions/" + sub + "/post", {
      method: "POST", headers, body: JSON.stringify({ paidOn, reimbursedOn }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).id;
  }
  const ids = [await post(single,previous), await post(shared,previous), await post(self,previous), await post(reimbursed,previous,from)];
  const prior = (await read("/v1/admin/overview?month=" + previous.slice(0,7))).costs.filter(r => ids.includes(r.entryId));
  assert.equal(prior.length, 2);
  assert.equal(prior.reduce((sum,r) => sum+r.amount,0), 200);
  assert.equal(prior.find(r => r.sharedPeople).amount, 100);
  assert.equal(prior.find(r => r.sharedPeople).employee, null);
  assert.equal(prior.find(r => !r.sharedPeople).amount, 100);
  const current = (await read("/v1/admin/overview")).costs.filter(r => ids.includes(r.entryId));
  assert.deepEqual(current.map(r => [r.currency,r.amount]), [["EUR",30]]);
  // Later suites start with an empty wallet in this disposable database.
  sql(`WITH removed AS (DELETE FROM wallet_entry WHERE id IN (${ids.join(",")}) RETURNING charge_id)
        DELETE FROM charge WHERE id IN (SELECT charge_id FROM removed)`);
  sql(`INSERT INTO subscription(provider_id,label,service_ends_on)
       SELECT p.id,'提醒验收 '||coalesce(n::text,'未知'),(now() AT TIME ZONE 'Asia/Shanghai')::date+n
       FROM provider p CROSS JOIN (VALUES (-1),(0),(1),(2),(3),(4),(null::integer)) x(n)
       WHERE p.code='anthropic';
       INSERT INTO seat_assignment(subscription_id,seat_no,account_id,starts_at)
       SELECT s.id,row_number() OVER(ORDER BY a.login_label),a.id,now()-interval '1 day'
       FROM subscription s CROSS JOIN ai_account a WHERE s.label='提醒验收 0'
       AND a.login_label IN ('single-expense@example.org','selftest@example.org');`);
  const alerts = (await read("/v1/admin/overview")).expiring.filter((s) =>
    s.label.startsWith("提醒验收 "),
  );
  assert.deepEqual(
    alerts.map((s) => s.days),
    [0, 1, 2, 3],
  );
  assert.deepEqual(alerts[0].accounts, [
    "selftest@example.org",
    "single-expense@example.org",
  ]);
  assert.deepEqual(alerts[3].accounts, []);
  const openAITool = c.tools.find((item) => item.name === "ChatGPT").id;
  const create = await fetch(base + "/v1/admin/accounts", {
    method: "POST", headers,
    body: JSON.stringify({ tool: openAITool, login: "official-usage@example.test", mode: "individual", ownership: "company" }),
  });
  assert.equal(create.status, 200);
  const { id: officialId } = await create.json();
  const usagePath = `/v1/admin/accounts/${officialId}/openai-usage`;
  const official = { login: "official-usage@example.test", usage: [{ day: from, tokens: 123456 }] };
  const syncOfficial = (body, auth = headers) => fetch(base + usagePath, {
    method: "POST", headers: auth, body: JSON.stringify(body),
  });
  assert.equal((await syncOfficial(official, { "Content-Type": "application/json" })).status, 401);
  assert.equal((await syncOfficial({ ...official, login: "other@example.test" })).status, 409);
  assert.equal((await syncOfficial({ ...official, usage: [...official.usage, ...official.usage] })).status, 400);
  assert.deepEqual(await (await syncOfficial(official)).json(), { changedDays: 1 });
  assert.deepEqual(await (await syncOfficial(official)).json(), { changedDays: 0 });
  const officialRows = await read(`/v1/admin/accounts/${officialId}/daily-usage`);
  assert.equal(officialRows.find(row => row.day === from).officialTokens, "123456");
  const officialOverview = await read("/v1/admin/overview");
  assert.equal(officialOverview.officialUsage.find(row => row.login === official.login).tokens, "123456");
  assert.ok(!officialOverview.usage.some(row => row.login === official.login));
  const today = sql("select (now() at time zone 'Asia/Shanghai')::date");
  const closedDay = sql("select least((now() at time zone 'Asia/Shanghai')::date,(now() at time zone 'UTC')::date)-1");
  const setUsage = (day, tokens) => syncOfficial({ login: official.login, usage: [{ day, tokens }] });
  await setUsage(today, 120);
  assert.deepEqual(await (await setUsage(today, 160)).json(), { changedDays: 1 });
  const duringDay = (await read(`/v1/admin/accounts/${officialId}/daily-usage`)).find(row => row.day === today);
  assert.equal(duringDay.officialTokens, "160");
  assert.equal(duringDay.officialFinalized, false);
  sql(`INSERT INTO openai_account_daily_token(account_id,usage_day,token_count,finalized)
       VALUES(${officialId},'${closedDay}',70,false)
       ON CONFLICT (account_id,usage_day) DO UPDATE SET token_count=70,finalized=false`);
  assert.deepEqual(await (await setUsage(closedDay, 79)).json(), { changedDays: 1 });
  assert.deepEqual(await (await setUsage(closedDay, 99)).json(), { changedDays: 0 });
  const lockedDays = (await (await syncOfficial({ login: official.login })).json()).finalizedDays;
  assert.ok(lockedDays.includes(closedDay));
  const closed = (await read(`/v1/admin/accounts/${officialId}/daily-usage`)).find(row => row.day === closedDay);
  assert.equal(closed.officialTokens, "79");
  assert.equal(closed.officialFinalized, true);
  console.log("PASS: official account usage authenticates, validates account identity, deduplicates by day and remains separate from local reports.");
  console.log("PASS: today's official amount refreshes, closed days are listed and finalized totals cannot be overwritten.");
  console.log(
    "PASS: Shanghai calendar-day expiry window, chronological order and one reminder for multiple seats.",
  );
  console.log("PASS: payment-month totals, shared payments counted once, reimbursement date and exclusion of self-funded and unpaid subscriptions.");
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
