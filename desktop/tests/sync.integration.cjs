const assert = require("node:assert/strict");
const { passwordSession } = require("./employee-auth-fixture.cjs");
const {
  generateKeyPairSync,
  createHash,
  sign,
  randomUUID,
} = require("node:crypto");
const base = process.env.TEAM_TEST_URL,
  admin = process.env.TEAM_TEST_ADMIN_KEY;
if (!base || !admin) throw Error("Test server and test administrator required");
const key = generateKeyPairSync("ed25519"),
  install = randomUUID();
async function post(path, body, headers = {}) {
  const r = await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return [r.status, await r.json()];
}
function signedPost(path, body, signer, installID, token = "") {
  const time = String(Math.floor(Date.now() / 1000));
  const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return post(path,body,{
    "X-Install":installID, "X-Time":time,
    ...(token ? { Authorization: "Bearer "+token } : {}),
    "X-Signature":sign(null,Buffer.from([installID,"POST",path,time,digest].join("\n")),signer).toString("base64"),
  });
}
const tokens = new Map();
function sync(batch, signer=key.privateKey, installID=install) {
  return signedPost("/v1/device-sync",batch,signer,installID,tokens.get(installID));
}
function profile(pair,host) {
  return {host,os:"windows",userLabel:"employee",osVersion:"test",version:"0.1.0",
    publicKey:Buffer.from(pair.publicKey.export({format:"jwk"}).x,"base64url").toString("base64")};
}
const adminHeader={Authorization:"Bearer "+admin};
const write=(path,body)=>post("/v1/admin/"+path,body,adminHeader);
async function read(path) {
  const response=await fetch(base+"/v1/admin/"+path,{headers:adminHeader});
  assert.equal(response.status,200);
  return response.json();
}
const today=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai"}).format(new Date());
async function signIn(person, signer=key.privateKey, instance=install) {
  const token = await passwordSession(async (payload) => {
    const [status, body] = await signedPost("/v1/employee/identity", payload, signer, instance);
    assert.equal(status, 200);
    return body;
  }, person);
  tokens.set(instance, token);
}

(async () => {
  const registration="/v1/device-registration";
  const info=profile(key,"fixture-win");
  assert.equal((await post(registration,info))[0],401);
  assert.equal((await signedPost(registration,info,generateKeyPairSync("ed25519").privateKey,install))[0],401);
  const [created,registered]=await signedPost(registration,info,key.privateKey,install);
  assert.equal(created,200);
  assert.deepEqual(await signedPost(registration,info,key.privateKey,install),[200,registered]);
  assert.equal((await signedPost(registration,info,key.privateKey,randomUUID()))[0],409);
  assert.equal((await read("directory")).devices.find((item)=>item.id===registered.deviceId).personId,null);
  const report = {
    tool: "codex",
    eventID: randomUUID(),
    observedAt: new Date().toISOString(),
    status: "signed_in",
    login: "sample@example.org",
    plan: "plus",
    version: "1.0",
  };
  const batch = { opID: randomUUID(), reports: [report] };
  assert.equal((await sync({ ...batch, autoAssigned: true }))[0], 401);
  assert.equal(
    (await sync(batch, generateKeyPairSync("ed25519").privateKey))[0],
    401,
  );
  assert.equal(
    (
      await sync({
        ...batch,
        reports: [report, { ...report, tool: "unsupported" }],
      })
    )[0],
    400,
  );
  const firstReceipt = (await sync(batch))[1];
  assert.equal(firstReceipt.status, "accepted");
  assert.deepEqual(firstReceipt.reportedAccounts, [{ eventId: report.eventID, confirmedAt: null, blocked: false, registered: false }]);
  assert.equal((await sync(batch))[1].status, "duplicate");
  const yesterday = new Date(Date.now() - 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const coverage = { opID: randomUUID(), usageCoverage: [{ tool: "codex", day: yesterday }] };
  assert.equal((await sync({ ...coverage, usageCoverage: [{ tool: "codex", day: today }] }))[0], 400);
  assert.equal((await sync(coverage))[1].usageCoverageAccepted, true);
  assert.equal((await sync(coverage))[1].status, "duplicate");
  const firstReport=(await read("inventory")).find((row)=>row.InstallID===install);
  assert.equal(firstReport.EmployeeNo,"");
  assert.equal(firstReport.Login,report.login);
  const [createdPerson,initialOwner]=await write("people",{no:"TEST1",name:"联调员工",joined:today});
  assert.equal(createdPerson,200);
  initialOwner.no = "TEST1";
  await signIn(initialOwner);
  assert.equal((await write("devices/"+registered.deviceId+"/edit",{
    label:info.host,os:"windows",personId:initialOwner.id,
  }))[0],200);
  const notAssigned = { ...report, eventID: randomUUID(), observedAt: new Date(Date.now() + 5).toISOString(), login: "unassigned-auto@example.test" };
  const [autoStatus, autoReceipt] = await sync({ opID: randomUUID(), reports: [notAssigned], autoAssigned: true });
  assert.equal(autoStatus, 200);
  assert.ok(!autoReceipt.reportedAccounts?.some(row => row.eventId === notAssigned.eventID));
  assert.ok(!(await read("inventory")).some(row => row.Login === notAssigned.login));

  assert.equal(
    (
      await sync({
        opID: randomUUID(),
        reports: [
          {
            ...report,
            eventID: randomUUID(),
            observedAt: "2025-01-01T00:00:00Z",
            status: "signed_out",
            login: "",
            plan: "",
          },
        ],
      })
    )[0],
    200,
  );
  const instant = Date.now() + 10,
    stamp = (ms) => new Date(ms).toISOString();
  const recorded = {
    tool: "codex",
    key: "a".repeat(64),
    at: stamp(instant + 50),
    input: 12,
    read: 4,
    output: 4,
    write: 0,
    total: 20,
  };
  const later = {
    ...report,
    eventID: randomUUID(),
    observedAt: stamp(instant + 100),
    confirmedAt: stamp(instant),
  };
  assert.equal(
    (
      await sync({
        opID: randomUUID(),
        reports: [
          { ...report, eventID: randomUUID(), observedAt: stamp(instant), confirmedAt: stamp(instant) },
          later,
        ],
        usage: [recorded],
      })
    )[0],
    200,
  );
  assert.equal(
    (
      await sync({
        opID: randomUUID(),
        usage: [
          recorded,
          { ...recorded, key: "b".repeat(64), at: "2020-01-01T01:00:00Z" },
        ],
      })
    )[0],
    200,
  );
  const overviewURL = base + "/v1/admin/overview";
  assert.equal((await fetch(overviewURL)).status, 401);
  const overview = await (
    await fetch(overviewURL, { headers: { Authorization: "Bearer " + admin } })
  ).json();
  assert.deepEqual(
    overview.usage.map((r) => [r.employee, r.login, r.tokens]),
    [["TEST1", report.login, "20"]],
  );
  const analyticsQuery = new URLSearchParams({ start: today, end: today, grain: "day", group: "person", sort: "date", page: "1" });
  const analyticsURL = base + "/v1/admin/token-usage?" + analyticsQuery;
  assert.equal((await fetch(analyticsURL)).status, 401);
  const analytics = await fetch(analyticsURL, { headers: adminHeader });
  assert.equal(analytics.status, 200, analytics.ok ? "" : await analytics.text());
  const dashboard = await analytics.json();
  assert.equal(dashboard.total, "20");
  assert.equal(dashboard.attributed, "20");
  assert.deepEqual(dashboard.ranking.map(row => [row.label, row.tokens]), [["联调员工", "20"]]);
  assert.equal(dashboard.details[0].deviceId, String(registered.deviceId));
  assert.equal(dashboard.details[0].login, report.login);
  const catalog = await read("accounts");
  const chatGPT = catalog.tools.find((tool) => tool.name === "ChatGPT");
  const gemini = catalog.tools.find((tool) => tool.name === "Gemini");
  analyticsQuery.set("group", "product");
  analyticsQuery.set("product", String(chatGPT.providerId));
  const productReport = await read("token-usage?" + analyticsQuery);
  assert.deepEqual(productReport.ranking.map(row => [row.key, row.tokens]), [[String(chatGPT.providerId), "20"]]);
  assert.equal(productReport.details[0].tool, "Codex CLI");
  analyticsQuery.set("product", String(gemini.providerId));
  const otherProduct = await read("token-usage?" + analyticsQuery);
  assert.deepEqual(otherProduct.details, []);
  const list = await (
    await fetch(base + "/v1/admin/inventory", {
      headers: { Authorization: "Bearer " + admin },
    })
  ).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].Status, "signed_in");
  assert.equal(list[0].Login, "sample@example.org");
  assert.equal((await fetch(base + "/v1/admin/inventory")).status,401);
  assert.equal((await fetch(base + "/v1/admin/invites", {method:"POST",headers:adminHeader,body:"{}"})).status,404);
  console.log("PASS: automatic registration, unassigned upload, assignment, signatures, durable retries and administrator access scope.");

  const person = {no:"STAFF-VERIFY",name:"员工台账验收",job:"设计",joined:today};
  const [staffCreated,staff] = await write("people",person);
  assert.equal(staffCreated,200);
  assert.equal((await write("people",person))[0],409);
  assert.equal((await write("people/"+staff.id+"/edit",{...person,job:"资深设计"}))[0],200);

  const manualInput={label:"预登记设备",asset:"ASSET-MANUAL-TEST",os:"windows",personId:staff.id};
  const [manualStatus,manualDevice]=await write("devices",manualInput);
  assert.equal(manualStatus,200);
  assert.equal((await write("devices",manualInput))[0],409);
  assert.equal((await read("directory")).devices.find((row)=>row.id===manualDevice.id).bound,false);

  async function registeredAsset(asset) {
    const pair=generateKeyPairSync("ed25519"), instance=randomUUID();
    const request=profile(pair,asset);
    const [status,device]=await signedPost(registration,request,pair.privateKey,instance);
    assert.equal(status,200);
    assert.equal((await write("devices/"+device.deviceId+"/edit",{label:asset,asset,os:"windows",personId:staff.id}))[0],200);
    const report={tool:"codex",eventID:randomUUID(),observedAt:new Date().toISOString(),
      status:"signed_out",login:"",plan:"",version:"test"};
    assert.equal((await sync({opID:randomUUID(),reports:[report]},pair.privateKey,instance))[0],200);
    return {id:device.deviceId,pair,instance,request};
  }
  const laptop=await registeredAsset("ASSET-VERIFY-01");
  const spare=await registeredAsset("ASSET-VERIFY-02");
  assert.equal((await read("directory")).people.find((row)=>row.id===staff.id).job,"资深设计");
  assert.equal((await write("devices/"+laptop.id+"/edit",{label:"改名后的设备",asset:"ASSET-VERIFY-01",os:"windows",personId:staff.id}))[0],200);
  assert.equal((await write("devices/"+laptop.id+"/deactivate",{}))[0],200);
  assert.equal((await write("devices/"+laptop.id+"/deactivate",{}))[0],200);
  assert.equal((await sync({opID:randomUUID(),reports:[]},laptop.pair.privateKey,laptop.instance))[0],401);
  assert.equal((await signedPost(registration,laptop.request,laptop.pair.privateKey,laptop.instance))[0],409);
  assert.equal((await sync({opID:randomUUID(),reports:[]},spare.pair.privateKey,spare.instance))[0],200);
  assert.equal((await write("people/"+staff.id+"/offboard",{left:today}))[0],200);
  const [syncStatus, offboardedDevice] = await sync({opID:randomUUID(),reports:[]},spare.pair.privateKey,spare.instance);
  assert.equal(syncStatus, 200);
  assert.equal(offboardedDevice.assignedName, "");
  const after = await read("directory");
  assert.equal(after.people.find((row)=>row.id===staff.id).offboarded,true);
  assert.equal(after.devices.find((row)=>row.id===laptop.id).label,"改名后的设备");
  assert.equal(after.devices.find((row)=>row.id===laptop.id).retired,true);
  assert.equal(after.devices.find((row)=>row.id===spare.id).retired,false);
  assert.equal(after.devices.find((row)=>row.id===spare.id).personId,staff.id);
  const reported = (await read("inventory")).filter((row)=>row.EmployeeNo===person.no);
  assert.equal(reported.length,2);
  assert.ok(reported.every((row)=>row.Status==="signed_out"));
  assert.equal(reported.find(row => row.InstallID === laptop.instance).InactiveBinding, true);
  assert.equal(reported.find(row => row.InstallID === spare.instance).InactiveBinding, false);
  assert.equal((await fetch(base+"/v1/admin/directory")).status,401);
  const handover={label:"移交后的设备",asset:"ASSET-VERIFY-02",os:"windows",personId:initialOwner.id};
  assert.equal((await write("devices/"+spare.id+"/edit",handover))[0],200);
  const [resumed,ack]=await sync({opID:randomUUID(),reports:[]},spare.pair.privateKey,spare.instance);
  assert.equal(resumed,200);
  assert.equal(ack.assignedName,"联调员工");
  console.log("PASS: independent asset records, deactivation, offboarding and automatic reporting after reassignment.");

  const { tools } = await read("accounts");
  const codexTool = tools.find((tool) => tool.name === "Codex CLI").id;
  const datesLogin = "private-dates@example.org";
  const [accountStatus, datesAccount] = await write("accounts", {
    tool: codexTool, login: datesLogin, owner: initialOwner.id, ownership: "personal", mode: "individual",
    purchase: { plan: "ChatGPT Plus", price: "20", currency: "USD", funding: "employee_self", payer: initialOwner.id,
      cycle: 1, seats: 1, purchasedOn: "2025-01-31" },
  });
  assert.equal(accountStatus, 200);
  const accountRanking = new URLSearchParams({ start: today, end: today, grain: "day", group: "account", sort: "date", page: "1" });
  const ranked = await read("token-usage?" + accountRanking);
  assert.equal(ranked.ranking.find(row => row.label === datesLogin)?.tokens, "0");
  assert.equal(ranked.total, "20");
  assert.equal(ranked.accounts, 1);
  assert.ok(ranked.details.every(row => row.login !== datesLogin));
  accountRanking.set("account", JSON.stringify(["OpenAI", datesLogin]));
  const onlyZero = await read("token-usage?" + accountRanking);
  assert.deepEqual(onlyZero.ranking.map(row => [row.label, row.tokens]), [[datesLogin, "0"]]);
  assert.equal(onlyZero.detailCount, 0);
  assert.equal(onlyZero.observedDays, 0);
  accountRanking.set("provider", String(gemini.providerId));
  assert.deepEqual((await read("token-usage?" + accountRanking)).ranking, []);
  const datesBatch = () => ({ opID: randomUUID(), reports: [{ ...report, eventID: randomUUID(), observedAt: new Date().toISOString(), login: datesLogin }] });
  const ownerReport = datesBatch();
  const expectedDates = [{ eventId: ownerReport.reports[0].eventID, purchased: "2025-01-31", expiry: "2025-02-28" }];
  assert.deepEqual((await sync(ownerReport, spare.pair.privateKey, spare.instance))[1].subscriptions, expectedDates);
  assert.deepEqual((await sync(ownerReport, spare.pair.privateKey, spare.instance))[1].subscriptions, expectedDates);
  await signIn(initialOwner, spare.pair.privateKey, spare.instance);
  const refreshedLogin = datesBatch();
  assert.equal((await sync({ ...refreshedLogin, autoAssigned: true }, spare.pair.privateKey, spare.instance))[0], 200);
  const officialBatch = {
    opID: randomUUID(),
    openAIUsage: { login: datesLogin, usage: [{ day: today, tokens: 15 }] },
  };
  assert.equal((await sync(officialBatch))[0], 403);
  assert.deepEqual(await sync(officialBatch, spare.pair.privateKey, spare.instance), [200, { changedDays: 1 }]);
  assert.equal((await read(`accounts/${datesAccount.id}/daily-usage`)).find(row => row.day === today).officialTokens, "15");
  const outsider = generateKeyPairSync("ed25519"), outsiderInstall = randomUUID();
  const [newDeviceStatus, newDevice] = await signedPost(registration, profile(outsider,"dates-unassigned"), outsider.privateKey, outsiderInstall);
  assert.equal(newDeviceStatus, 200);
  assert.deepEqual((await sync(datesBatch(), outsider.privateKey, outsiderInstall))[1].subscriptions, []);
  const [otherStatus, other] = await write("people", { no: "DATES-OTHER", name: "订阅权限验收", joined: today });
  assert.equal(otherStatus, 200);
  assert.equal((await write(`devices/${newDevice.deviceId}/edit`, { label: "dates-other", os: "windows", personId: other.id }))[0], 200);
  assert.deepEqual((await sync(datesBatch(), outsider.privateKey, outsiderInstall))[1].subscriptions, []);
  assert.equal((await write(`devices/${spare.id}/edit`, { label: "dates-reassigned", os: "windows", personId: other.id }))[0], 200);
  assert.deepEqual((await sync(ownerReport, spare.pair.privateKey, spare.instance))[1].subscriptions, []);
  assert.equal((await write("accounts/retire", { id: datesAccount.id, provider: "OpenAI", login: datesLogin }))[0], 200);
  console.log("PASS: subscription dates from the registered account, duplicate replay, unassigned and different-owner scope, and handover.");

  const spareSync = (payload) => sync(payload, spare.pair.privateKey, spare.instance);
  const readCustody = async () => {
    const [status, result] = await spareSync({ probe: true });
    assert.equal(status, 200);
    assert.equal(result.status, "current");
    assert.ok(result.custodyId);
    return result.custodyId;
  };
  const moveDevice = async (personId) => {
    assert.equal((await write(`devices/${spare.id}/edit`, {
      label: "领用时段验收设备", os: "windows", personId,
    }))[0], 200);
  };
  const currentAndHistory = async () => {
    const all = (await read("inventory")).filter((r) => r.InstallID === spare.instance && r.Login === report.login);
    return [all.find((r) => !r.InactiveBinding), all.filter((r) => r.PriorCustody)];
  };
  other.no = "DATES-OTHER";
  await signIn(other, spare.pair.privateKey, spare.instance);
  const beforeHandover = await readCustody();
  const original = {
    ...report, eventID: randomUUID(), observedAt: new Date().toISOString(),
    confirmedAt: new Date().toISOString(), custodyID: beforeHandover,
  };
  const savedConfirmation = { opID: randomUUID(), reports: [original] };
  assert.equal((await spareSync(savedConfirmation))[0], 200);
  assert.equal(Date.parse((await currentAndHistory())[0].ConfirmedAt), Date.parse(original.confirmedAt));
  const repeatedObservation = { ...original, eventID: randomUUID(), confirmedAt: undefined, custodyID: undefined,
    observedAt: new Date(Math.max(Date.now(), Date.parse(original.confirmedAt) + 1)).toISOString() };
  const [repeatStatus, repeatReceipt] = await spareSync({ opID: randomUUID(), reports: [repeatedObservation] });
  assert.equal(repeatStatus, 200);
  assert.equal(Date.parse(repeatReceipt.reportedAccounts.find(row => row.eventId === repeatedObservation.eventID).confirmedAt), Date.parse(original.confirmedAt));
  assert.equal((await currentAndHistory())[0].ObservationID, repeatedObservation.eventID);

  await moveDevice(initialOwner.id);
  const afterHandover = await readCustody();
  assert.notEqual(afterHandover, beforeHandover);
  let [current, previous] = await currentAndHistory();
  assert.equal(current.EmployeeNo, "TEST1");
  assert.equal(current.ConfirmedAt, null);
  assert.deepEqual(previous.map((r) => [r.EmployeeNo, Date.parse(r.ConfirmedAt)]), [
    ["DATES-OTHER", Date.parse(original.confirmedAt)],
  ]);
  assert.equal((await spareSync(savedConfirmation))[0], 403);
  await signIn(initialOwner, spare.pair.privateKey, spare.instance);
  assert.equal((await spareSync(savedConfirmation))[1].status, "duplicate");
  const carried = { ...original, eventID: randomUUID(), observedAt: new Date().toISOString() };
  assert.equal((await spareSync({ opID: randomUUID(), reports: [carried] }))[0], 200);
  assert.equal((await currentAndHistory())[0].ConfirmedAt, null);

  const freshAt = new Date(Math.max(Date.now(), Date.parse(carried.observedAt) + 1)).toISOString();
  const fresh = {
    ...carried, eventID: randomUUID(), observedAt: freshAt,
    confirmedAt: freshAt, custodyID: afterHandover,
  };
  const [blockedStatus, blocked] = await spareSync({ opID: randomUUID(), reports: [fresh] });
  assert.equal(blockedStatus, 200);
  assert.ok(blocked.blockedReports.some((row) => row.eventId === fresh.eventID));
  assert.equal((await currentAndHistory())[0].ConfirmedAt, null);
  const cleanup = (await read("tasks")).find((row) => row.kind === "cleanup" && row.deviceId === spare.id && row.label === report.login && !row.state);
  assert.ok(cleanup);
  const nextTimestamp = () => new Date(Math.max(Date.now(), Date.parse(fresh.observedAt) + 1)).toISOString();
  assert.equal((await spareSync({ opID: randomUUID(), reports: [{ ...fresh, eventID: randomUUID(), observedAt: nextTimestamp(),
    status: "signed_out", login: "", plan: "", confirmedAt: undefined, custodyID: undefined }] }))[0], 200);
  assert.equal((await write("tasks/resolve", { key: cleanup.key, state: "done", note: "测试设备确认已退出" }))[0], 200);
  const reconfirmedAt = new Date(Math.max(Date.now()+1, Date.parse(nextTimestamp())+1)).toISOString();
  fresh.eventID = randomUUID();
  fresh.observedAt = reconfirmedAt;
  fresh.confirmedAt = reconfirmedAt;
  assert.equal((await spareSync({ opID: randomUUID(), reports: [fresh] }))[0], 200);
  [current, previous] = await currentAndHistory();
  assert.equal(Date.parse(current.ConfirmedAt), Date.parse(fresh.confirmedAt));
  assert.deepEqual(previous.map((r) => r.ObservationID), [repeatedObservation.eventID]);
  await moveDevice(other.id);
  [current, previous] = await currentAndHistory();
  assert.equal(current.EmployeeNo, "DATES-OTHER");
  assert.equal(current.ConfirmedAt, null);
  assert.deepEqual(new Set(previous.map((r) => r.ObservationID)), new Set([repeatedObservation.eventID, fresh.eventID]));
  console.log("PASS: handover preserves former confirmations, blocks inherited login until cleanup, and requires fresh confirmation.");
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
