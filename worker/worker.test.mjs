import assert from "node:assert/strict";
import test from "node:test";
import worker from "./worker.mjs";

const description = "Добровольное пожертвование на уставную деятельность КРБОО «Долгая и достойная жизнь»";

test("reconciles paid donations and successful refunds without counting POSTs", async () => {
  const store = new Map();
  const env = {
    YK_SECRET_KEY: "test-only",
    DONATIONS_KV: {
      get: async key => store.get(key) ?? null,
      put: async (key, value) => store.set(key, value),
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const path = new URL(url).pathname;
    const items = path.endsWith("/payments") ? [
      { id: "p1", status: "succeeded", amount: { value: "10.00", currency: "RUB" }, description, created_at: "2026-11-28T15:00:00Z" },
      { id: "p2", status: "succeeded", amount: { value: "200.00", currency: "RUB" }, description, created_at: "2026-11-29T05:30:00Z" },
      { id: "p3", status: "succeeded", amount: { value: "10.00", currency: "RUB" }, description, created_at: "2026-11-29T09:03:00Z" },
      { id: "failed", status: "canceled", amount: { value: "50.00", currency: "RUB" }, description },
    ] : [{ id: "r1", payment_id: "p2", status: "succeeded", amount: { value: "5.00", currency: "RUB" } }];
    return Response.json({ items });
  };
  try {
    const first = await worker.fetch(new Request("https://example.org/progress"), env);
    const state = await first.json();
    assert.equal(state.raised, 215);
    assert.equal(state.count, 3);
    assert.equal(state.remaining, 21785);
    assert.equal(state.stale, false);
    const fake = await worker.fetch(new Request("https://example.org/yookassa-webhook", { method: "POST", body: "fake" }), env);
    assert.equal(fake.status, 200);
    assert.equal((await (await worker.fetch(new Request("https://example.org/progress"), env)).json()).raised, 215);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("direct SBP uses the same donation description and checks payment status", async () => {
  const store = new Map();
  const env = {
    YK_SECRET_KEY: "test-only",
    DONATIONS_KV: {
      get: async key => store.get(key) ?? null,
      put: async (key, value) => store.set(key, value),
    },
  };
  const originalFetch = globalThis.fetch;
  let created;
  globalThis.fetch = async (url, options) => {
    if (options.method === "POST") {
      created = JSON.parse(options.body);
      assert.equal(options.headers["Idempotence-Key"].length, 36);
      return Response.json({ id: "payment-1", confirmation: { confirmation_url: "https://yoomoney.ru/checkout/payments/sbp?orderId=test" } });
    }
    assert.equal(new URL(url).pathname, "/v3/payments/payment-1");
    return Response.json({ status: "succeeded" });
  };
  try {
    const request = new Request("https://example.org/create-payment", {
      method: "POST",
      headers: { Origin: "https://dolgaya-dostoynaya-zhizn.github.io", "Content-Type": "application/json" },
      body: JSON.stringify({ amount: 200, method: "sbp" }),
    });
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).confirmationUrl.startsWith("https://yoomoney.ru/checkout/payments/sbp"), true);
    assert.equal(created.amount.value, "200.00");
    assert.equal(created.description, description);
    assert.equal(created.payment_method_data.type, "sbp");
    assert.equal(created.capture, true);
    const attempt = new URL(created.confirmation.return_url).searchParams.get("donation_return");
    const status = await worker.fetch(new Request(`https://example.org/payment-status?attempt=${attempt}`), env);
    assert.deepEqual(await status.json(), { status: "succeeded" });
    const invalid = await worker.fetch(new Request("https://example.org/create-payment", {
      method: "POST", headers: { Origin: "https://other.example" }, body: JSON.stringify({ amount: 200, method: "sbp" }),
    }), env);
    assert.equal(invalid.status, 403);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
