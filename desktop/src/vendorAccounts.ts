import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { AccountQuota, DeviceLogoutOutcome } from "./types";

const run = promisify(execFile);
const home = homedir();
const mac = process.platform === "darwin";
const windows = process.platform === "win32";
const appData = mac ? join(home, "Library", "Application Support") : windows ? process.env.APPDATA : undefined;
const options = { timeout: 4000, maxBuffer: 128 * 1024, windowsHide: true };
const grokDesktopFolders = ["Grok Build", "Cursor"];
export const accountEmail = (value: unknown) =>
  typeof value === "string" && value.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(value) ? value : "";
const label = (value: unknown) => typeof value === "string" && /^[\w .:+-]{1,80}$/.test(value) ? value : "";
export const accountPlan = (value: unknown) =>
  typeof value === "string" && /^[\w .:+()×-]+$/.test(value) && Buffer.byteLength(value) <= 80 ? value : "";

interface Account {
  login: string;
  plan: string;
  version: string;
  cachedIdentity: boolean;
}

function executable(name: string, fallbacks: string[] = []) {
  const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  dirs.push(join(home, ".local", "bin"));
  if (mac) dirs.push("/usr/bin", "/opt/homebrew/bin", "/usr/local/bin");
  if (windows && process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"));
  return [...dirs.map(dir => join(dir, name + (windows ? ".exe" : ""))), ...fallbacks].find(existsSync);
}

async function commandJson<T>(file: string | undefined, args: string[], extra = {}) {
  if (!file) return null;
  try {
    const { stdout } = await run(file, args, { ...options, ...extra });
    return JSON.parse(stdout) as T;
  } catch (error) {
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === "string") {
      try { return JSON.parse(stdout) as T; } catch {}
    }
    return null;
  }
}

interface GrokAccount {
  email?: string;
  userEmail?: string;
  subscriptionTier?: string;
  cliVersion?: string;
  isAuthenticated?: boolean;
}

export async function grokCLIAccount() {
  const unified = executable("grok");
  const cli = unified || executable("cursor-agent");
  const [status, about] = await Promise.all([
    commandJson<GrokAccount>(cli, [unified ? "whoami" : "status", "--format", "json"]),
    commandJson<GrokAccount>(cli, ["about", "--format", "json"]),
  ]);
  const live = accountEmail(status?.email || status?.userEmail || about?.userEmail);
  return {
    cli,
    signedOut: status?.isAuthenticated === false,
    verified: status?.isAuthenticated === true || !!accountEmail(status?.email || status?.userEmail),
    account: live && status?.isAuthenticated !== false
      ? { login: live, plan: accountPlan(about?.subscriptionTier) || accountPlan(status?.subscriptionTier), version: label(about?.cliVersion), cachedIdentity: false }
      : null,
  };
}

export async function grokDesktopAccount(): Promise<Account | null> {
  if (!appData) return null;
  for (const folder of grokDesktopFolders) {
    const path = join(appData, folder, "User", "globalStorage", "state.vscdb");
    if (!existsSync(path)) continue;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path, { readOnly: true });
      const rows = db.prepare("SELECT key, value FROM ItemTable WHERE key IN (?, ?)").all(
        "cursorAuth/cachedEmail", "cursorAuth/stripeMembershipType",
      );
      const cache = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
      const login = accountEmail(cache["cursorAuth/cachedEmail"]);
      if (login) return { login, plan: accountPlan(cache["cursorAuth/stripeMembershipType"]), version: "", cachedIdentity: true };
    } catch {
      // A locked or incompatible cache is not evidence of a logout.
    } finally {
      db?.close();
    }
  }
  return null;
}

export function hasGrokDesktopProfile() {
  return !!appData && grokDesktopFolders.some(folder => existsSync(join(appData, folder)));
}

async function settings(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

export async function claudeDesktopAccount() {
  if (!appData) return null;
  const desktop = await settings(join(appData, "Claude", "config.json"));
  const id = desktop?.lastKnownAccountUuid;
  if (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return null;
  // CLI preferences can retain a different account after signing out.
  const roots = [process.env.CLAUDE_CONFIG_DIR, home].filter((value): value is string => !!value);
  for (const root of roots) {
    const prefs = await settings(join(root, ".claude.json"));
    const metadata = prefs?.oauthAccount as { accountUuid?: string; emailAddress?: string; organizationType?: string } | undefined;
    if (metadata?.accountUuid !== id) continue;
    const login = accountEmail(metadata.emailAddress);
    if (login) return { login, plan: accountPlan(metadata.organizationType), version: "", cachedIdentity: true, localAccountId: id };
  }
  return { login: "", plan: "", version: "", cachedIdentity: true, localAccountId: id };
}

export async function antigravityEnv() {
  if (!mac || process.env.HTTPS_PROXY || process.env.https_proxy) return process.env;
  try {
    const { stdout } = await run("/usr/sbin/scutil", ["--proxy"], options);
    const host = stdout.match(/^\s*HTTPSProxy\s*:\s*([a-zA-Z0-9.-]+)\s*$/m)?.[1];
    const port = Number(stdout.match(/^\s*HTTPSPort\s*:\s*(\d+)\s*$/m)?.[1]);
    if (/^\s*HTTPSEnable\s*:\s*1\s*$/m.test(stdout) && host && port > 0 && port <= 65535)
      return { ...process.env, HTTPS_PROXY: "http://" + host + ":" + port };
  } catch {}
  return process.env;
}

interface QuotaResponse {
  status?: string;
  command?: { data?: { groups?: { name?: string; buckets?: {
    id?: string; window?: string; remaining_fraction?: number; remaining_amount?: number; reset_time?: string;
  }[] }[] } };
}

export function antigravityQuota(response: QuotaResponse | null): AccountQuota[] | undefined {
  const groups = response?.command?.data?.groups;
  if (response?.status !== "SUCCESS" || !Array.isArray(groups)) return;
  return groups.flatMap(group => {
    const name = label(group?.name);
    if (!name || !Array.isArray(group.buckets)) return [];
    const buckets = group.buckets.flatMap(bucket => {
      const id = label(bucket?.id);
      if (!id) return [];
      const fraction = bucket.remaining_fraction;
      const amount = bucket.remaining_amount;
      const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      return [{
        id, window: label(bucket.window) || null,
        remainingFraction: typeof fraction === "number" && fraction >= 0 && fraction <= 1 ? fraction : null,
        remainingAmount: typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : null,
        resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
      }];
    });
    return buckets.length ? [{ name, buckets }] : [];
  });
}

export async function antigravityAccount(pythonScript: string, localCli?: string, scratch?: string, identityOnly = false) {
  const cache = appData && await settings(join(appData, "Antigravity", "app_storage.json"));
  const cachedLogin = accountEmail(cache && cache["agy.onboarding.lastLoginUsername"]);
  const cli = executable("agy", localCli ? [localCli] : []);
  const python = windows || !existsSync(pythonScript) ? undefined : executable("python3");
  const env = { ...await antigravityEnv(), ...(scratch ? { TEAM_ACCOUNT_PROBE_TMP: scratch } : {}) };
  const [status, usage] = cli ? await Promise.all([
    commandJson<{ email?: string; plan?: string; version?: string }>(python,
      [pythonScript, resolve(cli), ...(identityOnly ? ["--identity-only"] : [])], { env, timeout: identityOnly ? 8000 : 17000 }),
    identityOnly ? null : commandJson<QuotaResponse>(cli, ["usage", "--json"], { env, timeout: 12000 }),
  ]) : [null, null];
  const live = accountEmail(status?.email);
  return {
    available: !!cli,
    cachedLogin,
    account: live ? { login: live, plan: accountPlan(status?.plan), version: label(status?.version), cachedIdentity: false } : null,
    quota: antigravityQuota(usage),
  };
}

export async function antigravityLocalLogout(
  { pythonScript, localCli, scratch }: { pythonScript: string; localCli?: string; scratch: string },
  login: string,
): Promise<DeviceLogoutOutcome> {
  if (windows || !accountEmail(login) || !existsSync(pythonScript)) return "manual_required";
  const cli = executable("agy", localCli ? [localCli] : []);
  const python = executable("python3");
  if (!cli || !python) return "manual_required";
  const result = await commandJson<{ outcome?: string }>(python, [pythonScript, resolve(cli), "--logout", login], {
    env: { ...await antigravityEnv(), TEAM_ACCOUNT_PROBE_TMP: scratch }, timeout: 30000,
  });
  return result?.outcome === "verified" || result?.outcome === "account_changed" ? result.outcome : "unverified";
}
