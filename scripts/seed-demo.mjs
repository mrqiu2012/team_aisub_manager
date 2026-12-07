import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";

const url = process.env.TEAM_DEMO_URL;
const token = process.env.TEAM_DEMO_TOKEN;
if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(url ?? "") ||
    !/^[a-f0-9]{64}$/.test(token ?? "") || !process.env.TEAM_ADMIN_KEY) {
  throw Error("缺少独立演示会话，无法载入样例");
}

async function request(route, body, headers) {
  const response = await fetch(url + route, {
    method: body === undefined ? "GET" : "POST",
    body,
    headers: { "Content-Type": "application/json", "X-Team-Demo": token, ...headers },
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  const result = await response.json();
  if (!response.ok) throw Error(`${route}：${result.error ?? response.status}`);
  return result;
}
const admin = (route, data) => request("/v1/admin/" + route, data === undefined ? undefined : JSON.stringify(data),
  { Authorization: "Bearer " + process.env.TEAM_ADMIN_KEY });
if ((await request("/health")).mode !== "demo") throw Error("演示服务校验失败");

const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });
const today = date.format(new Date());
const joined = "2025-01-06";
const [lin, zhou, , shen, chen, liang, yao, gu] = await Promise.all([
  ["林予安", "后端研发"], ["周清禾", "产品设计"], ["许以宁", "新入职研发", today],
  ["沈知远", "前端研发"], ["陈昱宁", "技术负责人"], ["梁文静", "运营"],
  ["姚书言", "测试工程师"], ["顾言舟", "项目交接"],
].map(([name, job, start = joined], index) => admin("people", {
  no: "DEMO-" + String(index + 1).padStart(2, "0"), name, job, joined: start,
})));
const { tools } = await admin("accounts");
const tool = name => tools.find(item => item.name === name).id;
const dayAt = offset => {
  const value = new Date(today + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
};
function expiryPurchase(offsets) {
  for (const offset of offsets) {
    const end = new Date(dayAt(offset) + "T00:00:00Z");
    const day = end.getUTCDate();
    const month = end.getUTCMonth();
    end.setUTCMonth(month - 1);
    if (end.getUTCDate() === day) return end.toISOString().slice(0, 10);
  }
  throw Error("无法生成演示账期");
}

async function addAccount({ name, login, plan, price, person, extra, paidOn, purchasedOn = today,
  funding = "company", cycle = 1, seats = 1, mode = "individual" }) {
  const toolID = tool(name);
  const account = await admin("accounts", { tool: toolID, login, mode, ownership: "company",
    currentUser: person?.id ?? 0, registeredBy: person?.id ?? 0, method: "email" });
  if (extra) await admin(`accounts/${account.id}/members`, {
    expected: [person.id], members: [person.id, extra.id],
  });
  if (!plan) return account;
  const sub = await admin("subscriptions", { tool: toolID, accountId: account.id, operation: randomUUID(),
    mode, purchase: { plan, price, currency: "CNY", cycle, seats, funding, purchasedOn, autoRenew: true,
      payer: funding === "employee_reimbursed" ? person.id : 0 } });
  if (paidOn) await admin(`subscriptions/${sub.id}/post`, {
    paidOn, ...(funding === "employee_reimbursed" && { reimbursedOn: dayAt(-1) }),
  });
  return account;
}

const codex = "lin.codex@example.test";
const claude = "zhou.claude@example.test";
const shared = "frontend.shared@example.test";
const chenClaude = "chen.claude@example.test";
const idle = "liang.chatgpt@example.test";
const pending = "yao.claude@example.test";
const guGoogle = "gu.gemini@example.test";
const nearExpiry = expiryPurchase([2, 1, 0, 3]);
const [codexAccount, idleAccount] = await Promise.all([
  addAccount({ name: "ChatGPT", login: codex, plan: "ChatGPT Plus", price: "139", person: lin, paidOn: dayAt(-2), purchasedOn: dayAt(-2) }),
  addAccount({ name: "ChatGPT", login: idle, plan: "ChatGPT Go", price: "59", person: liang, paidOn: dayAt(-3), purchasedOn: dayAt(-3) }),
]);
await Promise.all([
  addAccount({ name: "Claude", login: claude, plan: "Claude Pro", price: "149", person: zhou, paidOn: nearExpiry, purchasedOn: nearExpiry }),
  addAccount({ name: "Gemini", login: "lin.gemini@example.test", plan: "Google AI Pro", price: "129", person: lin }),
  addAccount({ name: "Grok Build", login: shared, plan: "The X Subscription Plus", price: "59", person: shen, extra: gu,
    mode: "shared_login", paidOn: dayAt(-1), purchasedOn: dayAt(-1) }),
  addAccount({ name: "Claude", login: chenClaude, plan: "Claude Max 5×", price: "699", person: chen,
    funding: "employee_reimbursed", paidOn: dayAt(-4), purchasedOn: dayAt(-4) }),
  addAccount({ name: "ChatGPT", login: "chen.workspace@example.test", plan: "ChatGPT Business Standard", price: "529",
    person: chen, mode: "team_seats", seats: 3, paidOn: today, purchasedOn: dayAt(-1) }),
  addAccount({ name: "ChatGPT", login: "lin.backup@example.test", plan: "ChatGPT Plus", price: "139", person: lin, purchasedOn: dayAt(-1) }),
  addAccount({ name: "Gemini", login: guGoogle, plan: "Google AI Pro", price: "129", person: gu, paidOn: today, purchasedOn: dayAt(-9) }),
  addAccount({ name: "Claude", login: pending, person: yao }),
  addAccount({ name: "ChatGPT", login: "onboarding@example.test", plan: "ChatGPT Plus", price: "139" }),
]);
const days = Array.from({ length: 14 }, (_, i) => i + 1);
await Promise.all([
  admin(`accounts/${codexAccount.id}/openai-usage`, { login: codex,
    usage: days.map(i => ({ day: dayAt(-i), tokens: [396000, 548000, 327000, 620000, 140000, 0, 79000][(i - 1) % 7] })) }),
  admin(`accounts/${idleAccount.id}/openai-usage`, { login: idle,
    usage: days.map(i => ({ day: dayAt(-i), tokens: i < 4 ? 0 : 31500 + i * 1000 })) }),
]);

async function sampleDevice({ name, no, person, product, login, plan, total, os = "macos" }) {
  const install = randomUUID();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const send = (route, data) => {
    const body = JSON.stringify(data);
    const stamp = String(Math.floor(Date.now() / 1000));
    const hash = createHash("sha256").update(body).digest("hex");
    return request(route, body, {
      "X-Install": install,
      "X-Time": stamp,
      "X-Signature": sign(null, Buffer.from([install, "POST", route, stamp, hash].join("\n")), privateKey).toString("base64"),
    });
  };
  const { deviceId } = await send("/v1/device-registration", { host: name, os, userLabel: no.toLowerCase(),
    publicKey: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64"), version: "demo" });
  await admin(`devices/${deviceId}/edit`, { label: name, asset: no, os, personId: person.id });
  const observedAt = new Date(Date.now() + 10).toISOString();
  await send("/v1/device-sync", { opID: randomUUID(),
    reports: [{ eventID: randomUUID(), tool: product, status: "signed_in", login, plan, observedAt, confirmedAt: observedAt }],
    usage: total ? [{ Tool: product, Key: createHash("sha256").update(install).digest("hex"), At: observedAt,
      Input: total - 18000, Output: 18000, Total: total }] : [],
  });
}
await Promise.all([
  sampleDevice({ name: "林予安的 Mac", no: "DEMO-MAC-01", person: lin, product: "codex", login: codex, plan: "plus", total: 568000 }),
  sampleDevice({ name: "周清禾的 Mac", no: "DEMO-MAC-02", person: zhou, product: "claude", login: claude, plan: "pro", total: 376000 }),
  sampleDevice({ name: "林予安的 Windows 工作站", no: "DEMO-PC-03", person: lin, product: "codex", login: codex, plan: "plus", total: 252000, os: "windows" }),
  sampleDevice({ name: "沈知远的 Mac", no: "DEMO-MAC-04", person: shen, product: "cursor", login: shared, plan: "plus" }),
  sampleDevice({ name: "陈昱宁的 Mac", no: "DEMO-MAC-05", person: chen, product: "claude", login: chenClaude, plan: "max", total: 803000 }),
  sampleDevice({ name: "姚书言的测试机", no: "DEMO-PC-06", person: yao, product: "claude", login: pending, plan: "pro", total: 215000, os: "windows" }),
  sampleDevice({ name: "顾言舟的交接机", no: "DEMO-MAC-07", person: gu, product: "cursor", login: shared, plan: "plus" }),
  sampleDevice({ name: "顾言舟的 Windows 工作站", no: "DEMO-PC-08", person: gu, product: "antigravity", login: guGoogle, plan: "pro", os: "windows" }),
]);
await admin(`people/${gu.id}/offboard`, { left: dayAt(-1), logoutDevices: true });
