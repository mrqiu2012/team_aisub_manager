const assert = require("node:assert/strict");
const test = require("node:test");
const { rankExpenses } = require("../build/financeRanking.js");

test("two payments of 100, including one shared account", () => {
  const entries = [
    { id: 1, provider: "OpenAI", login: "account-a", name: "员工甲", employee: "001", delta: "-100.0000", sharedPeople: false },
    { id: 2, provider: "OpenAI", login: "account-b", name: null, employee: null, delta: "-100.0000", sharedPeople: true },
  ];
  const people = rankExpenses(entries, "employee");
  for (const [name,id] of [["员工甲",1],["共享费用",2]]) {
    const group = people.find(r => r.label === name);
    assert.equal(group.amount, 1_000_000n);
    assert.deepEqual([...group.entries], [id]);
  }
  for (const dimension of ["account","product","provider","employee"]) {
    const groups = rankExpenses(entries, dimension);
    assert.equal(groups.reduce((sum,g) => sum+g.amount, 0n), 2_000_000n);
    assert.deepEqual(groups.flatMap(g => [...g.entries]).sort(), [1,2]);
  }
});
