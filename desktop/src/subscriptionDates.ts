export const billingCycles = new Map([
  [1, "每月"],
  [3, "每季度"],
  [6, "每半年"],
  [12, "每年"],
]);

// Add calendar months in UTC so the date is independent of the device's time zone.
export function subscriptionExpiry(purchasedOn: string, cycle: number) {
  if (!purchasedOn) return "";
  const [year, month, day] = purchasedOn.split("-").map(Number);
  const end = new Date(0);
  end.setUTCFullYear(year, month + cycle, 0);
  end.setUTCDate(Math.min(day, end.getUTCDate()));
  return end.toISOString().split("T")[0];
}
