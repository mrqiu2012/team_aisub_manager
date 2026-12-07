const { test } = require("node:test");
const assert = require("node:assert/strict");
const { usageLine } = require("../build/usage");
test("CLI counts preserve the source total, exclude double counting cache and omit transcript fields", () => {
  const timestamp = new Date().toISOString();
  const codex = {
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: {
          input_tokens: 100,
          cached_input_tokens: 85,
          output_tokens: 10,
          reasoning_output_tokens: 2,
          total_tokens: 110,
        },
        total_token_usage: { total_tokens: 1234 },
      },
    },
  };
  const c = usageLine("codex", "session-id", JSON.stringify(codex), 0);
  assert.deepEqual([c.input, c.read, c.output, c.total], [15, 85, 10, 110]);
  assert.equal(
    usageLine(
      "codex",
      "session-id",
      JSON.stringify({
        ...codex,
        timestamp: new Date(Date.now() - 1000).toISOString(),
      }),
      0,
    ).key,
    c.key,
  );
  const claude = {
    timestamp,
    type: "assistant",
    message: {
      id: "local-id",
      content: "NEVER_EXPORT",
      usage: {
        input_tokens: 9,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 2,
        output_tokens: 7,
      },
    },
  };
  const event = usageLine("claude", "local", JSON.stringify(claude), 0);
  assert.equal(event.total, 21);
  assert.match(event.key, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(event).includes("NEVER_EXPORT"));
  assert.equal(
    usageLine("claude", "local", JSON.stringify(claude), Date.now() + 1000),
    undefined,
  );
});
