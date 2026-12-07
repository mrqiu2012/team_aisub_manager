import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import type { AccountProduct, Observation, Tool } from "./types";
import { accountPlan, antigravityAccount, claudeDesktopAccount, grokCLIAccount, grokDesktopAccount } from "./vendorAccounts";

export function execute(
  file: string,
  args: string[],
  timeout = 6000,
): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout, maxBuffer: 128 * 1024, windowsHide: true },
      (err, stdout) =>
        resolve({
          stdout,
          code: err ? (typeof err.code === "number" ? err.code : -1) : 0,
        }),
    );
  });
}
export interface CLICommand {
  exe: string;
  prefix: string[];
}
export function locate(tool: Tool, includeDesktop = true): CLICommand | undefined {
  const home = homedir(),
    windows = process.platform === "win32";
  const dirs = [
    ...(process.env.PATH || "").split(delimiter),
    join(home, ".local", "bin"),
    join(home, ".hermes", "node", "bin"),
  ];
  if (windows)
    dirs.push(
      join(process.env.LOCALAPPDATA || home, "Microsoft", "WinGet", "Links"),
    );
  else dirs.push("/opt/homebrew/bin", "/usr/local/bin");
  for (const dir of dirs.filter(Boolean)) {
    const exe = join(dir, windows ? tool + ".exe" : tool);
    if (existsSync(exe)) return { exe, prefix: [] };
  }
  if (windows) {
    // npm installs .cmd shims. Invoke the package entry with the installed Node executable.
    const node = dirs
      .filter(Boolean)
      .map((d) => join(d, "node.exe"))
      .find((p) => existsSync(p));
    const npm = join(process.env.APPDATA || home, "npm", "node_modules");
    const entry =
      tool === "codex"
        ? join(npm, "@openai", "codex", "bin", "codex.js")
        : join(npm, "@anthropic-ai", "claude-code", "cli.js");
    if (node && existsSync(entry)) return { exe: node, prefix: [entry] };
  }
  if (includeDesktop && !windows && tool === "codex") {
    for (const exe of [
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
      "/Applications/Codex.app/Contents/Resources/codex",
    ]) {
      if (existsSync(exe)) return { exe, prefix: [] };
    }
  }
}
type Fields = Pick<Observation, "status" | "login" | "plan">;
const blank = (status: Fields["status"]): Fields => ({
  status,
  login: "",
  plan: "",
});
function email(v: unknown) {
  return typeof v === "string" && /^[^\s@]+@[^\s@]+$/.test(v) && v.length <= 320
    ? v
    : "";
}
export function claudeFields(data: Record<string, unknown>): Fields {
  if (data.loggedIn === false) return blank("signed_out");
  if (data.loggedIn !== true) return blank("unavailable");
  return {
    status: "signed_in",
    login: email(data.email),
    plan: accountPlan(data.subscriptionType),
  };
}
export function codexFields(result: {
  account?: { email?: string; planType?: string } | null;
}): Fields {
  if (result.account === null) return blank("signed_out");
  if (!result.account || typeof result.account !== "object")
    return blank("unavailable");
  return {
    status: "signed_in",
    login: email(result.account.email),
    plan: accountPlan(result.account.planType),
  };
}
async function codexAccount(exe: string, prefix: string[]): Promise<Fields> {
  return new Promise((resolve) => {
    const child = spawn(
      exe,
      [...prefix, "app-server", "--listen", "stdio://"],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
    );
    const reader = createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(blank("unavailable")), 10000);
    let done = false;
    function finish(result: Fields) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reader.close();
      child.kill();
      resolve(result);
    }
    function send(v: unknown) {
      child.stdin.write(JSON.stringify(v) + "\n");
    }
    child.on("error", () => finish(blank("unavailable")));
    child.stdin.on("error", () => finish(blank("unavailable")));
    child.on("close", () => finish(blank("unavailable")));
    reader.on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.id === 1 && msg.result) {
          send({ method: "initialized" });
          send({
            id: 2,
            method: "account/read",
            params: { refreshToken: false },
          });
        }
        if (msg.id === 2) finish(codexFields(msg.result || {}));
        if (msg.error) finish(blank("unavailable"));
      } catch {
        finish(blank("unavailable"));
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "team_inventory", version: "0.1.0" } },
    });
  });
}
export async function readLogin(tool: Tool, { exe, prefix }: CLICommand): Promise<Fields> {
  if (tool === "codex") return codexAccount(exe, prefix);
  const auth = await execute(exe, [...prefix, "auth", "status", "--json"]);
  try {
    return claudeFields(JSON.parse(auth.stdout));
  } catch {
    return blank("unavailable");
  }
}
export async function detect(tool: Tool, knownVersion?: string): Promise<Observation> {
  const found = locate(tool);
  let fields = blank("not_found"),
    version = knownVersion ?? "";
  if (found) {
    if (knownVersion === undefined) {
      const { exe, prefix } = found;
      const result = await execute(exe, [...prefix, "--version"]);
      version = result.stdout.match(/\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0] || "";
    }
    fields = await readLogin(tool, found);
  }
  return {
    tool,
    eventID: randomUUID(),
    observedAt: new Date().toISOString(),
    version,
    ...fields,
  };
}

export const accountProducts = ["codex", "claude", "cursor", "antigravity"] as const;

export async function detectAccount(
  tool: AccountProduct,
  options: { pythonScript: string; localCli?: string; scratch: string; identityOnly?: boolean },
  knownVersion?: string,
): Promise<Observation> {
  if (tool === "codex") return detect(tool, knownVersion);
  const start = { tool, eventID: randomUUID(), observedAt: new Date().toISOString(), version: "" };
  if (tool === "claude") {
    const cli = await detect(tool, knownVersion);
    if (cli.login) return cli;
    const desktop = await claudeDesktopAccount();
    if (!desktop) return cli;
    const claudeCodeLogin = cli.status === "signed_out" ? "sign_in" :
      cli.status === "not_found" ? "install" : undefined;
    return {
      ...cli,
      login: desktop.login,
      plan: desktop.plan,
      cachedIdentity: desktop.cachedIdentity,
      localAccountId: desktop.localAccountId,
      status: desktop.login ? "signed_in" : "installed",
      claudeCodeLogin,
    };
  }
  if (tool === "cursor") {
    const cli = await grokCLIAccount();
    const desktop = !cli.account?.plan ? await grokDesktopAccount() : null;
    const account = cli.account ? {
      ...cli.account,
      plan: cli.account.plan || (desktop?.login.toLowerCase() === cli.account.login.toLowerCase() ? desktop.plan : ""),
    } : desktop;
    return account ? { ...start, ...account, status: "signed_in" } : { ...start, ...blank(cli.signedOut ? "signed_out" : "not_found") };
  }
  const result = await antigravityAccount(options.pythonScript, options.localCli, options.scratch, options.identityOnly);
  if (result.account) return { ...start, ...result.account, status: "signed_in", quota: result.quota };
  if (result.cachedLogin) return { ...start, login: result.cachedLogin, plan: "", status: "signed_in", cachedIdentity: true };
  return { ...start, ...blank(result.available ? "unavailable" : "not_found") };
}
