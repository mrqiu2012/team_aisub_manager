import { createHash } from "node:crypto";
import { readdir, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Tool } from "./types";
export interface UsageEvent {
  tool: Tool;
  key: string;
  at: string;
  input: number;
  read: number;
  write: number;
  output: number;
  total: number;
}
const integer = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
// Only numeric metadata and an opaque event identifier leave the device.
export function usageLine(
  tool: Tool,
  session: string,
  line: string,
  since: number,
): UsageEvent | undefined {
  if (!line.includes(tool === "codex" ? '"token_count"' : '"usage"')) return;
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return;
  }
  const when = Date.parse(o?.timestamp);
  if (!Number.isFinite(when) || when < since || when > Date.now() + 300000)
    return;
  let id: string,
    input: number,
    read: number,
    write: number,
    output: number,
    total: number;
  if (tool === "codex") {
    if (o.type !== "event_msg" || o.payload?.type !== "token_count") return;
    const info = o.payload.info,
      u = info?.last_token_usage,
      cumulative = info?.total_token_usage?.total_tokens;
    if (
      !u ||
      !integer(cumulative) ||
      !integer(u.total_tokens) ||
      !integer(u.input_tokens) ||
      !integer(u.output_tokens)
    )
      return;
    read = u.cached_input_tokens ?? 0;
    if (!integer(read) || read > u.input_tokens) return;
    input = u.input_tokens - read;
    output = u.output_tokens;
    // The source total includes cached and reasoning tokens. Preserve that total.
    write = u.cache_write_input_tokens ?? 0;
    total = u.total_tokens;
    id = session + "/" + cumulative;
  } else {
    const m = o.message,
      u = m?.usage;
    if (
      o.type !== "assistant" ||
      !u ||
      typeof m.id !== "string" ||
      !m.id ||
      m.model === "<synthetic>"
    )
      return;
    id = m.id;
    input = u.input_tokens;
    output = u.output_tokens;
    read = u.cache_read_input_tokens ?? 0;
    write = u.cache_creation_input_tokens ?? 0;
    total = input + read + write + output;
  }
  if (![input, read, write, output, total].every(integer)) return;
  return {
    tool,
    key: createHash("sha256").update(id).digest("hex"),
    at: new Date(when).toISOString(),
    input,
    read,
    write,
    output,
    total,
  };
}
async function* logFiles(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  // Codex organizes active sessions by year/month/day; visit recent directories first.
  entries.sort((a, b) => b.name.localeCompare(a.name));
  for (const item of entries) {
    const path = join(dir, item.name);
    if (item.isDirectory()) yield* logFiles(path);
    else if (item.isFile() && item.name.endsWith(".jsonl")) yield path;
  }
}
export function initUsage(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS usage_cursor(path TEXT PRIMARY KEY,ino TEXT NOT NULL,pos INTEGER NOT NULL,skipping INTEGER NOT NULL,last_key TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS usage_outbox(tool TEXT NOT NULL,key TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(tool,key));
 CREATE TABLE IF NOT EXISTS usage_collection_outbox(tool TEXT NOT NULL,day TEXT NOT NULL,sent INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(tool,day))`);
}
// Checkpoint complete lines together with their counters. Large transcripts are read in bounded slices.
export async function collectUsage(db: DatabaseSync, registrationSince = 0) {
  const codex = process.env.CODEX_HOME || join(homedir(), ".codex"),
    claude = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const now = new Date(Date.now() + 8 * 3600000);
  const yesterday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1);
  const day = new Date(yesterday).toISOString().slice(0, 10);
  const yesterdayStart = yesterday - 8 * 3600000;
  const since = Math.max(
    Math.min(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 8 * 3600000, yesterdayStart),
    registrationSince,
  );
  const roots: [Tool, string][] = [
    ["claude", join(claude, "projects")],
    ["codex", join(codex, "sessions")],
    ["codex", join(codex, "archived_sessions")],
  ];
  const checkpoint = db.prepare(
    "SELECT ino,pos,skipping,last_key FROM usage_cursor WHERE path=?",
  );
  const save = db.prepare(
    "INSERT OR REPLACE INTO usage_cursor VALUES(?,?,?,?,?)",
  );
  const queue = db.prepare("INSERT OR REPLACE INTO usage_outbox VALUES(?,?,?)");
  const previousEvent = db.prepare(
    "SELECT body FROM usage_outbox WHERE tool=? AND key=?",
  );
  const scanned = new Set<Tool>();
  const unfinished = new Set<Tool>();
  let budget = 32 * 1024 * 1024;
  for (const [tool, dir] of roots) {
    try {
      if (!(await stat(dir)).isDirectory()) continue;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    scanned.add(tool);
    for await (const path of logFiles(dir)) {
      let fileInfo;
      try {
        fileInfo = await stat(path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw e;
      }
      if (fileInfo.mtimeMs < since) continue;
      const prior = checkpoint.get(path),
        ino = String(fileInfo.ino);
      const valid = prior?.ino === ino && Number(prior.pos) <= fileInfo.size;
      let pos = valid ? Number(prior.pos) : 0,
        skipping = valid && Boolean(prior.skipping),
        lastKey = valid ? String(prior.last_key) : "";
      if (pos >= fileInfo.size) continue;
      const session =
        basename(path).match(/([0-9a-f-]{36})\.jsonl$/i)?.[1] || basename(path);
      const file = await open(path, "r");
      try {
        let windowSize = 1024 * 1024;
        const sliceEnd = pos + 4 * 1024 * 1024;
        while (pos < fileInfo.size && pos < sliceEnd && budget > 0) {
          const size = Math.min(fileInfo.size - pos, windowSize);
          const buffer = Buffer.allocUnsafe(size);
          const { bytesRead } = await file.read(buffer, 0, size, pos);
          if (!bytesRead) break;
          const data = buffer.subarray(0, bytesRead),
            events: UsageEvent[] = [];
          let start = 0,
            end = data.indexOf(10);
          while (end >= 0) {
            if (!skipping) {
              const ev = usageLine(
                tool,
                session,
                data.toString("utf8", start, end),
                0,
              );
              if (ev) {
                if (
                  (tool !== "codex" || ev.key !== lastKey) &&
                  Date.parse(ev.at) >= since
                )
                  events.push(ev);
                lastKey = ev.key;
              }
            }
            skipping = false;
            start = end + 1;
            end = data.indexOf(10, start);
          }
          if (!start) {
            if (bytesRead < windowSize) break; // A partially written final line is retried.
            if (!skipping && windowSize < 16 * 1024 * 1024) {
              windowSize *= 2;
              continue;
            }
            start = bytesRead;
            skipping = true;
          }
          windowSize = 1024 * 1024;
          pos += start;
          budget -= start;
          db.exec("BEGIN");
          try {
            for (const ev of events) {
              const prev = previousEvent.get(ev.tool, ev.key);
              if (prev) {
                const old: UsageEvent = JSON.parse(String(prev.body));
                if (old.at < ev.at) ev.at = old.at;
                for (const k of [
                  "input",
                  "output",
                  "read",
                  "write",
                  "total",
                ] as const)
                  ev[k] = Math.max(ev[k], old[k]);
              }
              queue.run(ev.tool, ev.key, JSON.stringify(ev));
            }
            save.run(path, ino, pos, Number(skipping), lastKey);
            db.exec("COMMIT");
          } catch (e) {
            db.exec("ROLLBACK");
            throw e;
          }
        }
      } finally {
        await file.close();
      }
      if (pos < fileInfo.size || skipping) unfinished.add(tool);
      if (
        budget <= 0 ||
        Number(db.prepare("SELECT count(*) AS n FROM usage_outbox").get()?.n) >
          4000
      )
        return;
    }
  }
  const saveCoverage = db.prepare("INSERT OR IGNORE INTO usage_collection_outbox(tool,day) VALUES(?,?)");
  for (const tool of scanned) {
    if (!unfinished.has(tool) && yesterdayStart >= registrationSince) saveCoverage.run(tool, day);
  }
  db.prepare("DELETE FROM usage_collection_outbox WHERE sent=1 AND day<?").run(day);
}
