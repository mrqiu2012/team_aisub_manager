import catalog from "./subscriptionPlans.json";
import aliases from "./subscriptionPlanAliases.json";

interface SubscriptionPlan {
  name: string;
  price?: string;
  allowance?: string;
  legacy?: boolean;
  teamSeats?: boolean;
}

// Public web plans checked on 2026-12-05. The server uses the same catalog for writes.
// OpenAI: https://chatgpt.com/pricing/ and https://openai.com/business/pricing/
// Anthropic: https://claude.com/pricing
// Google: https://one.google.com/intl/en/about/google-ai-plans/
// Cursor: https://cursor.com/docs/models-and-pricing
const plans: Record<string, SubscriptionPlan[]> = catalog;

export function subscriptionPlans(provider?: string): readonly SubscriptionPlan[] {
  const key = provider?.toLowerCase() ?? "";
  return Object.hasOwn(plans, key) ? plans[key] : [];
}

const planAliases: Record<string, Record<string, string>> = {
  OpenAI: { "codex plus": "chatgpt plus" },
  Google: { "gemini pro": "google ai pro", "gemini plus": "google ai plus" },
};

export function findOfficialPlan(provider: string | undefined, name?: string | null) {
  const normalized = name?.trim().toLowerCase().replace(/(\d)x\b/g, "$1×") ?? "";
  const official = provider ? planAliases[provider]?.[normalized] ?? normalized : normalized;
  return subscriptionPlans(provider).find((plan) => plan.name.toLowerCase() === official);
}

const normalizePlanCode = (name: string) => name.toLowerCase().replace(/[_()\-]/g, " ")
  .replace(/×/g, "x").replace(/\s+/g, " ").trim();

const detectedNames = new Map(Object.entries(aliases).map(([vendor, groups]) => {
  const names = new Map<string, string>();
  for (const [name, codes] of [...Object.entries(groups.paid), ...Object.entries(groups.other)]) {
    names.set(normalizePlanCode(name), name);
    for (const code of codes) names.set(normalizePlanCode(code), name);
  }
  for (const plan of subscriptionPlans(vendor)) names.set(normalizePlanCode(plan.name), plan.name);
  return [vendor, { names, tierPending: new Set<string>(groups.tierPending) }] as const;
}));

export function displayPlanName(provider: string | undefined, value?: string | null, empty = "—"): string {
  const key = normalizePlanCode(value ?? "");
  if (!key) return empty;
  return detectedNames.get(provider?.toLowerCase() ?? "")?.names.get(key) ?? "套餐待确认";
}

export function needsPlanTier(provider?: string, name?: string | null): boolean {
  return !!detectedNames.get(provider?.toLowerCase() ?? "")?.tierPending.has(displayPlanName(provider, name));
}

export function displayPlanLabel(provider: string | undefined, value?: string | null, empty = "—"): string {
  const name = displayPlanName(provider, value, empty);
  return needsPlanTier(provider, value) ? name + "（档位待确认）" : name;
}
