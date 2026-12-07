import { accountIdentityKey, productName } from "./inventory";
import type { WalletEntry } from "./types";

export const financeDimensions = {
  employee: "按人员",
  provider: "按厂商",
  product: "按产品",
  account: "按账号",
} as const;

export type FinanceDimension = keyof typeof financeDimensions;
export type FinanceGroup = {
  key: string;
  label: string;
  context?: string;
  amount: bigint;
  entries: Set<number>;
};

export const financeScale = 10_000n;

export function financeUnits(value: string) {
  const negative = value.startsWith("-");
  const [whole, fraction = ""] = (negative ? value.slice(1) : value).split(".");
  const amount = BigInt(whole) * financeScale + BigInt(fraction.padEnd(4, "0"));
  return negative ? -amount : amount;
}

export function financeAmount(amount: bigint, currency: string) {
  const cents = ((amount < 0n ? -amount : amount) + 50n) / 100n;
  return `${currency} ${amount < 0n && cents > 0n ? "-" : ""}${(cents / 100n).toLocaleString("zh-CN")}.${(cents % 100n).toString().padStart(2, "0")}`;
}

export function rankExpenses(
  entries: WalletEntry[],
  dimension: FinanceDimension,
) {
  const groups = new Map<string, FinanceGroup>();
  for (const row of entries) {
    const amount = -financeUnits(row.delta);
    if (amount <= 0n) continue;
    const vendor = row.provider || "未登记厂商";
    let key: string, label: string, context: string | undefined;
    switch (dimension) {
      case "provider":
        key = vendor;
        label = vendor;
        break;
      case "product":
        key = vendor;
        label = productName(row.provider || "") || "未登记产品";
        context = vendor;
        break;
      case "account":
        label = row.login || (row.sharedAccounts ? "多账号共用" : "未归属账号");
        key = row.login ? accountIdentityKey(vendor, row.login) : JSON.stringify([row.sharedAccounts]);
        context = row.login ? vendor : undefined;
        break;
      case "employee":
        label = row.sharedPeople ? "共享费用" : row.name || "未归属人员";
        key = JSON.stringify([row.employee, row.sharedPeople]);
        context = row.employee || undefined;
        break;
    }
    const group = groups.get(key) ?? { key, label, context, amount: 0n, entries: new Set<number>() };
    group.amount += amount;
    group.entries.add(row.id);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) =>
    a.amount === b.amount
      ? a.label.localeCompare(b.label)
      : a.amount > b.amount
        ? -1
        : 1,
  );
}
