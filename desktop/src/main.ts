import { app, BrowserWindow, dialog, ipcMain, nativeImage, safeStorage } from "electron";
import { DatabaseSync } from "node:sqlite";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { hostname, release, userInfo } from "node:os";
import { join, dirname } from "node:path";
import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { macCredentialPrefix, macStorageKey, openMacCredential, sealMacCredential } from "./macCredentials";
import { collectUsage, initUsage } from "./usage";
import { syncCurrentCodexUsage } from "./codexUsage";
import { accountProducts, detect, detectAccount } from "./detect";
import { isAssignedEmployeeAccount } from "./inventory";
import { performDeviceLogout, performGrokLocalLogout } from "./remoteLogout";
import { antigravityLocalLogout } from "./vendorAccounts";
import type {
  AccountActivityTarget,
  AccountCatalog,
  AccountProduct,
  DeviceLogoutIdentity,
  DeviceLogoutOutcome,
  DeviceLogoutTask,
  DeviceState,
  DeviceSubscriptionDates,
  EmployeeProfile,
  Observation,
  LogQuery,
  TokenUsageQuery,
} from "./types";

const displayName = app.getName();
const storageName = "团队 AI 台账";
const choosingMode = process.argv.includes("--choose-mode");
const demoMode = process.argv.includes("--demo-workspace");
const demoToken = demoMode ? process.env.TEAM_DEMO_TOKEN ?? "" : "";
const demoURL = demoMode ? process.env.TEAM_DEMO_URL ?? "" : "";
const profile = process.env.TEAM_USER_DATA;
if (demoMode && (!/^[a-f0-9]{64}$/.test(demoToken) || !/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(demoURL) ||
    !profile || profile !== join(process.env.TEAM_DEMO_DIRECTORY ?? "", "profile"))) {
  throw Error("请从模拟演示入口启动智订阅");
}
// Keep the existing Linux keyring namespace.
if (process.platform === "linux") app.setName(storageName);
app.setPath("userData", profile || join(app.getPath("appData"), choosingMode ? "智订阅入口" : storageName));
const entry = join(__dirname, "../dist/index.html");
const appIcon = join(__dirname, "../dist/brand.png");
let db: DatabaseSync,
  busy = false,
  syncing = false,
  issue = "",
  rescanForCustody = false,
  reporting = false;
let subscriptions: DeviceSubscriptionDates[] = [];
let reportedAccountIds: string[] = [];
let registeredAccountIds: string[] = [];
let approvedAccountIds: string[] = [];
let blockedReports: string[] = [];
let admin: { url: string; authorization: string } | undefined;
let employeeKey = "";
let employeeRevision = 0;
let recoveringDevice: Promise<void> | undefined;
let scanning: Promise<void> | undefined;
function get(k: string) {
  return (
    (db.prepare("SELECT value FROM setting WHERE key=?").get(k)
      ?.value as string) || ""
  );
}
function set(k: string, v: string) {
  db.prepare(
    "INSERT INTO setting VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run(k, v);
}
let profileKey: Buffer | undefined;
function localCredentialKey() {
  return profileKey ??= macStorageKey(app.getPath("userData"),
    ![get("private"), get("employee-session")].some(value => value.startsWith(macCredentialPrefix)));
}
function encrypt(s: string) {
  if (process.platform === "darwin") return sealMacCredential(s, localCredentialKey());
  if (!safeStorage.isEncryptionAvailable())
    throw Error("系统安全存储暂不可用，请解锁系统后重试");
  return safeStorage.encryptString(s).toString("base64");
}
function decrypt(s: string) {
  if (process.platform === "darwin") return openMacCredential(s, localCredentialKey());
  return safeStorage.decryptString(Buffer.from(s, "base64"));
}
function serverURL(value: string) {
  const u = new URL(value.trim());
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    u.pathname !== "/" ||
    !(
      u.protocol === "https:" ||
      (u.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))
    )
  )
    throw Error("请填写 HTTPS 服务地址，本机测试可用 http://127.0.0.1:18473");
  return u.origin;
}
function configuredServer() {
  if (demoMode) return demoURL;
  if (process.env.TEAM_SERVER_URL) return process.env.TEAM_SERVER_URL;
  try {
    const packaged = JSON.parse(
      readFileSync(join(__dirname, "../team-server.json"), "utf8"),
    );
    return typeof packaged.url === "string" ? packaged.url : "";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "";
    return "http://127.0.0.1:18473";
  }
}
const defaultServer = configuredServer();
const registered = () => get("registered") === "1";
const employeeServer = () => demoMode ? demoURL : get("url") || get("server-override") || defaultServer;
class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
async function request(
  url: string,
  path: string,
  body?: string,
  headers: Record<string, string> = {},
) {
  if (demoMode && url !== demoURL) throw Error("模拟演示仅连接当前演示服务");
  const r = await fetch(url + path, {
    method: body === undefined ? "GET" : "POST",
    body,
    headers: { "Content-Type": "application/json", ...headers, ...(demoMode && { "X-Team-Demo": demoToken }) },
    signal: AbortSignal.timeout(9000),
    redirect: "error",
  });
  const data = await r.json().catch(() => null);
  if (!r.ok || !data)
    throw new RequestError(
      r.status,
      data?.error || "服务器没有返回有效结果（" + r.status + "）",
    );
  return data;
}
const deviceHost = () => demoMode ? "演示电脑" : hostname();
const deviceUser = () => demoMode ? "demo" : userInfo().username;
function state(): DeviceState {
  return {
    url: employeeServer(),
    host: deviceHost(),
    userLabel: deviceUser(),
    system: process.platform === "win32" ? "Windows" : "macOS",
    name: get("name"),
    lastSync: get("lastSync"),
    reports: localReports(),
    subscriptions,
    reportedAccountIds,
    registeredAccountIds,
    approvedAccountIds,
    blockedReports,
    pendingUsage: Number(
      db.prepare("SELECT count(*) n FROM usage_outbox").get()?.n,
    ),
    pending: Number(db.prepare("SELECT count(*) n FROM outbox").get()?.n),
    issue: issue || usageIssue,
    busy: busy || syncing || rescanForCustody,
  };
}
function newInstallationKeys() {
  const pair = generateKeyPairSync("ed25519");
  const secret = encrypt(
    pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  );
  const publicKey = Buffer.from(
    pair.publicKey.export({ format: "jwk" }).x!,
    "base64url",
  ).toString("base64");
  return { secret, publicKey };
}
function ensureInstallationKeys() {
  if (get("private") && get("public") && get("install")) return;
  if (registered()) throw Error("设备签名密钥不可用");
  const { secret, publicKey } = newInstallationKeys();
  db.exec("BEGIN");
  try {
    set("private", secret);
    set("install", randomUUID());
    set("public", publicKey);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// A legacy Mac keeps its installation ID, custody and pending reports. The
// administrator verifies the replacement PUBLIC key on the enrolled machine.
function prepareMacCredentialUpgrade() {
  const legacy = get("private");
  if (process.platform !== "darwin" || !legacy || legacy.startsWith(macCredentialPrefix)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!get("private").startsWith(macCredentialPrefix)) {
      const oldPublic = get("public");
      if (!oldPublic || !get("install")) throw Error("旧设备登记不完整");
      const { secret, publicKey } = newInstallationKeys();
      if (registered()) set("previous-device-public", oldPublic);
      set("public", publicKey);
      set("private", secret);
      set("employee-session", "");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

async function signedRequest(url: string, path: string, body: string, token = "") {
  const stamp = String(Math.floor(Date.now() / 1000));
  const id = get("install");
  const message = [
    id,
    "POST",
    path,
    stamp,
    createHash("sha256").update(body).digest("hex"),
  ].join("\n");
  const signature = sign(
    null,
    Buffer.from(message),
    decrypt(get("private")),
  ).toString("base64");
  return request(url, path, body, {
    "X-Install": id,
    "X-Time": stamp,
    "X-Signature": signature,
    ...(token ? { Authorization: "Bearer " + token } : {}),
  });
}
async function registerDevice(renew = false) {
  if (registered() && !renew && !get("previous-device-public")) return;
  const configured = employeeServer();
  if (!configured) throw Error("请联系管理员核对客户端配置的服务地址");
  const url = serverURL(configured);
  ensureInstallationKeys();
  const result = await signedRequest(
    url,
    "/v1/device-registration",
    JSON.stringify({
      publicKey: get("public"),
      host: deviceHost(),
      os: process.platform === "win32" ? "windows" : "macos",
      userLabel: deviceUser(),
      osVersion: demoMode ? "demo" : release(),
      version: app.getVersion(),
    }),
  );
  if (!Number.isSafeInteger(result.deviceId) || result.deviceId <= 0)
    throw Error("服务未确认设备登记");
  if (url !== serverURL(employeeServer())) throw Error("台账服务地址已变更，请重试");
  db.exec("BEGIN");
  try {
    set("url", url);
    set("registered", "1");
    db.prepare("DELETE FROM setting WHERE key='previous-device-public'").run();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
function sendBatch(body: string, token = "") {
  if (recoveringDevice) throw Error("正在恢复本机登记");
  return signedRequest(
    serverURL(employeeServer()),
    "/v1/device-sync",
    body,
    token,
  );
}
let collecting = false,
  usageIssue = "";
function antigravityOptions() {
  const project = join(__dirname, "../..");
  return {
    pythonScript: app.isPackaged ? join(__dirname, "../antigravity-account-status.py") :
      join(project, "scripts/antigravity-account-status.py"),
    localCli: process.env.TEAM_AGY_EXECUTABLE ||
      (!app.isPackaged && !process.env.TEAM_USER_DATA && process.platform === "darwin"
        ? join(project, ".local/antigravity-probe/agy") : undefined),
    scratch: app.getPath("userData"),
  };
}
async function probeAccount(tool: Observation["tool"], knownVersion?: string, identityOnly = false): Promise<Observation> {
  if (demoMode) {
    const demoLogins: Partial<Record<AccountProduct, { login: string; plan: string }>> = {
      codex: { login: "onboarding@example.test", plan: "plus" },
      claude: { login: "onboarding.claude@example.test", plan: "pro" },
    };
    const account = get("demo-logout:" + tool) === "1" ? undefined : demoLogins[tool];
    return { tool, eventID: randomUUID(), observedAt: new Date().toISOString(),
      status: account ? "signed_in" : "signed_out",
      login: account?.login ?? "", plan: account?.plan ?? "", version: "demo" };
  }
  return detectAccount(tool, { ...antigravityOptions(), identityOnly }, knownVersion);
}
async function reportUsage() {
  if (demoMode || collecting || recoveringDevice || !registered()) return;
  collecting = true;
  try {
    if (
      Number(db.prepare("SELECT count(*) AS n FROM usage_outbox").get()?.n) <
      4000
    )
      await collectUsage(db, Number(get("usage-since")));
    for (let i = 0; i < 48; i++) {
      const pending = db
        .prepare(
          "SELECT tool,key,body FROM usage_outbox ORDER BY rowid LIMIT 48",
        )
        .all();
      if (!pending.length) break;
      const reply = await sendBatch(
        JSON.stringify({
          opID: randomUUID(),
          usage: pending.map((row) => JSON.parse(String(row.body))),
        }),
      );
      if (reply.usageAccepted !== true) throw Error("请更新公司服务后重试");
      db.exec("BEGIN");
      try {
        for (const row of pending)
          db.prepare("DELETE FROM usage_outbox WHERE tool=? AND key=?").run(
            row.tool,
            row.key,
          );
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
    if (!db.prepare("SELECT 1 FROM usage_outbox LIMIT 1").get()) {
      const coverage = db.prepare("SELECT tool,day FROM usage_collection_outbox WHERE sent=0 ORDER BY day,tool LIMIT 32").all();
      if (coverage.length) {
        const reply = await sendBatch(JSON.stringify({ opID: randomUUID(), usageCoverage: coverage }));
        if (reply.usageCoverageAccepted === true) {
          const acknowledge = db.prepare("UPDATE usage_collection_outbox SET sent=1 WHERE tool=? AND day=?");
          for (const item of coverage) acknowledge.run(item.tool, item.day);
        }
      }
    }
    usageIssue = "";
  } catch {
    usageIssue = "Token 用量采集或同步未完成，客户端将自动重试。";
  } finally {
    collecting = false;
  }
}
function applyDeviceStatus(reply: {
  assignedName?: string;
  custodyId?: string;
  custodyStartedAt?: string | null;
  subscriptions?: DeviceSubscriptionDates[];
  reportedAccounts?: { eventId: string; confirmedAt: string | null; registered?: boolean; approved?: boolean }[];
  blockedReports?: { eventId: string }[];
}) {
  if (typeof reply.assignedName === "string") set("name", reply.assignedName);
  if (typeof reply.custodyId === "string") {
    const previous = get("custody");
    // Keep the unassigned period distinct from a profile that has never received a status.
    const current = reply.custodyId || "unassigned";
    if (current !== previous) {
      const reports = localReports();
      const startedAt = Date.parse(reply.custodyStartedAt || "");
      for (const report of reports) {
        // Older profiles have the confirmation time but have no saved custody ID.
        if (!previous && report.confirmedAt && Date.parse(report.confirmedAt) > startedAt) {
          report.custodyID = reply.custodyId;
          continue;
        }
        delete report.confirmedAt;
        delete report.custodyID;
      }
      set("reports", JSON.stringify(reports));
      set("custody", current);
      subscriptions = [];
      reportedAccountIds = [];
      registeredAccountIds = [];
      approvedAccountIds = [];
      rescanForCustody = !!reply.custodyId || !!previous;
    }
  }
  if (Array.isArray(reply.subscriptions)) subscriptions = reply.subscriptions;
  if (Array.isArray(reply.blockedReports)) {
    blockedReports = reply.blockedReports.map((item) => item.eventId);
  }
  if (Array.isArray(reply.reportedAccounts)) {
    const acknowledgements = new Map(reply.reportedAccounts.map(report => [report.eventId, report]));
    reportedAccountIds = [...acknowledgements.keys()];
    registeredAccountIds = reply.reportedAccounts.filter(report => report.registered).map(report => report.eventId);
    approvedAccountIds = reply.reportedAccounts.filter(report => report.approved).map(report => report.eventId);
    const reports = localReports();
    let changed = false;
    for (const report of reports) {
      const ack = acknowledgements.get(report.eventID);
      if (!ack) continue;
      if (ack.confirmedAt && !blockedReports.includes(report.eventID)) {
        if (get("auto-consent:" + report.tool) !== acceptedLogin(report))
          set("consent:" + report.tool, acceptedLogin(report));
        if (report.confirmedAt !== ack.confirmedAt || report.custodyID !== reply.custodyId) {
          report.confirmedAt = ack.confirmedAt;
          report.custodyID = reply.custodyId;
          changed = true;
        }
      } else if (report.confirmedAt) {
        delete report.confirmedAt;
        delete report.custodyID;
        changed = true;
      }
    }
    if (changed) set("reports", JSON.stringify(reports));
  }
}
function scheduleCustodyScan() {
  if (rescanForCustody && !busy && !syncing && !scanning && !recoveringDevice) {
    setImmediate(() => {
      if (rescanForCustody && !busy && !syncing) void backgroundScan();
    });
  }
}
async function sync(probe = false) {
  if (syncing || recoveringDevice) return;
  const pending = db
    .prepare("SELECT id,body FROM outbox ORDER BY rowid LIMIT 32")
    .all();
  if (!pending.length && !probe) return;
  syncing = true;
  let logoutTask: DeviceLogoutTask | undefined;
  try {
    await registerDevice();
    if (!pending.length) {
      const reply = await sendBatch(JSON.stringify({ probe: true, pollLogout: true, opID: randomUUID() }));
      if (reply.status !== "current") return;
      applyDeviceStatus(reply);
      set("lastSync", new Date().toISOString());
      if (Array.isArray(reply.logoutTasks)) logoutTask = reply.logoutTasks[0];
    }
    for (const row of pending) {
      const reply = await sendBatch(String(row.body));
      if (!["accepted", "duplicate"].includes(reply.status))
        throw Error("等待服务器确认");
      db.exec("BEGIN");
      try {
        applyDeviceStatus(reply);
        db.prepare("DELETE FROM outbox WHERE id=?").run(row.id);
        set("lastSync", new Date().toISOString());
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
    issue = "";
  } catch (e) {
    subscriptions = [];
    issue = "等待同步 · " + (e instanceof Error ? e.message : "连接失败");
  } finally {
    syncing = false;
    scheduleCustodyScan();
    if (logoutTask && !busy && !rescanForCustody) void runRemoteLogout(logoutTask);
  }
}
async function scan(changesOnly = false, recheck?: AccountProduct, loginTool?: AccountProduct) {
  if (scanning && !changesOnly) await scanning.catch(() => {});
  if (busy || scanning || recoveringDevice || (changesOnly && rescanForCustody)) return;
  const operation = scanReports(changesOnly, recheck, loginTool);
  scanning = operation;
  try {
    await operation;
  } finally {
    scanning = undefined;
    scheduleCustodyScan();
  }
}
async function scanReports(changesOnly: boolean, recheck?: AccountProduct, loginTool?: AccountProduct) {
  const custody = get("custody");
  const saved = get("reports");
  const snapshot = localReports();
  const products = changesOnly && recheck ? [recheck] : accountProducts;
  const results = await Promise.all(products.map(tool =>
    probeAccount(tool, changesOnly ? snapshot.find(row => row.tool === tool)?.version || undefined : undefined),
  ));
  if (busy || recoveringDevice || saved !== get("reports") || custody !== get("custody")) return;
  rescanForCustody = false;
  const reports = results.flatMap(report => {
    const previous = snapshot.find(row => row.tool === report.tool);
    const exitedIdentity = previous?.manualLogout || previous?.verifiedLogout;
    if (exitedIdentity && previous) {
      const identity = logoutIdentity(report);
      if (!identity || (report.tool !== loginTool && report.cachedIdentity && identity === exitedIdentity)) return [previous];
    }
    return report.tool === "codex" || report.tool === "claude" || report.status !== "not_found" || previous ? [report] : [];
  });
  if (changesOnly) {
    const previous = new Map(localReports().map(report => [report.tool, report]));
    const changed = reports.filter(report => {
      const before = previous.get(report.tool);
      // An unreadable status is not evidence that an account signed out.
      return (report.status === "signed_out" || report.status === "installed" ||
        (report.status === "signed_in" && report.login)) &&
        (before?.status !== report.status || before.login !== report.login || before.plan !== report.plan ||
          before.cachedIdentity !== report.cachedIdentity || before.localAccountId !== report.localAccountId ||
          before.claudeCodeLogin !== report.claudeCodeLogin);
    });
    let quotaChanged = false;
    for (const report of reports) {
      const before = previous.get(report.tool);
      if (!before || before.login !== report.login || before.status !== report.status ||
          JSON.stringify(before.quota) === JSON.stringify(report.quota)) continue;
      previous.set(report.tool, { ...before, quota: report.quota });
      quotaChanged = true;
    }
    if (!changed.length) {
      if (quotaChanged) set("reports", JSON.stringify([...previous.values()]));
      return;
    }
    for (const report of changed) previous.set(report.tool, report);
    queueScanReports([...previous.values()], changed, snapshot);
  } else {
    queueScanReports(reports, reports, snapshot);
  }
  await sync(true);
  if (!changesOnly && !issue) void reportUsage();
}
function localReports(): Observation[] {
  return JSON.parse(get("reports") || "[]");
}
function reportLogin(report: Observation) {
  return report.login.trim().toLowerCase();
}
function acceptedLogin(report: Observation) {
  return JSON.stringify([get("custody"), reportLogin(report)]);
}
function wireObservation({ quota: _quota, cachedIdentity: _cached, localAccountId: _id, claudeCodeLogin: _login, manualLogout, verifiedLogout: _verified, ...observation }: Observation) {
  return { ...observation, ...(manualLogout ? { manualLogout: true } : {}) };
}
function logoutIdentity(report: Observation) {
  return reportLogin(report) || (report.localAccountId ? `id:${report.localAccountId}` : "");
}
function queueScanReports(snapshot: Observation[], reports: Observation[], previous: Observation[]) {
  const outgoing = reports.flatMap((report): Observation[] => {
    if (report.status === "signed_out") {
      if ((report.manualLogout || report.verifiedLogout) && previous.some(row => row.eventID === report.eventID)) return [];
      set("consent:" + report.tool, "");
      set("auto-consent:" + report.tool, "");
      return [report];
    }
    if (report.status !== "signed_in" || !report.login) return [report];
    const consent = get("consent:" + report.tool);
    if (consent && consent === acceptedLogin(report)) return [{ ...report, custodyID: get("custody") }];
    const before = previous.find(row => row.tool === report.tool);
    if (before?.status === "signed_in" && reportLogin(before) !== reportLogin(report) &&
        (consent === acceptedLogin(before) || get("auto-consent:" + report.tool) === acceptedLogin(before) ||
          reportedAccountIds.includes(before.eventID))) {
      // Close the previously reported login without disclosing the new one.
      set("consent:" + report.tool, "");
      set("auto-consent:" + report.tool, "");
      return [{ ...report, eventID: randomUUID(), status: "signed_out", login: "", plan: "" }];
    }
    return [];
  });
  queueReports(snapshot, outgoing);
}
function queueReports(
  snapshot: Observation[],
  reports: Observation[],
  logoutResult?: Pick<DeviceLogoutTask, "requestId" | "tool"> & { outcome: DeviceLogoutOutcome },
) {
  const opID = randomUUID();
  db.exec("BEGIN");
  try {
    set("reports", JSON.stringify(snapshot));
    if (reports.length || logoutResult) db.prepare("INSERT INTO outbox VALUES(?,?)").run(
      opID,
      JSON.stringify({ opID, reports: reports.map(wireObservation), logoutResult }),
    );
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
async function runRemoteLogout(task: DeviceLogoutTask) {
  if (busy || (task.tool !== "codex" && task.tool !== "claude") ||
    typeof task.login !== "string" || !task.login.trim() ||
    typeof task.requestId !== "string" || !/^[\da-f-]{36}$/.test(task.requestId)) return;
  busy = true;
  try {
    const target = { requestId: task.requestId, tool: task.tool };
    const claim = async () => {
      const reply = await sendBatch(JSON.stringify({ probe: true, claimLogout: target }));
      return reply.claimed === true;
    };
    let outcome: DeviceLogoutOutcome | undefined;
    if (demoMode) {
      if (await claim()) {
        const current = await probeAccount(task.tool);
        outcome = current.login && reportLogin(current) !== task.login.toLowerCase() ? "account_changed" : "verified";
        if (outcome === "verified") set("demo-logout:" + task.tool, "1");
      }
    } else {
      outcome = await performDeviceLogout(task, claim);
    }
    if (!outcome) return;
    const snapshot = localReports();
    const previous = snapshot.find(report => report.tool === task.tool);
    const report: Observation = outcome === "verified"
      ? { tool: task.tool, eventID: randomUUID(), observedAt: new Date().toISOString(), status: "signed_out",
        login: "", plan: "", version: previous?.version || "" }
      : demoMode ? await probeAccount(task.tool) : await detect(task.tool);
    if (report.status === "signed_out") set("consent:" + report.tool, "");
    const safeReport = report.status === "signed_in" && reportLogin(report) !== task.login.trim().toLowerCase() ? [] : [report];
    queueReports([...snapshot.filter(row => row.tool !== task.tool), report], safeReport, { ...target, outcome });
    await sync();
  } catch {
    issue = "远程退出任务暂未同步，客户端将自动重试。";
  } finally {
    busy = false;
    scheduleCustodyScan();
  }
}
async function confirm(eventID: string) {
  if (busy || syncing) throw Error("请等待本次检测或同步完成");
  busy = true;
  try {
    const token = sessionToken();
    if (!token) throw Error("请先确认本机由本人领用");
    const report = localReports().find(r => r.eventID === eventID);
    if (!report || report.status !== "signed_in" || !report.login) throw Error("检测结果已更新，请重新核对账号");
    if (blockedReports.includes(eventID)) throw Error("该登录待管理员处理");
    if (registeredAccountIds.includes(eventID) && report.confirmedAt && report.custodyID === get("custody")) return;
    const profile = await currentEmployee();
    if (!profile || profile.device === "review" || token !== sessionToken()) throw Error("请先确认本机由本人领用");
    const claiming = profile.device === "unassigned";
    if (claiming) await employeeRequest({ action: "claim" }, token);
    const status = claiming ? await sendBatch(JSON.stringify({ probe: true })) : undefined;
    if (status) {
      applyDeviceStatus(status);
      // The server timestamps custody to microseconds. Start the live check in the new period,
      // even when the device clock runs slightly behind the server clock.
      const waitMs = Date.parse(status.custodyStartedAt || "") + 1 - Date.now();
      if (waitMs > 5000) throw Error("本机时间落后于服务端，请校准系统时间后再领用");
      if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    }
    const checked = await probeAccount(report.tool, report.version || undefined, true);
    if (checked.status !== "signed_in" || reportLogin(checked) !== reportLogin(report))
      throw Error("登录已变化，请重新检测后再确认");
    const custody = status?.custodyId ?? profile.custodyId;
    if (!custody || custody === "unassigned" || token !== sessionToken()) throw Error("员工身份或领用关系已更新，请重试");
    const submission = { ...checked, plan: checked.plan || report.plan, quota: checked.quota ?? report.quota,
      confirmedAt: checked.observedAt, custodyID: custody };
    const reply = await sendBatch(JSON.stringify({ opID: submission.eventID, claimAccount: true, reports: [wireObservation(submission)] }), token);
    applyDeviceStatus(reply);
    const ack = reply.reportedAccounts?.find((row: { eventId: string; confirmedAt: string | null; registered: boolean }) => row.eventId === submission.eventID);
    if (!ack?.confirmedAt || !ack.registered || reply.custodyId !== custody)
      throw Error("领用结果未确认，请重新检测账号");
    set("reports", JSON.stringify(localReports().map(row => row.tool === report.tool ? { ...submission, confirmedAt: ack.confirmedAt } : row)));
    set("consent:" + report.tool, acceptedLogin(submission));
    set("lastSync", new Date().toISOString());
  } finally {
    busy = false;
    scheduleCustodyScan();
  }
}
async function logoutLocal(eventID: string, manual = false): Promise<DeviceLogoutOutcome> {
  if (busy || syncing) throw Error("请等待本次检测或同步完成");
  busy = true;
  try {
    const token = sessionToken();
    const report = localReports().find(row => row.eventID === eventID && logoutIdentity(row));
    if (!report || !token) throw Error("检测结果已更新，请重新核对账号");
    const authorize = async () => token === sessionToken() && (await currentEmployee())?.device === "mine";
    let outcome: DeviceLogoutOutcome | undefined;
    let checked: Observation | undefined;
    if (demoMode) {
      if (await authorize()) {
        set("demo-logout:" + report.tool, "1");
        outcome = "verified";
      }
    } else if (manual) {
      const [authorized, status] = await Promise.all([authorize(), probeAccount(report.tool, report.version, true)]);
      if (!authorized || token !== sessionToken()) throw Error("仅可在本人领用的设备上登记退出");
      checked = status;
      outcome = status.status === "signed_in" && !status.cachedIdentity && status.login
        ? logoutIdentity(status) === logoutIdentity(report) ? "failed" : "account_changed"
        : "verified";
    } else if (report.tool === "antigravity" || !report.login) {
      if (!(await authorize())) throw Error("仅可在本人领用的设备上退出账号");
      outcome = report.tool === "antigravity" && report.login
        ? await antigravityLocalLogout(antigravityOptions(), report.login)
        : "manual_required";
    } else {
      outcome = report.tool === "cursor"
        ? await performGrokLocalLogout(report.login, authorize)
        : await performDeviceLogout({ tool: report.tool, login: report.login }, authorize);
    }
    if (!outcome) throw Error("仅可在本人领用的设备上退出账号");
    if (outcome === "account_changed") {
      const next = checked ?? await probeAccount(report.tool, report.version, true);
      if (next.status === "signed_in" && next.login && logoutIdentity(next) !== logoutIdentity(report)) {
        const previous = localReports();
        queueScanReports(previous.map(row => row.tool === next.tool ? next : row), [next], previous);
        await sync(true);
      }
    }
    if (outcome !== "verified") return outcome;
    const next: Observation = { tool: report.tool, eventID: randomUUID(), observedAt: new Date().toISOString(),
      status: "signed_out", login: "", plan: "", version: report.version,
      manualLogout: manual ? logoutIdentity(report) : undefined,
      verifiedLogout: !manual && report.tool === "antigravity" ? logoutIdentity(report) : undefined };
    const previous = localReports();
    queueScanReports(previous.map(row => row.tool === next.tool ? next : row), [next], previous);
    await sync(true);
    return outcome;
  } finally {
    busy = false;
    scheduleCustodyScan();
  }
}
function backgroundScan(changesOnly = false, recheck?: Observation["tool"]) {
  return scan(changesOnly, recheck).catch(() => {
    issue = "检测未完成，可手动重试";
  });
}
async function adminRequest(path: string, body?: string) {
  const session = admin;
  if (!session) throw Error("请先登录管理员");
  try {
    return await request(session.url, path, body, {
      Authorization: session.authorization,
    });
  } catch (e) {
    if (
      admin === session &&
      e instanceof RequestError &&
      (e.status === 401 || (e.status === 403 && path === "/v1/admin/inventory"))
    ) {
      admin = undefined;
    }
    throw e;
  }
}
function personalRequest(key: string) {
  return request(serverURL(employeeServer()), "/v1/me/accounts", undefined, {
    Authorization: "Bearer " + key,
  });
}

function sessionToken() {
  const stored = get("employee-session");
  if (!stored) return "";
  try {
    return decrypt(stored);
  } catch {
    return "";
  }
}

const officialUsageInterval = 30 * 60_000;
let officialUsageTimer: NodeJS.Timeout | undefined;
let officialUsageRunning = false;

function startOfficialUsageSync() {
  if (demoMode || officialUsageTimer || (!admin && (!reporting || !sessionToken()))) return;
  officialUsageTimer = setInterval(() => void refreshOfficialUsage(), officialUsageInterval).unref();
  void refreshOfficialUsage();
}

async function refreshOfficialUsage() {
  const adminSession = admin;
  const employeeToken = reporting && registered() ? sessionToken() : "";
  if (officialUsageRunning || (!adminSession && !employeeToken)) return;
  officialUsageRunning = true;
  try {
    let accountId: number | undefined;
    await syncCurrentCodexUsage(async (login, usage) => {
      const input = { login, usage };
      if (adminSession) {
        if (admin !== adminSession) throw Error("管理端会话已变更");
        if (accountId === undefined) {
          const catalog: AccountCatalog = await adminRequest("/v1/admin/accounts");
          accountId = catalog.records.find((row) => row.provider === "OpenAI" &&
            row.login.trim().toLowerCase() === login)?.id;
        }
        if (!accountId || admin !== adminSession) throw Error("台账未登记当前 OpenAI 账号");
        return adminRequest(`/v1/admin/accounts/${accountId}/openai-usage`, JSON.stringify(input));
      }
      if (employeeToken !== sessionToken()) throw Error("员工端会话已变更");
      return sendBatch(JSON.stringify({ opID: randomUUID(), openAIUsage: input }), employeeToken);
    });
  } catch {
    // Unavailable vendor data and offline devices are retried on the next interval.
  } finally {
    officialUsageRunning = false;
  }
}

async function employeeRequest(input: { action: string; no?: string; password?: string }, token = "") {
  await registerDevice();
  return signedRequest(serverURL(employeeServer()), "/v1/employee/identity", JSON.stringify(input), token);
}

async function recoverDeviceRegistration() {
  // Stop in-flight work before dropping unsent reports tied to the deleted device.
  const deadline = Date.now() + 12_000;
  while (busy || scanning || syncing || collecting) {
    if (Date.now() >= deadline) throw Error("本机仍在收尾同步，请重试加载员工");
    await new Promise<void>(resolve => setTimeout(resolve, 50));
  }
  db.exec("BEGIN");
  try {
    db.exec(`DELETE FROM outbox;
      DELETE FROM usage_outbox;
      DELETE FROM usage_collection_outbox;
      DELETE FROM setting WHERE key IN ('employee-session', 'name', 'custody', 'lastSync', 'reports')
        OR key LIKE 'consent:%' OR key LIKE 'auto-consent:%';`);
    set("usage-since", String(Date.now()));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  subscriptions = [];
  reportedAccountIds = [];
  registeredAccountIds = [];
  approvedAccountIds = [];
  blockedReports = [];
  rescanForCustody = false;
  issue = usageIssue = "";
  // Reuse the installation credentials. The server still rejects disabled devices.
  await registerDevice(true);
}

async function employeeChoices() {
  if (recoveringDevice) await recoveringDevice;
  const previousUsageSince = get("usage-since");
  try {
    return await employeeRequest({ action: "choices" });
  } catch (error) {
    if (!(error instanceof RequestError && error.status === 410)) throw error;
    if (!recoveringDevice && previousUsageSince === get("usage-since")) {
      recoveringDevice = recoverDeviceRegistration().finally(() => {
        recoveringDevice = undefined;
      });
    }
    await recoveringDevice;
    if (reporting) void backgroundScan();
    return employeeRequest({ action: "choices" });
  }
}

async function currentEmployee(): Promise<EmployeeProfile | null> {
  const token = sessionToken();
  if (!token) return null;
  try {
    const profile = await employeeRequest({ action: "profile" }, token);
    return token === sessionToken() ? profile : null;
  } catch (error) {
    if (error instanceof RequestError && (error.status === 401 || error.status === 410)) {
      if (token === sessionToken()) set("employee-session", "");
      return null;
    }
    throw error;
  }
}

async function syncAssignedAccounts(profile: EmployeeProfile, token: string) {
  const custody = get("custody");
  if (profile.device !== "mine" || !token || token !== sessionToken() || !custody || custody !== profile.custodyId ||
      busy || syncing || rescanForCustody || recoveringDevice) return;
  const pending = localReports().filter(report =>
    !report.cachedIdentity && isAssignedEmployeeAccount(profile, report) && !blockedReports.includes(report.eventID) &&
    !(reportedAccountIds.includes(report.eventID) && report.confirmedAt));
  if (!pending.length) return;
  busy = syncing = true;
  try {
    const reports = (await Promise.all(pending.map(async report => {
      const checked = await probeAccount(report.tool, report.version, true);
      return checked.status === "signed_in" && !checked.cachedIdentity && reportLogin(checked) === reportLogin(report)
        ? { ...checked, plan: checked.plan || report.plan, quota: checked.quota ?? report.quota, custodyID: custody }
        : null;
    }))).filter(report => report !== null);
    if (!reports.length || token !== sessionToken()) return;
    const reply = await sendBatch(JSON.stringify({ opID: randomUUID(), autoAssigned: true, reports: reports.map(wireObservation) }), token);
    const accepted = new Set<string>(reply.reportedAccounts?.filter((row: { confirmedAt: string | null }) => row.confirmedAt)
      .map((row: { eventId: string }) => row.eventId));
    const changed = reports.filter(report => accepted.has(report.eventID));
    if (changed.length) {
      for (const report of changed) set("auto-consent:" + report.tool, acceptedLogin(report));
      set("reports", JSON.stringify(localReports().map(report => changed.find(row => row.tool === report.tool) ?? report)));
      set("lastSync", new Date().toISOString());
    }
    applyDeviceStatus(reply);
  } catch (error) {
    // The next profile refresh will revalidate the session and retry.
    if (!(error instanceof RequestError && (error.status === 401 || error.status === 403)))
      issue = "已分配账号等待同步";
  } finally {
    busy = syncing = false;
    scheduleCustodyScan();
  }
}

async function employeeProfileAndSync() {
  const token = sessionToken();
  const profile = await currentEmployee();
  if (profile) void syncAssignedAccounts(profile, token);
  return profile;
}

async function leaveEmployee() {
  employeeRevision++;
  const token = sessionToken();
  set("employee-session", "");
  if (token) await employeeRequest({ action: "logout" }, token).catch(() => {});
}

function personAPI(id: number) {
  if (!Number.isSafeInteger(id) || id <= 0) throw Error("人员编号无效");
  return `/v1/admin/people/${id}`;
}
function register(name: string, fn: (...args: any[]) => any) {
  ipcMain.handle(name, (event, ...args) => {
    if (
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== pathToFileURL(entry).href
    )
      throw Error("界面来源无效");
    return fn(...args);
  });
}
const runningModes = new Set<string>();
async function openMode(mode: unknown) {
  if (mode !== "formal" && mode !== "demo") throw Error("未知运行模式");
  if (runningModes.has(mode)) return;
  const root = dirname(app.getAppPath());
  const script = mode === "formal" ? "open-admin.command" : "open-demo.command";
  runningModes.add(mode);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/bin/bash", [join(root, "scripts", script)], { cwd: root, stdio: ["ignore", "ignore", "pipe"] });
      let error = "";
      child.stderr.on("data", chunk => { error = (error + String(chunk)).slice(-1200); });
      child.once("error", reject);
      child.once("exit", code => code === 0 ? resolve() : reject(Error(error.trim() || "启动未完成，请重试")));
    });
  } finally {
    runningModes.delete(mode);
  }
}
function windowOpen() {
  const win = new BrowserWindow({
    width: 1160,
    height: 790,
    minWidth: 780,
    minHeight: 580,
    title: displayName,
    icon: appIcon,
    titleBarStyle: "hidden",
    autoHideMenuBar: true,
    ...(process.platform === "darwin"
      ? { trafficLightPosition: { x: 16, y: 12 }, titleBarOverlay: true }
      : { titleBarOverlay: { color: "#ffffff", symbolColor: "#181a16", height: 36 } }),
    backgroundColor: "#ffffff",
    webPreferences: {
      ...(process.platform === "darwin" && { partition: "team-inventory-ui" }),
      preload: join(__dirname, "preload.js"),
      additionalArguments: ["--admin-workspace", "--choose-mode", "--demo-workspace"]
        .filter(flag => process.argv.includes(flag)),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.on("focus", () => {
    if (reporting) void backgroundScan(true, "claude");
  });
  return win.loadFile(entry);
}
app.whenReady().then(async () => {
  app.setName(displayName);
  app.dock?.setIcon(nativeImage.createFromPath(appIcon));
  if (choosingMode) {
    register("launcher:open", openMode);
    await windowOpen();
    return;
  }
  if (demoMode) {
    try {
      if ((await request(demoURL, "/health")).mode !== "demo") throw Error();
    } catch {
      dialog.showErrorBox("模拟演示无法启动", "演示服务未通过检查，请从入口重新打开。");
      app.exit(1);
      return;
    }
  }
  db = new DatabaseSync(join(app.getPath("userData"), "inventory.sqlite"));
  db.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS setting(key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,body TEXT NOT NULL);",
  );
  initUsage(db);
  if (
    !registered() &&
    get("url") &&
    get("install") &&
    get("private") &&
    get("name")
  ) {
    set("registered", "1");
  }
  prepareMacCredentialUpgrade();
  if (process.platform === "darwin" && process.argv.includes("--prepare-mac-device-upgrade")) {
    // Offline maintenance. The administrator compares these public fields over
    // an existing trusted connection before the application resumes reporting.
    console.log(JSON.stringify({ install: get("install"), previous: get("previous-device-public"), public: get("public") }));
    db.close();
    app.quit();
    return;
  }
  register("device:state", state);
  register("device:setup-address", () => demoMode || registered() ? null : employeeServer());
  register("device:set-address", (value: string) => {
    if (demoMode || registered()) throw Error("该设备已配置台账服务");
    set("server-override", serverURL(value));
  });
  function startReporting() {
    if (reporting) return;
    reporting = true;
    if (registered()) void sync(true).finally(() => backgroundScan()).finally(startOfficialUsageSync);
    else void backgroundScan().finally(startOfficialUsageSync);
  }
  register("device:start", startReporting);
  // Continue collecting for the existing employee installation while its manager is open.
  if (process.argv.includes("--admin-workspace") && !process.env.TEAM_USER_DATA &&
      registered() && /^\d+$/.test(get("custody"))) startReporting();
  register("device:scan", (loginTool?: AccountProduct) => scan(false, undefined, accountProducts.find(tool => tool === loginTool)));
  register("device:sync", async () => {
    await sync();
    if (!issue) await reportUsage();
  });
  register("device:confirm", confirm);
  register("device:logout-local", logoutLocal);
  register("device:mark-local-logout", (eventID: string) => logoutLocal(eventID, true));
  register("admin:url", () => admin?.url || "");
  register("admin:login", async (password: string) => {
    const url = serverURL(demoMode ? demoURL : process.env.TEAM_LOCAL_ADMIN_URL || get("server-override") || defaultServer);
    const authorization = "Basic " + Buffer.from("admin:" + password).toString("base64");
    try {
      await request(url, "/v1/admin/sign-in", "{}", { Authorization: authorization });
    } catch (err) {
      // Older servers authenticate through the inventory endpoint.
      if (!(err instanceof RequestError) || err.status !== 404) throw err;
      await request(url, "/v1/admin/inventory", undefined, { Authorization: authorization });
    }
    admin = { url, authorization };
    startOfficialUsageSync();
  });
  register("admin:overview", (month?: string) => adminRequest("/v1/admin/overview" + (month ? "?month=" + encodeURIComponent(month) : "")));
  register("admin:token-usage", (query: TokenUsageQuery) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) search.set(key, String(value));
    return adminRequest("/v1/admin/token-usage?" + search);
  });
  register("admin:export-data", async (format: "json" | "csv" = "json") => {
    const session = admin;
    if (!session) throw Error("请先登录管理员");
    const csv = format === "csv";
    const extension = csv ? "zip" : "json";
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
    const destination = await dialog.showSaveDialog({
      title: csv ? "导出 CSV 数据包" : "导出业务数据备份",
      defaultPath: `${demoMode ? "智订阅-演示数据" : "智订阅"}-${day}.${extension}`,
      filters: [{ name: csv ? "CSV 数据包（ZIP）" : "JSON", extensions: [extension] }],
    });
    if (destination.canceled || !destination.filePath) return false;
    if (admin !== session) throw Error("管理员登录状态已改变，请重新导出");
    let content: string | Buffer;
    if (csv) {
      const response = await fetch(session.url + "/v1/admin/export-csv", {
        headers: { Authorization: session.authorization, ...(demoMode && { "X-Team-Demo": demoToken }) },
        signal: AbortSignal.timeout(300_000),
        redirect: "error",
      });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw Error(error?.error || `导出失败（${response.status}）`);
      }
      if (response.headers.get("content-type") !== "application/zip") throw Error("服务端未返回 CSV 数据包");
      content = Buffer.from(await response.arrayBuffer());
    } else {
      content = JSON.stringify(await adminRequest("/v1/admin/export"), null, 2);
    }
    const stagingFile = `${destination.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(stagingFile, content, {
        mode: 0o600,
        flag: "wx",
      });
      await rename(stagingFile, destination.filePath);
    } finally {
      await rm(stagingFile, { force: true });
    }
    return csv ? destination.filePath : true;
  });
  register("admin:person-access", (id: number, role: string) =>
    adminRequest(personAPI(id) + "/access", JSON.stringify({ role })),
  );
  register("employee:choices", employeeChoices);
  register("employee:signin", async (no: string, password: string) => {
    await leaveEmployee();
    const revision = employeeRevision;
    const { token } = await employeeRequest({ action: "login", no, password });
    const profile = await employeeRequest({ action: "profile" }, token);
    if (revision !== employeeRevision) throw Error("员工身份操作已取消");
    set("employee-session", encrypt(token));
    void syncAssignedAccounts(profile, token).finally(startOfficialUsageSync);
    return profile;
  });
  register("employee:profile", employeeProfileAndSync);
  register("employee:leave", leaveEmployee);
  register("employee:accounts", async () => {
    const token = sessionToken();
    if (!token) throw Error("请先确认员工身份");
    const accounts = await personalRequest(token);
    if (token !== sessionToken()) throw Error("员工身份已变更，请重新查看");
    return accounts;
  });
  register("employee:claim-device", async () => {
    const token = sessionToken();
    if (!token) throw Error("请先确认员工身份");
    await employeeRequest({ action: "claim" }, token);
    await sync(true);
    return currentEmployee();
  });
  register("admin:checklist", (id: number) =>
    adminRequest(personAPI(id) + "/checklist"),
  );
  register("admin:prepare-checklist", (id: number) =>
    adminRequest(personAPI(id) + "/checklist", "{}"),
  );
  register("admin:record-checklist", (id: number, work: number, input) => {
    if (!Number.isSafeInteger(work) || work <= 0) throw Error("清单编号无效");
    return adminRequest(
      personAPI(id) + "/checklist/" + work,
      JSON.stringify(input),
    );
  });
  register("person:login", async (key: string) => {
    const cleaned = key.trim();
    const data = await personalRequest(cleaned);
    employeeKey = cleaned;
    return data;
  });
  register("person:logout", () => {
    employeeKey = "";
  });
  register("person:accounts", () =>
    employeeKey ? personalRequest(employeeKey) : null,
  );
  register("admin:tasks", () => adminRequest("/v1/admin/tasks"));
  register("admin:onboarding-defaults", () => adminRequest("/v1/admin/onboarding-defaults"));
  register("admin:save-onboarding-defaults", (defaults) =>
    adminRequest("/v1/admin/onboarding-defaults", JSON.stringify(defaults)),
  );
  register("admin:resolve-task", (input) =>
    adminRequest("/v1/admin/tasks/resolve", JSON.stringify(input)),
  );
  register("admin:accounts", () => adminRequest("/v1/admin/accounts"));
  register("admin:device-logouts", (target: DeviceLogoutIdentity) =>
    adminRequest("/v1/admin/device-logouts?" + new URLSearchParams({ provider: target.provider, login: target.login })),
  );
  register("admin:request-device-logout", input =>
    adminRequest("/v1/admin/device-logouts", JSON.stringify(input)),
  );
  register("admin:create-account", (input) =>
    adminRequest("/v1/admin/accounts", JSON.stringify(input)),
  );
  register("admin:ensure-observed-account", target =>
    adminRequest("/v1/admin/accounts/observed", JSON.stringify(target)),
  );
  register(
    "admin:edit-account",
    (id: number, input, currentSubscription: number) => {
      if (!Number.isSafeInteger(id) || id <= 0) throw Error("账号编号无效");
      return adminRequest(
        `/v1/admin/accounts/${id}/edit`,
        JSON.stringify({ ...input, currentSubscription }),
      );
    },
  );
  register("admin:retire-account", (target) =>
    adminRequest("/v1/admin/accounts/retire", JSON.stringify(target)),
  );
  register("admin:reactivate-account", (target) =>
    adminRequest("/v1/admin/accounts/reactivate", JSON.stringify(target)),
  );
  register(
    "admin:account-activity",
    (target: AccountActivityTarget, offset = 0, limit?: number) => {
      const query = new URLSearchParams({
        accountId: String(target.accountId),
        offset: String(offset),
      });
      if (limit !== undefined) query.set("limit", String(limit));
      if (target.accountId === 0) {
        query.set("provider", target.provider);
        query.set("login", target.login);
      }
      return adminRequest("/v1/admin/account-activity?" + query);
    },
  );
  register("admin:record-account-activity", (id: number, input) => {
    if (!Number.isSafeInteger(id) || id <= 0) throw Error("账号编号无效");
    return adminRequest(
      `/v1/admin/accounts/${id}/activity`,
      JSON.stringify(input),
    );
  });
  register("admin:subscriptions", (accountId?: number) => {
    if (accountId === undefined) return adminRequest("/v1/admin/subscriptions");
    if (!Number.isSafeInteger(accountId) || accountId <= 0) throw Error("账号编号无效");
    return adminRequest("/v1/admin/subscriptions?accountId=" + accountId);
  });
  register("admin:create-subscription", (input) =>
    adminRequest(input.posting ? "/v1/admin/subscriptions/create-and-post" : "/v1/admin/subscriptions", JSON.stringify(input)),
  );
  for (const action of ["edit", "attach", "post", "renewal"]) {
    register("admin:subscription-" + action, (id: number, input) => {
      if (!Number.isSafeInteger(id) || id <= 0) throw Error("订阅编号无效");
      return adminRequest(
        `/v1/admin/subscriptions/${id}/${action}`,
        JSON.stringify(input),
      );
    });
  }
  register("admin:wallet", () => adminRequest("/v1/admin/wallet"));
  register("admin:deposit-wallet", (input) =>
    adminRequest("/v1/admin/wallet/deposits", JSON.stringify(input)),
  );
  register("admin:list", () => adminRequest("/v1/admin/inventory"));
  register("admin:operation-log", (query: LogQuery) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") params.set(key, String(value));
    }
    return adminRequest("/v1/admin/operation-log?" + params);
  });
  register("admin:logout", async () => {
    const session = admin;
    admin = undefined;
    if (session) await request(session.url, "/v1/admin/sign-out", "{}", { Authorization: session.authorization }).catch(() => undefined);
  });
  register("admin:directory", () => adminRequest("/v1/admin/directory"));
  const assignmentRoutes = {
    "account-members": ["accounts", "members"],
    "account-daily-usage": ["accounts", "daily-usage"],
    "device-handover": ["devices", "handover"],
    "person-account-history": ["people", "account-memberships"],
  };
  for (const [action, [resource, path]] of Object.entries(assignmentRoutes)) {
    register("admin:" + action, (id: number, input?) => {
      if (!Number.isSafeInteger(id) || id <= 0) throw Error("记录编号无效");
      return adminRequest(`/v1/admin/${resource}/${id}/${path}`, input === undefined ? undefined : JSON.stringify(input));
    });
  }
  for (const resource of ["people", "devices"]) {
    register("admin:save-" + resource, (id: number, input) => {
      if (!Number.isSafeInteger(id) || id < 0) throw Error("记录编号无效");
      const path = id
        ? `/v1/admin/${resource}/${id}/edit`
        : `/v1/admin/${resource}`;
      return adminRequest(path, JSON.stringify(input));
    });
  }
  register("admin:offboard", (id: number, left: string, logoutDevices: boolean) => {
    if (!Number.isSafeInteger(id) || id <= 0) throw Error("人员编号无效");
    return adminRequest(
      `/v1/admin/people/${id}/offboard`,
      JSON.stringify({ left, logoutDevices: logoutDevices === true }),
    );
  });
  register("admin:deactivate", (id: number) => {
    if (!Number.isSafeInteger(id) || id <= 0) throw Error("设备编号无效");
    return adminRequest(`/v1/admin/devices/${id}/deactivate`, "{}");
  });
  await windowOpen();
  setInterval(() => {
    if (reporting) void reportUsage();
  }, 60000).unref();
  setInterval(() => {
    if (reporting) void sync(true);
  }, 5000).unref();
  setInterval(() => {
    if (reporting) void backgroundScan(true);
  }, 30_000).unref();
  setInterval(() => {
    if (reporting) void backgroundScan();
  }, 15 * 60000).unref();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void windowOpen();
  });
});
app.on("window-all-closed", () => app.quit());
