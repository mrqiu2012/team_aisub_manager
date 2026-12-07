import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { execute, locate, readLogin, type CLICommand } from "./detect";
import type { DeviceLogoutOutcome, DeviceLogoutTask, Tool } from "./types";
import { grokCLIAccount, hasGrokDesktopProfile } from "./vendorAccounts";

const windowsCodex = `
$p = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
if ($null -eq $p) { 'absent'; exit }
if (-not $p.InstallLocation) { 'unknown'; exit }
$p.InstallLocation
`;
const windowsCloseCodex = `
$p = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
if ($null -eq $p -or -not $p.InstallLocation) { exit 1 }
$root = $p.InstallLocation.TrimEnd([char]92) + [char]92
function Get-CodexProcesses {
  $session = (Get-Process -Id $PID).SessionId
  Get-Process -Name 'Codex' -ErrorAction SilentlyContinue | Where-Object {
    $_.SessionId -eq $session -and (-not $_.Path -or $_.Path.StartsWith($root,[StringComparison]::OrdinalIgnoreCase))
  }
}
Get-CodexProcesses | Where-Object { $_.Path -and $_.MainWindowHandle -ne 0 } |
  ForEach-Object { [void]$_.CloseMainWindow() }
for ($i=0; $i -lt 8; $i++) {
  if (-not (Get-CodexProcesses)) { exit 0 }
  Start-Sleep -Milliseconds 250
}
exit 1
`;
const macCloseCodex = `
ObjC.import("AppKit");
function run(argv) {
  const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
  let found = false;
  for (let i = 0; i < Number(apps.count); i++) {
    const app = apps.objectAtIndex(i);
    const url = app.bundleURL;
    if (url.isNil() || ObjC.unwrap(url.path) !== argv[0]) continue;
    found = true;
    if (argv[1] === "close") app.terminate;
  }
  return found ? "running" : "closed";
}
`;
const powerShell = (script: string) =>
  execute(join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script], 12000);

interface DesktopLogout {
  command?: CLICommand;
  close?: () => Promise<boolean>;
  manual?: boolean;
}

async function desktopLogout(tool: Tool): Promise<DesktopLogout> {
  if (process.platform === "darwin") {
    const name = tool === "codex" ? "Codex.app" : "Claude.app";
    const app = [join(homedir(), "Applications", name), join("/Applications", name)].find(existsSync);
    if (!app) return {};
    if (tool === "claude") return { manual: true };
    const exe = ["codex", "codex-cli/bin/codex"].map(path => join(app, "Contents", "Resources", path)).find(existsSync);
    if (!exe) return { manual: true };
    return {
      command: { exe, prefix: [] },
      close: async () => {
        const args = ["-l", "JavaScript", "-e", macCloseCodex, app];
        const stopped = await execute("/usr/bin/osascript", [...args, "close"]);
        if (stopped.code !== 0) return false;
        if (stopped.stdout.trim() === "closed") return true;
        for (let i = 0; i < 5; i++) {
          await delay(300);
          const status = await execute("/usr/bin/osascript", [...args, "status"]);
          if (status.code === 0 && status.stdout.trim() === "closed") return true;
        }
        return false;
      },
    };
  }
  if (process.platform === "win32") {
    if (tool === "claude") {
      const local = process.env.LOCALAPPDATA || homedir();
      if (["Claude", "Programs/claude"].some(dir => existsSync(join(local, dir, "Claude.exe")))) {
        return { manual: true };
      }
      const store = await powerShell('if (Get-AppxPackage -Name "*Claude*") { "installed" }');
      return store.code !== 0 || store.stdout.trim() === "installed" ? { manual: true } : {};
    }
    const result = await powerShell(windowsCodex);
    if (result.code !== 0) return { manual: true };
    const root = result.stdout.trim();
    if (root === "absent") return {};
    if (!/^[a-z]:\\[^\r\n]+$/i.test(root)) return { manual: true };
    const exe = ["app/resources/codex.exe", "resources/codex.exe", "app/resources/codex-cli/bin/codex.exe"]
      .map(entry => join(root, entry)).find(existsSync);
    return exe
      ? { command: { exe, prefix: [] }, close: async () => (await powerShell(windowsCloseCodex)).code === 0 }
      : { manual: true };
  }
  return { manual: true };
}

export async function performDeviceLogout(
  { tool, login }: Pick<DeviceLogoutTask, "tool" | "login">,
  authorize: () => Promise<boolean>,
): Promise<DeviceLogoutOutcome | undefined> {
  const desktop = await desktopLogout(tool);
  const cli = locate(tool, false);
  const commands = [cli, desktop.command].filter((command): command is CLICommand => !!command);
  // The OS user's real identity must match before a logout can affect its auth state.
  const before = await Promise.all(commands.map(command => readLogin(tool, command)));
  if (!(await authorize())) return;
  if (!commands.length) return "manual_required";
  const identity = login.trim().toLowerCase();
  if (before.some(state => state.status === "signed_in" && state.login.toLowerCase() !== identity)) {
    return before.some(state => state.status === "signed_in" && !state.login) ? "unverified" : "account_changed";
  }
  if (before.some(state => state.status !== "signed_in" && state.status !== "signed_out")) return "unverified";
  if (desktop.close && before.some(state => state.status === "signed_in") && !(await desktop.close())) return "manual_required";
  for (const command of commands) {
    const state = await readLogin(tool, command);
    if (state.status === "signed_out") continue;
    if (state.status !== "signed_in" || !state.login) return "unverified";
    if (state.login.toLowerCase() !== identity) return "account_changed";
    const verb = tool === "codex" ? ["logout"] : ["auth", "logout"];
    await execute(command.exe, [...command.prefix, ...verb], 10000);
  }
  const after = await Promise.all(commands.map(command => readLogin(tool, command)));
  if (after.some(state => state.status === "signed_in")) return "failed";
  if (after.some(state => state.status !== "signed_out")) return "unverified";
  return desktop.manual ? "manual_required" : "verified";
}

export async function performGrokLocalLogout(login: string, authorize: () => Promise<boolean>): Promise<DeviceLogoutOutcome | undefined> {
  const before = await grokCLIAccount();
  if (!(await authorize())) return;
  if (!before.cli || !before.verified || !before.account) return "manual_required";
  if (before.account.login.toLowerCase() !== login.trim().toLowerCase()) return "account_changed";
  const result = await execute(before.cli, ["logout"], 10000);
  if (result.code !== 0) return "manual_required";
  const after = await grokCLIAccount();
  if (after.account && after.verified) return "failed";
  if (!after.signedOut || hasGrokDesktopProfile()) return "manual_required";
  return "verified";
}
