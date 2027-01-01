// Test Cloudflare Worker bot XAU dengan Node (fetch & env di-mock).
// Jalankan: node test_worker.mjs   (dari folder cloudflare/)
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// worker.js adalah ES module; salin ke .mjs supaya Node mau mengimpornya
// tanpa package.json "type": "module".
const here = dirname(fileURLToPath(import.meta.url));
const tmpCopy = join(mkdtempSync(join(tmpdir(), "cf-worker-test-")), "worker.mjs");
copyFileSync(join(here, "worker.js"), tmpCopy);
const worker = await import(tmpCopy);
const {
  analyze, buildReply, buildTradePlan, findFvgs, formatOutlook, lotSize, _clearCache,
} = worker;
const handler = worker.default;

const ENV = { TELEGRAM_BOT_TOKEN: "test-token", WEBHOOK_SECRET: "rahasia-tes" };

// --- Mock fetch global -------------------------------------------------------
let telegramCalls = [];
let biquoteBars = null; // fungsi (interval, limit) -> bars

function installMockFetch() {
  telegramCalls = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.startsWith("https://api.telegram.org/")) {
      const method = u.split("/").at(-1);
      const payload = JSON.parse(options.body || "{}");
      telegramCalls.push({ method, payload });
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    if (u.startsWith("https://biquote.io/api/XAUUSD/ohlc")) {
      const params = new URL(u).searchParams;
      const bars = biquoteBars(params.get("interval"), Number(params.get("limit")));
      return Response.json({ bars });
    }
    if (u === "https://biquote.io/api/XAUUSD") {
      return Response.json({ mid: 3577, marketState: "open" });
    }
    throw new Error(`fetch tidak di-mock: ${u}`);
  };
}
installMockFetch();

// ctx mock: tangkap promise waitUntil supaya bisa di-await di test.
function mockCtx() {
  const pending = [];
  return {
    pending,
    waitUntil(p) { pending.push(p); },
    async flush() { await Promise.all(pending); },
  };
}

function webhookRequest(update, secret = ENV.WEBHOOK_SECRET) {
  return new Request("https://bot.example.workers.dev/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": secret,
    },
    body: JSON.stringify(update),
  });
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// --- Data sintetis -----------------------------------------------------------
// Tren naik bergelombang (HH/HL + pullback) yang berakhir di harga sama
// untuk semua timeframe, dengan wick bervariasi supaya swing terbentuk.
function waveSeries(stepMinutes, count, baseMs, slope, amp, phase = 10, endPrice = 3577) {
  const period = 16;
  const closes = [];
  for (let i = 0; i < count; i++) {
    closes.push(
      endPrice -
        slope * (count - 1 - i) +
        amp * Math.sin(((i + phase) * 2 * Math.PI) / period) -
        amp * Math.sin(((count - 1 + phase) * 2 * Math.PI) / period),
    );
  }
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c - slope;
    const wickUp = 0.22 + 0.09 * ((i * 37) % 5);
    const wickDown = 0.22 + 0.09 * ((i * 53) % 5);
    return {
      time: baseMs + stepMinutes * 60_000 * i,
      open: o,
      high: Math.max(o, c) + wickUp,
      low: Math.min(o, c) - wickDown,
      close: c,
    };
  });
}

const BASE = Date.UTC(2026, 11, 30);
function syntheticCandles() {
  return {
    M15: waveSeries(15, 192, BASE, 0.55, 6),
    H1: waveSeries(60, 168, BASE, 1.1, 9),
    H4: waveSeries(240, 180, BASE, 1.6, 14),
    D1: waveSeries(1440, 120, BASE, 2.2, 20),
  };
}

// --- Tests -------------------------------------------------------------------
await test("health route GET /", async () => {
  const res = await handler.fetch(new Request("https://bot.example.workers.dev/"), ENV, mockCtx());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "socialufo-xau-outlook-bot");
});

await test("webhook menolak secret salah / kosong", async () => {
  installMockFetch();
  const update = { message: { chat: { id: 1 }, from: { id: 2, first_name: "Social" }, text: "/start" } };
  const res = await handler.fetch(webhookRequest(update, "salah"), ENV, mockCtx());
  assert.equal(res.status, 403);
  assert.equal(telegramCalls.length, 0);
  // Tanpa WEBHOOK_SECRET di env, semua ditolak.
  const res2 = await handler.fetch(webhookRequest(update), { TELEGRAM_BOT_TOKEN: "x" }, mockCtx());
  assert.equal(res2.status, 403);
});

await test("/start membalas sapaan + menu", async () => {
  installMockFetch();
  const ctx = mockCtx();
  const update = { message: { chat: { id: 42 }, from: { id: 7, first_name: "Social" }, text: "/start" } };
  const res = await handler.fetch(webhookRequest(update), ENV, ctx);
  assert.equal(res.status, 200);
  await ctx.flush();
  assert.equal(telegramCalls.length, 1);
  assert.equal(telegramCalls[0].method, "sendMessage");
  assert.equal(telegramCalls[0].payload.chat_id, 42);
  assert.match(telegramCalls[0].payload.text, /Halo Social!/);
  assert.match(telegramCalls[0].payload.text, /Selamat datang di Socialufo Bot/);
  assert.ok(telegramCalls[0].payload.reply_markup.inline_keyboard);
});

await test("perintah dasar /ping /echo /id /help /menu + grup @Bot", async () => {
  assert.match(buildReply("/ping")[0], /Pong/);
  assert.equal(buildReply("/echo halo ufo")[0], "halo ufo");
  assert.match(buildReply("/echo")[0], /\/echo/);
  assert.match(buildReply("/id", "teman", 123, 456)[0], /123/);
  assert.match(buildReply("/help")[0], /\/outlook/);
  assert.ok(buildReply("/menu")[1]);
  assert.match(buildReply("/start@SocialufoBot", "Social")[0], /Selamat datang/);
  assert.match(buildReply("/ngawur")[0], /\/help/);
  assert.match(buildReply("halo bot")[0], /halo bot/);
});

await test("/lot math: 1000 1 3577 3572 -> 0.02", async () => {
  const r = lotSize(1000, 1, 3577, 3572);
  assert.equal(r.riskUsd, 10);
  assert.equal(r.distance, 5);
  assert.equal(r.lot, 0.02);
  assert.match(buildReply("/lot 1000 1 3577 3572")[0], /Lot: 0\.02/);
  assert.match(buildReply("/lot 1000 1")[0], /Format:/);
  assert.match(buildReply("/lot a b c d")[0], /tidak valid/);
  // Di bawah minimum 0.01
  assert.match(buildReply("/lot 100 1 3577 3567")[0], /di bawah minimum 0\.01/);
});

await test("trade plan BUY wajib RR TP2 >= 1:2", async () => {
  const zone = { kind: "demand", low: 100, high: 104, timeframe: "H1", fresh: true };
  // Buy limit ideal 101 (25% zona), SL 99 (buffer 1), risk 2 -> TP2 >= 105.
  const plan = buildTradePlan("BUY", 110, zone, [105, 109, 115], 1);
  assert.equal(plan.status, "TUNGGU RETEST");
  assert.equal(plan.entry, 101);
  assert.equal(plan.limitOption.entry, 101);
  assert.equal(plan.midpoint, 102);
  assert.equal(plan.stopLoss, 99);
  assert.equal(plan.tp2, 105);
  assert.ok(plan.rrTp2 >= 2.0);
  assert.equal(plan.rrOk, true);
});

await test("NO TRADE bila tidak ada target RR 1:2", async () => {
  const zone = { kind: "demand", low: 100, high: 104, timeframe: "H1", fresh: true };
  const plan = buildTradePlan("BUY", 110, zone, [103, 104], 1);
  assert.equal(plan.status, "NO TRADE");
  assert.equal(plan.rrOk, false);
  assert.match(plan.reason, /RR 1:2/);
  assert.equal(plan.tp2, 105); // level minimal yang dibutuhkan dari limit 101
});

await test("SELL di dalam zona = VALID, SL di atas entry", async () => {
  const zone = { kind: "supply", low: 196, high: 200, timeframe: "M15", fresh: true };
  const plan = buildTradePlan("SELL", 198, zone, [194, 190, 185], 1);
  assert.equal(plan.status, "VALID");
  assert.ok(plan.stopLoss > plan.entry);
  assert.ok(plan.tp2 < plan.entry);
  assert.ok(plan.rrTp2 >= 2.0);
});

await test("sell limit ideal di atas harga sekarang, RR lebih baik dari market", async () => {
  // Skenario live: harga 3,576.89 di paruh bawah supply 3,576.01-3,579.08,
  // area Discount. Sell limit ideal = 75% zona = 3,578.31, SL 3,580.90.
  const zone = { kind: "supply", low: 3576.01, high: 3579.08, timeframe: "M15", fresh: true };
  const plan = buildTradePlan(
    "SELL", 3576.89, zone, [3574.15, 3570.73, 3568.01, 3565.13], 1.82, [],
    { premium: false, marketClosed: true },
  );
  assert.ok(Math.abs(plan.limitOption.entry - 3578.3125) < 1e-9);
  assert.ok(plan.limitOption.entry > 3576.89, "sell limit di atas harga sekarang");
  assert.equal(plan.marketOption.entry, 3576.89);
  assert.ok(Math.abs(plan.stopLoss - 3580.9) < 1e-9);
  // Target TP sama untuk kedua opsi, RR limit lebih baik.
  assert.equal(plan.limitOption.tp2, plan.marketOption.tp2);
  assert.ok(plan.limitOption.rrTp2 > plan.marketOption.rrTp2);
  // Filter RR: limit lolos 1:2, market tidak -> plan tetap valid via limit.
  assert.equal(plan.limitOption.rrOk, true);
  assert.equal(plan.marketOption.rrOk, false);
  assert.equal(plan.rrOk, true);
  assert.notEqual(plan.status, "NO TRADE");
  assert.match(plan.recommendation, /Utamakan sell limit/);
  assert.match(plan.recommendation, /tidak lolos/);
  assert.match(plan.recommendation, /Market tutup/);
  assert.match(plan.recommendation, /revalidasi/);
});

await test("buy limit ideal di bawah harga sekarang, RR lebih baik dari market", async () => {
  const zone = { kind: "demand", low: 100, high: 104, timeframe: "H1", fresh: true };
  const plan = buildTradePlan("BUY", 103, zone, [104.5, 108, 112], 1);
  assert.equal(plan.limitOption.entry, 101); // 25% zona
  assert.ok(plan.limitOption.entry < 103, "buy limit di bawah harga sekarang");
  assert.equal(plan.marketOption.entry, 103);
  assert.equal(plan.limitOption.tp2, plan.marketOption.tp2);
  assert.ok(plan.limitOption.rrTp2 > plan.marketOption.rrTp2);
  assert.equal(plan.limitOption.rrOk, true);
  assert.equal(plan.marketOption.rrOk, false); // RR market 1:1.25
  assert.match(plan.recommendation, /Utamakan buy limit/);
});

await test("RR filter dari limit: market lolos tapi limit tidak = NO TRADE", async () => {
  // Harga sudah melewati level sell limit ideal (199), target hanya 195.5:
  // RR limit 1:1.75 (tidak lolos), RR market 1:2.67 (lolos hitungan).
  const zone = { kind: "supply", low: 196, high: 200, timeframe: "M15", fresh: true };
  const plan = buildTradePlan("SELL", 199.5, zone, [195.5], 1);
  assert.equal(plan.limitOption.rrOk, false);
  assert.equal(plan.marketOption.rrOk, true);
  assert.equal(plan.status, "NO TRADE");
  assert.equal(plan.rrOk, false);
  assert.match(plan.recommendation, /tetap NO TRADE/);
  assert.match(plan.recommendation, /entry limit ideal/);
});

await test("bullish FVG terdeteksi", async () => {
  const c = (o, h, l, cl, i) => ({ time: BASE + i * 900_000, open: o, high: h, low: l, close: cl });
  const candles = [
    c(100, 101, 99, 100.5, 0),
    c(100.5, 105, 100.4, 104.8, 1),
    c(104.8, 106, 103, 105.5, 2), // low 103 > high candle0 101
  ];
  const fvgs = findFvgs(candles, "M15");
  assert.equal(fvgs.length, 1);
  assert.equal(fvgs[0].kind, "bullish_fvg");
  assert.equal(fvgs[0].low, 101);
  assert.equal(fvgs[0].high, 103);
});

await test("analyze + format outlook sintetis profesional", async () => {
  const candles = syntheticCandles();
  const now = candles.M15.at(-1).time + 10 * 60_000;
  const result = analyze(candles, "data tes", {}, now);
  const text = formatOutlook(result);
  assert.match(text, /OUTLOOK XAUUSD — SMC \+ SnD \+ ICT/);
  assert.match(text, /HTF bias \(D1\/H4\)/);
  assert.match(text, /LTF konfirmasi \(H1\/M15\)/);
  assert.match(text, /Likuiditas:/);
  assert.match(text, /PDH .* \| PDL /);
  assert.match(text, /Dealing range H4:.*EQ/);
  assert.match(text, /bukan sinyal pasti/); // disclaimer
  assert.equal(result.bias, "BULLISH");
  assert.ok(result.plan, "plan harus terbentuk pada data tren sintetis");
  assert.equal(result.plan.direction, "BUY");
  assert.equal(result.plan.status, "TUNGGU RETEST");
  assert.ok(result.plan.rrTp2 >= 2.0, "TP2 wajib RR >= 1:2");
  assert.ok(result.plan.tp3 > result.plan.tp2, "TP3 di atas TP2");
  assert.match(text, /TRADE PLAN BUY — TUNGGU RETEST/);
  assert.match(text, /Zona entry: .*FVG|Zona entry: .*OB/);
  assert.match(text, /Opsi 1 — Entry limit ideal/);
  assert.match(text, /Buy limit: [\d,]+\.\d{2}.*25% zona/);
  assert.match(text, /Opsi 2 — Entry sekarang \/ market \(kondisional\)/);
  assert.match(text, /Jangan market entry tanpa konfirmasi/);
  assert.match(text, /Rekomendasi:/);
  assert.match(text, /SL bersama: [\d,]+\.\d{2}/);
  assert.match(text, /Risk: [\d,]+\.\d{2} poin = \$[\d,]+\.\d{2} per 0\.01 lot/);
  assert.match(text, /TP1: .*RR 1:\d+\.\d{2}/);
  assert.match(text, /TP2: .*RR 1:\d+\.\d{2}.*min 1:2/);
  assert.match(text, /TP3: .*RR 1:\d+\.\d{2}/);
  assert.match(text, /Invalidasi: close H1/);
  assert.match(text, /Grade [ABC]/);
  assert.match(text, /Konfluensi:/);
  console.log("---- contoh outlook sintetis ----");
  console.log(text);
  console.log("--------------------------------");
});

await test("market tutup terflag + status TUNGGU MARKET OPEN / NO TRADE", async () => {
  const candles = syntheticCandles();
  const now = candles.M15.at(-1).time + 10 * 60_000;
  const result = analyze(candles, "data tes", { marketState: "closed" }, now);
  assert.equal(result.marketClosed, true);
  const text = formatOutlook(result);
  assert.match(text, /Market tampak tutup/);
  if (result.plan) {
    assert.ok(["TUNGGU MARKET OPEN", "NO TRADE"].includes(result.plan.status));
    // Market tutup: tidak boleh ada instruksi entry sekarang.
    assert.doesNotMatch(text, /entry sekarang/i);
    assert.doesNotMatch(text, /(buy|sell) sekarang/i);
    assert.match(text, /Opsi 2 — Entry saat market buka \(kondisional, bukan sekarang\)/);
    assert.match(text, /Jangan entry saat market tutup/);
    assert.match(text, /revalidasi/);
    assert.match(text, /gap/);
    assert.match(text, /spread/);
    assert.match(text, /Opsi 1 — Entry limit ideal/);
  }
});

await test("/outlook end-to-end via webhook + biquote mock", async () => {
  installMockFetch();
  _clearCache();
  const nowMs = Date.now();
  const stepMs = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
  const shapes = { "15m": [0.55, 6], "1h": [1.1, 9], "4h": [1.6, 14], "1d": [2.2, 20] };
  biquoteBars = (interval, limit) => {
    const step = stepMs[interval];
    const [slope, amp] = shapes[interval];
    const candles = waveSeries(step / 60_000, limit, nowMs - step * limit, slope, amp);
    return candles.map((c) => ({
      openTime: c.time, open: c.open, high: c.high, low: c.low, close: c.close, isOpen: false,
    }));
  };
  const ctx = mockCtx();
  const update = { message: { chat: { id: 42 }, from: { id: 7, first_name: "Social" }, text: "/outlook" } };
  const res = await handler.fetch(webhookRequest(update), ENV, ctx);
  assert.equal(res.status, 200);
  await ctx.flush();
  const sends = telegramCalls.filter((c) => c.method === "sendMessage");
  assert.equal(sends.length, 2);
  assert.match(sends[0].payload.text, /Sebentar, aku ambil data XAUUSD/);
  assert.match(sends[1].payload.text, /OUTLOOK XAUUSD/);
  assert.match(sends[1].payload.text, /Sumber: biquote XAUUSD/);
  assert.match(sends[1].payload.text, /TRADE PLAN BUY/);
  assert.match(sends[1].payload.text, /TP2: .*RR 1:\d+\.\d{2}/);
});

await test("callback tombol outlook + about", async () => {
  installMockFetch();
  _clearCache();
  const ctx = mockCtx();
  const update = {
    callback_query: {
      id: "cb1", data: "about",
      message: { chat: { id: 42 } },
    },
  };
  await handler.fetch(webhookRequest(update), ENV, ctx);
  await ctx.flush();
  assert.equal(telegramCalls[0].method, "answerCallbackQuery");
  assert.match(telegramCalls[1].payload.text, /Socialufo Bot/);
});

await test("GET /setup menampilkan form", async () => {
  const res = await handler.fetch(new Request("https://bot.example.workers.dev/setup"), ENV, mockCtx());
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Aktifkan Webhook/);
});

await test("POST /setup secret benar -> setWebhook ke /webhook", async () => {
  installMockFetch();
  const form = new FormData();
  form.set("secret", ENV.WEBHOOK_SECRET);
  const res = await handler.fetch(
    new Request("https://bot.example.workers.dev/setup", { method: "POST", body: form }),
    ENV,
    mockCtx(),
  );
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Webhook aktif!/);
  assert.equal(telegramCalls.length, 1);
  assert.equal(telegramCalls[0].method, "setWebhook");
  assert.equal(telegramCalls[0].payload.url, "https://bot.example.workers.dev/webhook");
  assert.equal(telegramCalls[0].payload.secret_token, ENV.WEBHOOK_SECRET);
  assert.deepEqual(telegramCalls[0].payload.allowed_updates, [
    "message", "edited_message", "callback_query",
  ]);
});

await test("POST /setup secret salah -> 403, tanpa setWebhook", async () => {
  installMockFetch();
  const form = new FormData();
  form.set("secret", "salah");
  const res = await handler.fetch(
    new Request("https://bot.example.workers.dev/setup", { method: "POST", body: form }),
    ENV,
    mockCtx(),
  );
  assert.equal(res.status, 403);
  assert.equal(telegramCalls.length, 0);
});

// --- Timing analisis (jumlah candle realistis) -------------------------------
{
  // Random walk ter-seed supaya realistis & reproduksibel.
  let seed = 42;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const walk = (stepMinutes, start, count) => {
    const out = [];
    let price = start;
    for (let i = 0; i < count; i++) {
      const o = price;
      const c = price + (rand() - 0.48) * 6;
      out.push({
        time: BASE + stepMinutes * 60_000 * i,
        open: o,
        high: Math.max(o, c) + rand() * 2,
        low: Math.min(o, c) - rand() * 2,
        close: c,
      });
      price = c;
    }
    return out;
  };
  const candles = {
    M15: walk(15, 3570, 192),
    H1: walk(60, 3560, 168),
    H4: walk(240, 3540, 180),
    D1: walk(1440, 3480, 120),
  };
  const now = candles.M15.at(-1).time + 10 * 60_000;
  const iterations = 300;
  // Pemanasan JIT.
  for (let i = 0; i < 20; i++) formatOutlook(analyze(candles, "timing", {}, now));
  const t0 = performance.now();
  let chars = 0;
  for (let i = 0; i < iterations; i++) {
    chars += formatOutlook(analyze(candles, "timing", {}, now)).length;
  }
  const avgMs = (performance.now() - t0) / iterations;
  console.log(
    `timing analyze+format (192/168/180/120 candle): rata-rata ${avgMs.toFixed(3)} ms ` +
      `dari ${iterations} iterasi (output ~${Math.round(chars / iterations)} karakter)`,
  );
  assert.ok(avgMs < 10, `analisis ${avgMs} ms melebihi budget CPU gratis 10 ms`);
}

console.log(`\n${passed} test lulus.`);
