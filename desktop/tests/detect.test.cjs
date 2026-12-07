const { test } = require("node:test");
const assert = require("node:assert/strict");
const { codexFields, claudeFields } = require("../build/detect");
const { displayPlanLabel, displayPlanName, findOfficialPlan, needsPlanTier } = require("../build/subscriptionPlans");
test("absence of an account differs from a failed status query", () => {
  assert.equal(codexFields({ account: null }).status, "signed_out");
  assert.equal(codexFields({}).status, "unavailable");
  assert.equal(claudeFields({ loggedIn: false }).status, "signed_out");
  assert.equal(claudeFields({ error: "unreachable" }).status, "unavailable");
});
test("identity projection excludes unrelated fields and handles missing email", () => {
  assert.deepEqual(
    codexFields({
      account: {
        type: "chatgpt",
        email: "u@example.org",
        planType: "plus",
        extra: "private",
      },
    }),
    { status: "signed_in", login: "u@example.org", plan: "plus" },
  );
  assert.deepEqual(
    claudeFields({ loggedIn: true, subscriptionType: "max", extra: "private" }),
    { status: "signed_in", login: "", plan: "max" },
  );
});

test("vendor codes use familiar display names without choosing a billing tier", () => {
  const report = codexFields({ account: { email: "u@example.org", planType: "prolite" } });
  assert.equal(report.plan, "prolite");
  assert.equal(displayPlanName("OpenAI", report.plan), "ChatGPT Pro 100");
  assert.equal(displayPlanName("OpenAI", "pro"), "ChatGPT Pro 200");
  assert.equal(displayPlanName("OpenAI", "promax"), "ChatGPT Pro 500");
  assert.equal(displayPlanName("OpenAI", "self_serve_business_prolite"), "ChatGPT Business Premium");
  assert.equal(findOfficialPlan("OpenAI", report.plan), undefined);
  assert.equal(needsPlanTier("OpenAI", report.plan), false);
  assert.equal(displayPlanLabel("OpenAI", "ChatGPT Pro"), "ChatGPT Pro（档位待确认）");
  assert.equal(displayPlanName("OpenAI", "ChatGPT Pro 200"), "ChatGPT Pro 200");
  assert.equal(displayPlanName("Anthropic", "max_5x"), "Claude Max 5×");
  assert.equal(displayPlanName("Anthropic", "ultra"), "Claude Ultra 10×");
  assert.equal(displayPlanLabel("Google", "ultra"), "Google AI Ultra（档位待确认）");
  assert.equal(displayPlanName("Google", "Antigravity Starter Quota"), "Antigravity 基础额度");
  assert.equal(displayPlanName("Cursor", "supergrok_heavy"), "SuperGrok Heavy");
  assert.equal(displayPlanName("OpenAI", "unmapped_plan_123"), "套餐待确认");
  assert.equal(displayPlanName("Google", ""), "—");
});
