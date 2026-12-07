const assert = require("node:assert/strict");
const test = require("node:test");
const { buildScope } = require("../build/linkedScope.js");
const { accountIdentityKey } = require("../build/inventory.js");

const key = accountIdentityKey("OpenAI", "shared");
const account = (id, provider, login, memberIds) => ({
  id,
  provider,
  login,
  memberIds,
});
const people = [
  { id: 1, no: "A", name: "甲" },
  { id: 2, no: "B", name: "乙" },
];
const relations = {
  directory: {
    people,
    devices: [
      { id: 3, label: "Mac", personId: 1 },
      { id: 4, label: "PC", personId: 2 },
    ],
  },
  catalog: {
    records: [
      account(5, "OpenAI", "shared", [1, 2]),
      account(6, "Anthropic", "shared", [2]),
    ],
    tools: [],
  },
  subscriptions: [
    { id: 7, accounts: [], previousAccounts: ["shared"], provider: "OpenAI" },
  ],
};
const inventory = [
  { DeviceID: "3", Provider: "OpenAI", Login: "shared", Status: "signed_in" },
  {
    DeviceID: "4",
    Provider: "OpenAI",
    Login: "shared",
    Status: "signed_in",
    PriorCustody: true,
  },
];
const scope = (kind, value) =>
  buildScope({ kind, value }, relations, inventory);

test("account links members, live devices and subscription by vendor and login", () => {
  const s = scope("account", key);
  assert.ok(s.person(1) && s.person(2) && s.device(3));
  assert.equal(s.device(4), false);
  assert.ok(s.subscription(relations.subscriptions[0]));
  assert.ok(s.task({ subscriptionId: 7 }));
  assert.equal(s.account(accountIdentityKey("Anthropic", "shared")), false);
});
test("spend follows posting snapshot and device usage follows the reporting device", () => {
  const entry = {
    amount: 100,
    employee: null,
    provider: "OpenAI",
    sharedPeople: true,
    seats: [
      { login: "shared", people: [{ id: 1 }, { id: 2 }] },
      { login: "other", people: [{ id: 1 }] },
    ],
  };
  for (const id of ["1", "2"])
    assert.deepEqual(
      [entry].filter(scope("person", id).expense).map((e) => e.amount),
      [100],
    );
  assert.equal(
    scope("person", "1").expense({ ...entry, seats: [], employee: "B" }),
    false,
  );
  assert.equal(
    scope("device", "3").usage({
      deviceId: "4",
      login: "shared",
      provider: "OpenAI",
    }),
    false,
  );
  assert.equal(scope("device", "3").expense(entry), true);
  assert.equal(scope("provider", "Anthropic").expense(entry), false);
  assert.equal(buildScope(null, relations, []).expense(entry), true);
});
