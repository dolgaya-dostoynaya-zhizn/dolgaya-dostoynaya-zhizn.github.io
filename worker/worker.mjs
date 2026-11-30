// Public progress is reconciled from YooKassa, never from an unverified POST.
const SITE_ORIGIN = "https://dolgaya-dostoynaya-zhizn.github.io";
const API = "https://api.yookassa.ru/v3";
const SHOP_ID = "1528494";
const DESCRIPTION = "Добровольное пожертвование на уставную деятельность КРБОО «Долгая и достойная жизнь»";
const STARTED_AT = "2026-11-28T00:00:00.000Z";
const GOAL = 22000;
const REFRESH_MS = 5 * 60 * 1000;
const RETURN_URL = `${SITE_ORIGIN}/?donation_return=`;
const PAYMENT_METHODS = { sbp: "sbp", card: "bank_card", sberpay: "sberbank" };

function reply(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": SITE_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

function authHeader(env) {
  if (!env.YK_SECRET_KEY) throw new Error("YK_SECRET_KEY is missing");
  return `Basic ${btoa(`${SHOP_ID}:${env.YK_SECRET_KEY}`)}`;
}

function validConfirmationUrl(raw) {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && ["yoomoney.ru", "yookassa.ru"].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch { return false; }
}

async function createPayment(request, env) {
  if (request.headers.get("Origin") !== SITE_ORIGIN) return reply({ error: "Forbidden" }, 403);
  const raw = await request.text();
  if (raw.length > 256) return reply({ error: "Invalid request" }, 400);
  let input;
  try { input = JSON.parse(raw); } catch { return reply({ error: "Invalid JSON" }, 400); }
  const amount = input?.amount;
  const method = PAYMENT_METHODS[input?.method];
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 700000 || !method) {
    return reply({ error: "Invalid amount or method" }, 400);
  }
  const attempt = crypto.randomUUID();
  const response = await fetch(`${API}/payments`, {
    method: "POST",
    headers: {
      Authorization: authHeader(env),
      "Content-Type": "application/json",
      "Idempotence-Key": attempt,
    },
    body: JSON.stringify({
      amount: { value: `${amount}.00`, currency: "RUB" },
      payment_method_data: { type: method },
      confirmation: { type: "redirect", return_url: `${RETURN_URL}${attempt}` },
      capture: true,
      description: DESCRIPTION,
    }),
  });
  if (!response.ok) {
    console.error(`YooKassa payment creation: HTTP ${response.status}`);
    return reply({ error: "Payment temporarily unavailable" }, 502);
  }
  const payment = await response.json();
  const confirmationUrl = payment?.confirmation?.confirmation_url;
  if (!payment?.id || !validConfirmationUrl(confirmationUrl)) {
    return reply({ error: "Invalid payment response" }, 502);
  }
  await env.DONATIONS_KV.put(`attempt:${attempt}`, payment.id, { expirationTtl: 86400 });
  return reply({ confirmationUrl });
}

async function paymentStatus(url, env) {
  const attempt = url.searchParams.get("attempt");
  if (!attempt || !/^[0-9a-f-]{36}$/i.test(attempt)) return reply({ error: "Invalid attempt" }, 400);
  const paymentId = await env.DONATIONS_KV.get(`attempt:${attempt}`);
  if (!paymentId) return reply({ error: "Attempt not found" }, 404);
  const response = await fetch(`${API}/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: authHeader(env), Accept: "application/json" },
  });
  if (!response.ok) return reply({ error: "Payment status unavailable" }, 502);
  const payment = await response.json();
  return reply({ status: payment.status === "succeeded" ? "succeeded" : payment.status === "canceled" ? "canceled" : "pending" });
}

function kopecks(value) {
  if (typeof value !== "string" || !/^\d+\.\d{2}$/.test(value)) throw new Error("Invalid money amount");
  const [rubles, cents] = value.split(".").map(Number);
  return rubles * 100 + cents;
}

async function listObjects(resource, auth) {
  const items = [];
  let cursor;
  for (let page = 0; page < 100; page++) {
    const url = new URL(`${API}/${resource}`);
    url.searchParams.set("limit", "100");
    url.searchParams.set("created_at.gte", STARTED_AT);
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await fetch(url, { headers: { Authorization: auth, Accept: "application/json" } });
    if (!response.ok) throw new Error(`YooKassa ${resource}: HTTP ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data.items)) throw new Error(`Invalid YooKassa ${resource} response`);
    items.push(...data.items);
    if (!data.next_cursor) return items;
    cursor = data.next_cursor;
  }
  throw new Error(`YooKassa ${resource} pagination limit reached`);
}

async function reconcile(env) {
  if (!env.YK_SECRET_KEY) throw new Error("YK_SECRET_KEY is missing");
  const auth = `Basic ${btoa(`${SHOP_ID}:${env.YK_SECRET_KEY}`)}`;
  const [payments, refunds] = await Promise.all([
    listObjects("payments", auth),
    listObjects("refunds", auth),
  ]);
  const refundByPayment = new Map();
  const refundIds = new Set();
  for (const refund of refunds) {
    if (refund.status !== "succeeded" || refund.amount?.currency !== "RUB" || !refund.payment_id || refundIds.has(refund.id)) continue;
    refundIds.add(refund.id);
    refundByPayment.set(refund.payment_id, (refundByPayment.get(refund.payment_id) || 0) + kopecks(refund.amount.value));
  }
  const paymentIds = new Set();
  const accepted = [];
  for (const payment of payments) {
    if (payment.status !== "succeeded" || payment.test === true || payment.amount?.currency !== "RUB" || payment.description !== DESCRIPTION || paymentIds.has(payment.id)) continue;
    paymentIds.add(payment.id);
    const net = Math.max(0, kopecks(payment.amount.value) - (refundByPayment.get(payment.id) || 0));
    if (net > 0) accepted.push({ amount: net / 100, at: payment.captured_at || payment.created_at });
  }
  accepted.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const raised = accepted.reduce((sum, payment) => sum + payment.amount, 0);
  const state = {
    goal: GOAL,
    raised: Math.round(raised * 100) / 100,
    count: accepted.length,
    updatedAt: new Date().toISOString(),
    recent: accepted.slice(0, 3),
  };
  await env.DONATIONS_KV.put("reconciled_progress", JSON.stringify(state));
  return state;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS" && path === "/create-payment") return reply({ ok: true });
    if (request.method === "POST" && path === "/create-payment") {
      try { return await createPayment(request, env); }
      catch (error) { console.error(error); return reply({ error: "Payment temporarily unavailable" }, 503); }
    }
    if (request.method === "GET" && path === "/payment-status") {
      try { return await paymentStatus(url, env); }
      catch (error) { console.error(error); return reply({ error: "Payment status unavailable" }, 503); }
    }
    if (request.method === "POST" && path === "/yookassa-webhook") {
      // The form does not reliably deliver API webhooks. A public POST must never alter totals.
      return reply({ ok: true });
    }
    if (request.method !== "GET" || (path !== "/" && path !== "/progress")) return reply({ error: "Not found" }, 404);
    const cachedRaw = await env.DONATIONS_KV.get("reconciled_progress");
    const cached = cachedRaw ? JSON.parse(cachedRaw) : null;
    let state = cached;
    let stale = false;
    if (!cached || Date.now() - Date.parse(cached.updatedAt) >= REFRESH_MS) {
      try { state = await reconcile(env); }
      catch (error) { console.error(error); stale = true; }
    }
    if (!state) return reply({ error: "Progress temporarily unavailable" }, 503);
    const remaining = Math.max(0, GOAL - state.raised);
    return reply({ ...state, remaining, percent: Math.min(100, Math.round(state.raised / GOAL * 100)), stale });
  },
};
