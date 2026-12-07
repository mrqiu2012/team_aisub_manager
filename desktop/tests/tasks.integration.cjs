// Runs in the disposable database created by scripts/test-sync.sh.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const db = process.env.TEAM_TASK_TEST_DB;
if (!/^team_test_\d+$/.test(db || "")) throw Error("Disposable database required");
const today = "(now() AT TIME ZONE 'Asia/Shanghai')::date";
const sql = (query) => execFileSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-At", "-d", db, "-c", query], { encoding: "utf8" }).trim();
const base = process.env.TEAM_TEST_URL;
const headers = { authorization: `Bearer ${process.env.TEAM_TEST_ADMIN_KEY}`, "content-type": "application/json" };
const send = (path, body) => fetch(base + path, body ? { headers, method: "POST", body: JSON.stringify(body) } : { headers });
const tasksPath = "/v1/admin/tasks";
async function read() {
  const response = await send(tasksPath);
  assert.equal(response.status, 200, response.ok ? "" : await response.text());
  return response.json();
}

async function checkDailyUsage() {
  const refresh = `SELECT refresh_account_daily_tokens(${today})`;
  sql(`BEGIN;
    INSERT INTO ai_account(provider_id,login_label,ownership)
    SELECT p.id,account||'@daily.example.test','company' FROM provider p CROSS JOIN (VALUES ('zero'),('missing'),('shared')) a(account)
    WHERE p.code='openai';
    INSERT INTO subscription(provider_id,label,purchased_on,service_ends_on)
    SELECT provider_id,login_label,${today}-50,${today}+10 FROM ai_account WHERE login_label LIKE '%@daily.example.test';
    INSERT INTO subscription_term(subscription_id,valid_from,plan_label,access_mode,seat_capacity,cycle_months,price,currency,funding)
    SELECT id,purchased_on,'ChatGPT Plus','individual',1,3,100,'CNY','company' FROM subscription WHERE label LIKE '%@daily.example.test';
    INSERT INTO seat_assignment(subscription_id,seat_no,account_id,starts_at)
    SELECT s.id,1,a.id,now()-interval '45 days' FROM subscription s JOIN ai_account a ON a.login_label=s.label
    WHERE s.label LIKE '%@daily.example.test';
    INSERT INTO device(label) VALUES ('zero'),('missing'),('shared'),('shared-secondary');
    INSERT INTO device_profile(device_id,os_user_key) SELECT id,'daily-fixture' FROM device WHERE label IN ('zero','missing','shared','shared-secondary');
    INSERT INTO agent_install(id,profile_id,os_family,enrolled_at)
    SELECT gen_random_uuid(),id,'macos',now()-interval '45 days' FROM device_profile WHERE os_user_key='daily-fixture';
    INSERT INTO device_custody(device_id,person_id,started_at)
    SELECT d.id,p.id,now()-interval '45 days' FROM device d CROSS JOIN person p
    WHERE d.label IN ('zero','missing','shared','shared-secondary') AND p.employee_no='TASK-USER';
    INSERT INTO endpoint(profile_id,tool_id,surface)
    SELECT dp.id,t.id,'cli' FROM device_profile dp CROSS JOIN tool t JOIN provider p ON p.id=t.provider_id
    WHERE dp.os_user_key='daily-fixture' AND t.code='codex' AND p.code='openai';
    INSERT INTO login_observation(install_id,event_id,endpoint_id,observed_at,result,reported_login,confirmed_at,confirmed_custody_id)
    SELECT ai.id,gen_random_uuid(),ep.id,((${today}-day)::timestamp+at)::timestamp AT TIME ZONE 'Asia/Shanghai',
      'signed_in',replace(d.label,'-secondary','')||'@daily.example.test',
      ((${today}-day)::timestamp+interval '1 hour') AT TIME ZONE 'Asia/Shanghai',dc.id
    FROM device_profile dp JOIN device d ON d.id=dp.device_id JOIN device_custody dc ON dc.device_id=d.id
    JOIN agent_install ai ON ai.profile_id=dp.id JOIN endpoint ep ON ep.profile_id=dp.id
    CROSS JOIN generate_series(1,3) day CROSS JOIN (VALUES (interval '1 hour'),(interval '1 hour 10 minutes')) times(at)
    WHERE dp.os_user_key='daily-fixture';
    INSERT INTO token_collection_day(profile_id,tool_id,usage_day)
    SELECT dp.id,ep.tool_id,${today}-day FROM device_profile dp JOIN device d ON d.id=dp.device_id
    JOIN endpoint ep ON ep.profile_id=dp.id CROSS JOIN generate_series(1,3) day
    WHERE dp.os_user_key='daily-fixture' AND NOT (d.label='missing' AND day=1)
      AND NOT (d.label='shared-secondary' AND day=2);
    INSERT INTO token_record(profile_id,tool_id,metric_kind,source_key,observed_at,input_uncached,source_total)
    SELECT dp.id,ep.tool_id,kind,key,((${today}-day)::timestamp+at) AT TIME ZONE 'Asia/Shanghai',tokens,tokens
    FROM device_profile dp JOIN device d ON d.id=dp.device_id JOIN endpoint ep ON ep.profile_id=dp.id
    JOIN (VALUES ('shared',1,'session_delta','daily-a',4,interval '1 hour 5 minutes'),
                 ('shared-secondary',1,'session_delta','daily-b',9,interval '1 hour 5 minutes'),
                 ('shared',1,'session_total','daily-cumulative',200,interval '1 hour 5 minutes'))
       sample(label,day,kind,key,tokens,at) ON sample.label=d.label WHERE dp.os_user_key='daily-fixture';
    ${refresh};
    COMMIT;`);
  const usage = async (name) => {
    const account = sql(`SELECT id FROM ai_account WHERE login_label='${name}@daily.example.test'`);
    const path = `/v1/admin/accounts/${account}/daily-usage`;
    assert.equal((await fetch(base + path)).status, 401);
    const response = await send(path);
    assert.equal(response.status, 200);
    const days = await response.json();
    assert.equal(days.length, 31);
    return days;
  };
  const [zero, missing, shared] = await Promise.all([usage("zero"), usage("missing"), usage("shared")]);
  assert.equal(zero[0].tokens, null);
  assert.deepEqual([zero[1].tokens, zero[1].complete], ["0", true]);
  assert.deepEqual([missing[1].tokens, missing[1].complete], [null, false]);
  assert.deepEqual([shared[1].tokens, shared[1].complete], ["13", true]);
  assert.deepEqual([shared[2].tokens, shared[2].complete], [null, false]);
  const dayBefore = sql(`SELECT ${today}-2`);
  const yesterday = sql(`SELECT ${today}-1`);
  const report = async (overrides = {}) => {
    const query = new URLSearchParams({ start: dayBefore, end: yesterday, grain: "day", group: "device", sort: "date", page: "1", ...overrides });
    const response = await send("/v1/admin/token-usage?" + query);
    assert.equal(response.status, 200, response.ok ? "" : await response.text());
    return response.json();
  };
  const accountKey = name => JSON.stringify(["OpenAI", name + "@daily.example.test"]);
  // Unused directory entries are visible in rankings without creating events.
  sql(`INSERT INTO person(employee_no,display_name,joined_on) VALUES ('ZERO-ROSTER','零用量员工',${today}-20);
       INSERT INTO device(label) VALUES ('零用量设备');
       INSERT INTO device_custody(device_id,person_id,started_at)
       SELECT d.id,p.id,now()-interval '10 days' FROM device d CROSS JOIN person p
       WHERE d.label='零用量设备' AND p.employee_no='ZERO-ROSTER'`);
  const roster = await report();
  const zeroPerson = roster.rankings.person.find(row => row.label === "零用量员工");
  const zeroMachine = roster.rankings.device.find(row => row.label === "零用量设备");
  assert.equal(zeroPerson.tokens, "0");
  assert.equal(zeroMachine.tokens, "0");
  for (const scope of [{person:zeroPerson.key}, {device:zeroMachine.key}]) {
    const drilled = await report(scope);
    assert.deepEqual(drilled.rankings.person, [zeroPerson]);
    assert.deepEqual(drilled.rankings.device, [zeroMachine]);
    assert.equal(drilled.total, "0");
    assert.equal(drilled.detailCount, 0);
  }
  const sharedScope = { account: accountKey("shared") };
  const sharedReport = await report(sharedScope);
  assert.equal(sharedReport.total, "13");
  assert.deepEqual(sharedReport.ranking.map(group => [group.label, group.tokens]), [["shared-secondary", "9"], ["shared", "4"]]);
  assert.deepEqual(sharedReport.trend.map(point => [point.tokens, point.status]), [[null, "missing"], ["13", "complete"]]);
  assert.equal((await report({ ...sharedScope, grain: "month", group: "account" })).ranking[0].tokens, "13");
  assert.equal((await report({ ...sharedScope, grain: "week", group: "provider" })).trend.reduce((sum, point) => sum + Number(point.tokens), 0), 13);
  assert.equal((await report({ ...sharedScope, device: sharedReport.ranking[0].key, group: "tool" })).ranking[0].tokens, "9");
  const details = await report({ ...sharedScope, bucket: yesterday, sort: "tokens" });
  assert.deepEqual(details.details.map(row => row.tokens), ["9", "4"]);
  assert.equal((await report({ ...sharedScope, bucket: dayBefore })).details.length, 0);
  sql(`INSERT INTO openai_account_daily_token(account_id,usage_day,token_count,finalized)
    SELECT id,${today}-n,100*n,true FROM ai_account CROSS JOIN generate_series(1,2) n
    WHERE login_label='shared@daily.example.test'`);
  const accountReport = await report({ ...sharedScope, group: "account" });
  assert.equal(accountReport.total, "300");
  assert.deepEqual(accountReport.trend.map(point => point.tokens), ["200", "100"]);
  for (const group of ["person", "device", "provider", "product", "tool"]) {
    const grouped = await report({ ...sharedScope, group });
    const { ranking, ...rest } = grouped;
    const { ranking: accountRanking, ...expected } = accountReport;
    assert.deepEqual(rest, expected, group);
    assert.equal(ranking.reduce((sum,row) => sum + Number(row.tokens), 0), 300, group);
    if (group === "device") {
      assert.equal(ranking.find(row => row.key === "unassigned").tokens, "287");
      assert.equal(ranking.find(row => row.label === "shared-secondary").tokens, "9");
    }
  }
  const filtered = await report({ ...sharedScope, device: sharedReport.ranking[0].key, group: "account" });
  assert.equal(filtered.total, "9");
  assert.ok(filtered.details.every(row => !row.official));
  const unknownDevice = await report({ ...sharedScope, device: "unassigned" });
  assert.equal(unknownDevice.total, "287");
  // A personal account with one member and one confirmed device can carry its
  // historical official days through every ranking and matching drill-down.
  sql(`UPDATE ai_account SET use_mode='individual' WHERE login_label='missing@daily.example.test';
    INSERT INTO account_grant(account_id,person_id,started_at)
    SELECT a.id,p.id,now() FROM ai_account a CROSS JOIN person p
    WHERE a.login_label='missing@daily.example.test' AND p.employee_no='TASK-USER';
    INSERT INTO openai_account_daily_token(account_id,usage_day,token_count,finalized)
    SELECT id,${today}-2,123,true FROM ai_account WHERE login_label='missing@daily.example.test'`);
  const soleScope = {account:accountKey("missing"), start:dayBefore, end:dayBefore};
  for (const group of ["person","device","account","provider","product"]) {
    const r = await report({...soleScope,group});
    assert.deepEqual(r.ranking.map(row=>row.tokens), ["123"], group);
    assert.notEqual(r.ranking[0].key,"unassigned",group);
    if (group==="person" || group==="device") {
      assert.equal((await report({...soleScope,group,[group]:r.ranking[0].key})).total,"123");
    }
  }
  const zeroReport = await report({ account: accountKey("zero") });
  assert.ok(zeroReport.trend.every(point => point.tokens === "0" && point.status === "complete"));
  const idleLabels = async () => (await read()).filter(item =>
    item.kind === "idle" && !item.state && item.label.endsWith("@daily.example.test")).map(item => item.label);
  assert.deepEqual(await idleLabels(), ["zero@daily.example.test"]);
  sql(refresh);
  assert.equal((await usage("zero"))[1].updatedAt, zero[1].updatedAt);

  // Recent Token usage with unclear account identity blocks a zero judgment.
  sql(`INSERT INTO token_record(profile_id,tool_id,metric_kind,source_key,observed_at,input_uncached,source_total)
    SELECT dp.id,ep.tool_id,'session_delta','daily-unknown',
      ((${today}-1)::timestamp+interval '11 hours') AT TIME ZONE 'Asia/Shanghai',8,8
    FROM device_profile dp JOIN endpoint ep ON ep.profile_id=dp.id JOIN device d ON d.id=dp.device_id WHERE d.label='zero';
    ${refresh}`);
  assert.deepEqual(await idleLabels(), []);
  assert.equal((await usage("zero"))[1].tokens, null);
  const zeroDevice = sql("SELECT id FROM device WHERE label='zero'");
  const unknown = await report({ account: "unassigned", device: zeroDevice, group: "account" });
  assert.equal(unknown.ranking.find(row => row.key === "unassigned").tokens, "8");
  assert.equal(unknown.attributed, "0");
  sql(`INSERT INTO ai_account(provider_id,login_label,ownership)
    SELECT id,'official@daily.example.test','company' FROM provider WHERE code='openai';
    INSERT INTO openai_account_daily_token(account_id,usage_day,token_count,finalized)
    SELECT id,${today}-n,0,true FROM ai_account CROSS JOIN generate_series(1,3) n
    WHERE login_label='official@daily.example.test'`);
  assert.deepEqual(await idleLabels(), ["official@daily.example.test"]);
  const idle = (await read()).find(item => item.label === "official@daily.example.test");
  assert.ok(idle.accountId);
  assert.equal(idle.subscriptionId, null);
  sql(`INSERT INTO openai_account_daily_token(account_id,usage_day,token_count,finalized)
    VALUES(${idle.accountId},${today},1,false)`);
  assert.deepEqual(await idleLabels(), []);
  sql(`DELETE FROM openai_account_daily_token WHERE account_id=${idle.accountId} AND usage_day=${today}`);
  assert.deepEqual(await idleLabels(), ["official@daily.example.test"]);
  const request = { key: idle.key, state: "done", note: "已核实账号近三天无用量" };
  const responses = await Promise.all([send(tasksPath + "/resolve", request), send(tasksPath + "/resolve", request)]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.equal((await send(tasksPath + "/resolve", { ...request, note: "不同处理结果" })).status, 409);
  assert.deepEqual(await idleLabels(), []);
  assert.equal((await read()).find(item => item.key === idle.key).note, request.note);
  assert.equal(sql(`SELECT count(*) FROM audit_event WHERE action='bootstrap_admin.resolve_subscription_task' AND changes->>'Key'='${idle.key}'`), "1");
  console.log("PASS: idle accounts require three complete zero-use days, include finalized official usage, and retain a single processed record.");
  console.log("PASS: stored Shanghai daily account totals, idempotent refresh, shared-device aggregation, zero vs missing evidence, and idle removal after late data.");
  console.log("PASS: Token report reconciles shared accounts, device filters, weekly/monthly totals, drilldown and unassigned usage.");
}

(async () => {
  assert.equal((await fetch(base + tasksPath)).status, 401);
  const labels = ["待办测试空席", "待办测试个人", "待办测试团队", "待办测试已支出", "待办测试续费", "待办测试已关闭", "待办测试旧席位", "待办测试报销未关联"];
  sql(`BEGIN;
  INSERT INTO person(employee_no,display_name,joined_on,left_on) VALUES
    ('TASK-USER','待办测试在职',${today}-100,NULL),('TASK-LEFT','待办测试离职',${today}-100,${today}-6);
  INSERT INTO subscription(provider_id,label,purchased_on,service_ends_on,auto_renew)
  SELECT p.id,x.label,${today}-50,${today}+10,x.renew
  FROM provider p CROSS JOIN (VALUES ${labels.map((label, index) => `('${label}',${index === 4 ? "true" : "false"})`).join(",")}) x(label,renew)
  WHERE p.code='cursor';
  INSERT INTO subscription_term(subscription_id,valid_from,plan_label,access_mode,seat_capacity,cycle_months,price,currency,funding,payer_person_id)
  SELECT s.id,s.purchased_on,'待办测试套餐',CASE WHEN s.label='待办测试团队' THEN 'team_seats' ELSE 'individual' END,
   CASE WHEN s.label='待办测试团队' THEN 2 ELSE 1 END,3,100,'CNY',
   CASE WHEN s.label IN ('待办测试个人','待办测试报销未关联','待办测试已支出','待办测试续费','待办测试已关闭') THEN 'employee_reimbursed' ELSE 'company' END,
   CASE WHEN s.label IN ('待办测试个人','待办测试报销未关联') THEN active.id WHEN s.label IN ('待办测试已支出','待办测试续费','待办测试已关闭') THEN former.id END
  FROM subscription s CROSS JOIN person active CROSS JOIN person former
  WHERE s.label LIKE '待办测试%' AND active.employee_no='TASK-USER' AND former.employee_no='TASK-LEFT';
  INSERT INTO seat_assignment(subscription_id,seat_no,reserved_for,starts_at)
  SELECT s.id,1,p.id,CASE WHEN s.label='待办测试旧席位' THEN now()-interval '40 days' ELSE now() END
  FROM subscription s CROSS JOIN person p
  WHERE s.label IN ('待办测试个人','待办测试团队','待办测试旧席位') AND p.employee_no='TASK-USER';
  INSERT INTO charge(term_id,entry_key,service_from,service_to,amount,vendor_paid_on,reimbursed_on)
  SELECT t.id,'task-test-payment',s.purchased_on,s.service_ends_on,100,${today}-2,${today}-1
  FROM subscription_term t JOIN subscription s ON s.id=t.subscription_id WHERE s.label='待办测试已支出';
  INSERT INTO wallet_entry(charge_id) SELECT id FROM charge WHERE entry_key='task-test-payment';
  COMMIT;`);

  const items = await read();
  const by = (kind, label) => items.find((item) => item.kind === kind && item.label === label);
  assert.ok(!items.some(item => item.kind === "vacant"));
  assert.equal(by("idle", "待办测试空席"), undefined);
  assert.equal(by("idle", "待办测试旧席位"), undefined);
  assert.equal(by("idle", "待办测试个人"), undefined);
  const pair = items.filter((item) => item.kind === "duplicate" && [item.label, item.relatedLabel].includes("待办测试团队") && [item.label, item.relatedLabel].includes("待办测试个人"));
  assert.equal(pair.length, 1);
  assert.ok(pair[0].reason.includes("待办测试在职"));
  assert.ok(items.some((item) => item.kind === "duplicate" && [item.label, item.relatedLabel].includes("待办测试团队") && [item.label, item.relatedLabel].includes("待办测试报销未关联")));
  assert.ok(by("offboard", "待办测试已支出").reason.includes("最近一笔"));
  const renewal = by("offboard", "待办测试续费");
  assert.ok(renewal.reason.includes("登记为自动续费"));
  assert.equal(by("offboard", "待办测试已关闭"), undefined);
  sql(`INSERT INTO work_item(kind,subscription_id,state,resolution,closed_at,dedup_key)
    SELECT 'review',id,'cancelled','历史空席处理记录',now(),'subscription-check:vacant:'||md5(id::text)
    FROM subscription WHERE label='待办测试空席'`);
  const previous = (await read()).find(item => item.note === "历史空席处理记录");
  assert.equal(previous.kind, "idle");
  assert.equal(previous.state, "cancelled");

  const teamId = sql("SELECT id FROM subscription WHERE label='待办测试团队'");
  const vacancy = async () => (await read()).filter(item =>
    item.kind === "idle" && String(item.subscriptionId) === teamId && !item.state);
  assert.deepEqual(await vacancy(), []);
  assert.equal((await send("/v1/admin/subscriptions/" + teamId + "/post", {
    paidOn: sql("SELECT " + today),
  })).status, 200);
  const [partlyAssigned] = await vacancy();
  assert.match(partlyAssigned.reason, /CNY 100，2 个席位中有 1 个未分配/);
  sql("UPDATE seat_assignment SET ends_at=now() WHERE subscription_id=" + teamId);
  const [allEmpty] = await vacancy();
  assert.match(allEmpty.reason, /2 个席位中有 2 个未分配/);
  assert.notEqual(partlyAssigned.key, allEmpty.key);
  assert.equal((await send(tasksPath + "/resolve", {key: allEmpty.key, state: "cancelled", note: "已核实，暂时预留"})).status, 200);
  assert.deepEqual(await vacancy(), []);
  sql("INSERT INTO seat_assignment(subscription_id,seat_no,reserved_for,starts_at) SELECT " + teamId + ",n,p.id,now() FROM person p CROSS JOIN generate_series(1,2) n WHERE p.employee_no='TASK-USER'");
  assert.deepEqual(await vacancy(), []);
  sql("UPDATE seat_assignment SET ends_at=now() WHERE subscription_id=" + teamId + " AND ends_at IS NULL");
  assert.match((await vacancy())[0].reason, /2 个席位中有 2 个未分配/);
  console.log("PASS: posted vacant seats appear under idle, update on allocation and release, and support review.");

  const renewalPath = `/v1/admin/subscriptions/${renewal.subscriptionId}/renewal`;
  assert.equal((await send(renewalPath, { status: "off" })).status, 200);
  const after = await read();
  assert.equal(after.some((item) => item.key === renewal.key), false);
  assert.ok(after.some((item) => item.key === by("offboard", "待办测试已支出").key));
  assert.equal(sql("SELECT count(*) FROM wallet_entry w JOIN charge c ON c.id=w.charge_id WHERE c.entry_key='task-test-payment'"), "1");
  console.log("PASS: task scope, old vacant-seat history, duplicate pair, offboarding evidence and recorded renewal.");
  await checkDailyUsage();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
