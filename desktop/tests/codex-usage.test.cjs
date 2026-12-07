const assert = require("node:assert/strict");
const test = require("node:test");
const { openOfficialUsageDays } = require("../build/codexUsage.js");

test("official sync backfills historical account days and skips finalized and future days", () => {
  const days = [
    { startDate: "2026-11-26", tokens: 24528793 },
    { startDate: "2026-11-30", tokens: 10 },
    { startDate: "2026-12-01", tokens: 20 },
    { startDate: "2026-12-04", tokens: 40 },
    { startDate: "2026-12-05", tokens: 0 },
    { startDate: "2026-12-06", tokens: 80 },
  ];
  assert.deepEqual(openOfficialUsageDays(days, "2026-12-05", ["2026-12-01"]), [
    { day: "2026-11-26", tokens: 24528793 },
    { day: "2026-11-30", tokens: 10 },
    { day: "2026-12-04", tokens: 40 },
    { day: "2026-12-05", tokens: 0 },
  ]);
  assert.deepEqual(openOfficialUsageDays(days, "2026-12-01", []), [
    { day: "2026-11-26", tokens: 24528793 },
    { day: "2026-11-30", tokens: 10 },
    { day: "2026-12-01", tokens: 20 },
  ]);
});
