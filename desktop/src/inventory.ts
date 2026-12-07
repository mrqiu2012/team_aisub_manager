import type { CatalogTool, EmployeeProfile, InventoryRow, Observation } from "./types";
import { displayPlanName } from "./subscriptionPlans";

export const productProviders = { codex: "openai", claude: "anthropic", cursor: "cursor", antigravity: "google" } as const;

export function isAssignedEmployeeAccount(profile: EmployeeProfile, report: Observation) {
  if (report.status !== "signed_in" || !report.login.trim()) return false;
  const providerCode = productProviders[report.tool];
  const login = report.login.trim().toLowerCase();
  return !!profile.assignedAccounts?.some(account =>
    account.providerCode === providerCode && account.login.trim().toLowerCase() === login);
}
export type Section =
  "工作台" | "待办事项" | "Token 用量" | "人员" | "设备" | "账号" | "订阅" | "财务" | "操作日志" | "设置";
export type AccountDetailTab = "info" | "subscription" | "people" | "devices" | "usage" | "activity";
export const accountSubscriptionShortcut = "new:subscription:";
export const passwordReviewResults = { done: "已改密", cancelled: "无需改密" } as const;
export type PersonDetailTab = "info" | "devices" | "accounts" | "history" | "handover";
export interface Screen {
  section: Section;
  id?: string;
  query: string;
  listPage?: number;
  accountTab?: AccountDetailTab;
  subscriptionTaskPlan?: string | null;
  personTab?: PersonDetailTab;
}
export const deviceKey = (r: InventoryRow) => r.DeviceID || r.InstallID;
export const reportKey = (r: InventoryRow) =>
  JSON.stringify([r.InstallID, r.Tool, r.Surface, r.PriorCustody ? r.ObservationID : null]);
export const provider = (r: InventoryRow) =>
  r.Provider ||
  (r.Tool === "Codex CLI"
    ? "OpenAI"
    : r.Tool === "Claude Code"
      ? "Anthropic"
      : r.Tool || "");
export const accountIdentityKey = (providerName: string, login: string) =>
  JSON.stringify([providerName, login.trim().toLowerCase()]);
const providerProducts: Partial<Record<string, string>> = {
  OpenAI: "ChatGPT",
  Anthropic: "Claude",
  Google: "Gemini",
  Cursor: "Grok Build",
};

export const productName = (vendor: string, fallback = "") =>
  providerProducts[vendor] ?? (fallback || vendor);

export function catalogProduct(tools: CatalogTool[], vendor: string) {
  const entries = tools.filter((tool) => tool.provider === vendor);
  return entries.find((tool) => tool.name === productName(vendor)) ?? entries[0];
}
export function observedAccountKey(r: InventoryRow) {
  return !r.AccountRetired && r.Status === "signed_in" && r.Login?.trim()
    ? accountIdentityKey(provider(r), r.Login)
    : "";
}
export function accountKey(r: InventoryRow) {
  return r.InactiveBinding ? "" : observedAccountKey(r);
}
export function group(rows: InventoryRow[], key: (r: InventoryRow) => string) {
  const map = new Map<string, InventoryRow[]>();
  for (const r of rows) {
    const id = key(r);
    if (!id) continue;
    const bucket = map.get(id);
    if (bucket) bucket.push(r);
    else map.set(id, [r]);
  }
  return map;
}
export const employeeKey = (r: InventoryRow) => r.EmployeeNo;
export function matches(r: InventoryRow, q: string) {
  const term = q.trim().toLowerCase();
  return [
    r.Name,
    r.EmployeeNo,
    r.Host,
    r.UserLabel,
    r.Tool,
    r.Login,
    r.Plan,
    r.Plan && displayPlanName(provider(r), r.Plan),
    r.OS,
    provider(r),
  ].some((v) => v?.toLowerCase().includes(term));
}
export const platform = (os: string) =>
  os === "macos" ? "macOS" : os === "windows" ? "Windows" : os;
