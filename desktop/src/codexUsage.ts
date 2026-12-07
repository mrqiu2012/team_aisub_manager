import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { locate } from "./detect";

type DayUsage = { day: string; tokens: number };
type SyncUsage = (login: string, usage?: DayUsage[]) => Promise<{ finalizedDays?: string[] }>;

export function openOfficialUsageDays(
  buckets: { startDate?: string; tokens?: number }[],
  today: string,
  closed: readonly string[],
): DayUsage[] {
  const locked = new Set(closed);
  const open = new Map<string, number>();
  for (const { startDate: day, tokens } of buckets) {
    if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day > today || locked.has(day)) continue;
    if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0) continue;
    open.set(day, tokens);
  }
  return [...open].map(([day, tokens]) => ({ day, tokens }));
}

export async function syncCurrentCodexUsage(exchange: SyncUsage) {
  const cli = locate("codex");
  if (!cli) return;
  const executablePath = [process.env.PATH, join(homedir(), ".hermes", "node", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]
    .filter(Boolean).join(delimiter);
  const child = spawn(cli.exe, [...cli.prefix, "app-server", "--listen", "stdio://"], {
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    env: { ...process.env, PATH: executablePath },
  });
  const lines = createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  const timeout = setTimeout(() => { lines.close(); child.kill(); }, 45_000);
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  const send = (request: object) => child.stdin.write(JSON.stringify(request) + "\n");
  let id = 0;
  async function read(method: string, params?: object) {
    const requestId = ++id;
    send({ id: requestId, method, params });
    for (;;) {
      const line = await messages.next();
      if (line.done) throw Error("Codex 用量接口未响应");
      try {
        const message = JSON.parse(line.value);
        if (message.id !== requestId) continue;
        if (message.error || !message.result) break;
        return message.result;
      } catch {
        continue;
      }
    }
    throw Error("Codex 用量接口未返回数据");
  }
  async function accountEmail() {
    const { account } = await read("account/read", { refreshToken: false });
    return typeof account?.email === "string" ? account.email.trim().toLowerCase() : "";
  }
  try {
    await read("initialize", { clientInfo: { name: "team_inventory_usage", version: "0.1.0" } });
    send({ method: "initialized" });
    const login = await accountEmail();
    if (!login) return;
    const { finalizedDays = [] } = await exchange(login);
    const { dailyUsageBuckets } = await read("account/usage/read");
    if (!Array.isArray(dailyUsageBuckets) || await accountEmail() !== login) return;
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
    const days = openOfficialUsageDays(dailyUsageBuckets, today, finalizedDays);
    for (let offset = 0; offset < days.length; offset += 62) {
      await exchange(login, days.slice(offset, offset + 62));
    }
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.kill();
  }
}
