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
  analyze, buildReply, buildTradePlan, findFvgs, formatOutlook, lotSize,
  isAllowedChat, parseBotCommand, _clearCache,
  evaluatePlan, formatAlert, trackablePlans, runAlertCheck, PlanTracker,
  journalRecord, summarizeJournal, formatJournal,
} = worker;
const handler = worker.default;

// Chat 42 diizinkan khusus untuk test lama; restriksi grup dites terpisah
// dengan env default (tanpa ALLOWED_CHAT_IDS).
const ENV = {
  TELEGRAM_BOT_TOKEN: "test-token",
  WEBHOOK_SECRET: "rahasia-tes",
  ALLOWED_CHAT_IDS: "42",
};
const ENV_DEFAULT_GROUP = { TELEGRAM_BOT_TOKEN: "test-token", WEBHOOK_SECRET: "rahasia-tes" };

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
    M5: waveSeries(5, 192, BASE, 0.3, 4),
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
  // Perintah untuk bot ini (polos atau @username sendiri) diterima.
  assert.match(
    buildReply("/start@outlook_bysocialufo_bot", "Social")[0], /Selamat datang/);
  assert.match(
    buildReply("/start@OUTLOOK_BYSOCIALUFO_BOT", "Social")[0], /Selamat datang/);
  // Selain itu diam total: perintah bot lain, perintah tak dikenal, teks biasa.
  assert.equal(buildReply("/start@SocialufoBot", "Social"), null);
  assert.equal(buildReply("/ngawur"), null);
  assert.equal(buildReply("halo bot"), null);
  assert.equal(buildReply(""), null);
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
  assert.ok(["VALID", "TUNGGU RETEST"].includes(result.plan.status));
  assert.ok(result.plan.rrTp2 >= 2.0, "TP2 wajib RR >= 1:2");
  assert.ok(result.plan.tp3 > result.plan.tp2, "TP3 di atas TP2");
  assert.match(text, /TRADE PLAN BUY — (VALID|TUNGGU RETEST)/);
  assert.match(text, /Zona entry: .*FVG|Zona entry: .*OB/);
  assert.match(text, /Opsi 1 — Entry limit ideal/);
  assert.match(text, /Buy limit: [\d,]+\.\d{2}.*25% zona/);
  assert.match(text, /Opsi 2 — Entry sekarang \/ market \(kondisional\)/);
  assert.match(text, /Jangan market entry tanpa konfirmasi/);
  assert.match(text, /Rekomendasi:/);
  assert.match(text, /SL bersama: [\d,]+\.\d{2}/);
  assert.match(text, /Risk: [\d,]+\.\d{2} poin \(\d+ pips/);
  assert.match(text, /TP1: .*RR 1:\d+\.\d{2}/);
  assert.match(text, /TP2: .*RR 1:\d+\.\d{2}.*min 1:2/);
  assert.match(text, /TP3: .*RR 1:\d+\.\d{2}/);
  assert.match(text, /Invalidasi: close H1/);
  assert.match(text, /Grade [ABC]/);
  assert.match(text, /Konfluensi:/);
  assert.match(text, /Peta gaya trading \(1 poin = 10 pips\)/);
  assert.match(text, /SCALPING \(M5\/M15, SL maks 30 pips\)/);
  assert.match(text, /INTRADAY \(M15\/H1, SL maks 40 pips\)/);
  assert.match(text, /SWING \(H4\/D1, SL maks 50 pips\)/);
  assert.match(text, /Catatan ahli:/);
  assert.ok(result.stylePlans, "stylePlans harus ada");
  for (const key of ["scalping", "intraday", "swing"]) {
    const sp = result.stylePlans[key];
    if (sp && sp.status !== "NO TRADE") {
      const cap = { scalping: 3, intraday: 4, swing: 5 }[key];
      assert.ok(sp.limitOption.risk <= cap + 1e-9,
        `${key} risk ${sp.limitOption.risk} melebihi cap ${cap}`);
      assert.ok(sp.rrTp2 >= 2.0, `${key} RR TP2 < 1:2`);
    }
  }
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
  const stepMs = { "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
  const shapes = { "5m": [0.3, 4], "15m": [0.55, 6], "1h": [1.1, 9], "4h": [1.6, 14], "1d": [2.2, 20] };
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
  assert.ok(sends.length >= 2, "pesan tunggu + outlook (boleh terpecah chunk)");
  assert.match(sends[0].payload.text, /Sebentar, aku ambil data XAUUSD/);
  const outlookText = sends.slice(1).map((c) => c.payload.text).join("\n");
  assert.match(outlookText, /OUTLOOK XAUUSD/);
  assert.match(outlookText, /Sumber: biquote XAUUSD/);
  assert.match(outlookText, /TRADE PLAN BUY/);
  assert.match(outlookText, /TP2: .*RR 1:\d+\.\d{2}/);
  assert.match(outlookText, /Peta gaya trading/);
  for (const c of sends) assert.ok(c.payload.text.length <= 4096);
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
    "message", "callback_query",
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

await test("SL cap gaya: limit digeser lebih dalam, SL tetap di luar zona", async () => {
  // Zona supply lebar 100-110, buffer 1 -> SL 111. Limit ideal 107.5,
  // risk 3.5 > cap scalping 3.0 -> limit digeser ke 108 (lebih dalam).
  const zone = { kind: "supply", low: 100, high: 110, timeframe: "M15", fresh: true };
  const plan = buildTradePlan("SELL", 105, zone, [100, 95, 90], 1, [],
    { slCap: 3.0, style: "scalping" });
  assert.equal(plan.limitAdjusted, true);
  assert.equal(plan.limitOption.entry, 108);
  assert.equal(plan.stopLoss, 111);
  assert.ok(plan.stopLoss > zone.high, "SL tidak boleh masuk zona");
  assert.ok(plan.limitOption.risk <= 3.0);
  assert.notEqual(plan.status, "NO TRADE");
});

await test("SL cap gaya: struktur terlalu jauh = NO TRADE, SL tidak dipersempit", async () => {
  // Buffer besar (struktur jauh): SL 115, limit terdalam di zona 110 pun
  // risk 5 > cap 3 -> NO TRADE eksplisit.
  const zone = { kind: "supply", low: 100, high: 110, timeframe: "M5", fresh: true };
  const plan = buildTradePlan("SELL", 105, zone, [95, 90], 5, [],
    { slCap: 3.0, style: "scalping" });
  assert.equal(plan.status, "NO TRADE");
  assert.equal(plan.slCapExceeded, true);
  assert.equal(plan.stopLoss, 115, "SL tetap di luar struktur, tidak dipersempit");
  assert.match(plan.reason, /melebihi batas SL/);
  assert.match(plan.reason, /tidak dipersempit/);
});

await test("RR struktur bisa 1:4+ dan runner ditampilkan", async () => {
  const zone = { kind: "demand", low: 100, high: 104, timeframe: "H4", fresh: true };
  // Buy limit 101, SL 99, risk 2. Target struktur: 105 (1:2), 109 (1:4),
  // 117 (1:8, PDL/range low).
  const plan = buildTradePlan("BUY", 106, zone, [
    { price: 105, label: "swing high H1" },
    { price: 109, label: "EQH H4" },
    { price: 117, label: "range high H4" },
  ], 1, [], { slCap: 5.0, style: "swing" });
  assert.equal(plan.tp2, 105);
  assert.equal(plan.tp2Label, "swing high H1");
  assert.ok(plan.limitOption.rrRunner >= 8 - 1e-9, "runner RR 1:8");
  assert.equal(plan.limitOption.tpRunner, 117);
  assert.equal(plan.limitOption.tpRunnerLabel, "range high H4");
});

await test("restriksi grup: hanya grup Social UFO, /id tetap jalan", async () => {
  // Bentuk ID Telegram supergroup dan bentuk mentah sama-sama diterima.
  assert.equal(isAllowedChat(-1004472412247, ENV_DEFAULT_GROUP), true);
  assert.equal(isAllowedChat(1004472412247, ENV_DEFAULT_GROUP), true);
  assert.equal(isAllowedChat("-1004472412247", ENV_DEFAULT_GROUP), true);
  assert.equal(isAllowedChat(42, ENV_DEFAULT_GROUP), false);
  assert.equal(isAllowedChat(-100999999999, ENV_DEFAULT_GROUP), false);
  // Env override menimpa default.
  assert.equal(isAllowedChat(42, ENV), true);
  assert.equal(isAllowedChat(-1004472412247, ENV), false);

  installMockFetch();
  const ctx = mockCtx();
  // Private chat /start -> penolakan + link grup, tanpa menu.
  await handler.fetch(webhookRequest(
    { message: { chat: { id: 555 }, from: { id: 7, first_name: "Social" }, text: "/start" } },
  ), ENV_DEFAULT_GROUP, ctx);
  await ctx.flush();
  assert.equal(telegramCalls.length, 1);
  assert.match(telegramCalls[0].payload.text, /khusus untuk grup Social UFO/);
  assert.match(telegramCalls[0].payload.text, /t\.me\/soocialufodisc/);
  assert.equal(telegramCalls[0].payload.reply_markup, undefined);

  // /outlook di grup lain -> penolakan, tidak ada analisis.
  installMockFetch();
  const ctx2 = mockCtx();
  await handler.fetch(webhookRequest(
    { message: { chat: { id: -100999999999 }, from: { id: 7 }, text: "/outlook" } },
  ), ENV_DEFAULT_GROUP, ctx2);
  await ctx2.flush();
  assert.equal(telegramCalls.length, 1);
  assert.match(telegramCalls[0].payload.text, /khusus untuk grup Social UFO/);

  // /id di private tetap jalan.
  installMockFetch();
  const ctx3 = mockCtx();
  await handler.fetch(webhookRequest(
    { message: { chat: { id: 555 }, from: { id: 7 }, text: "/id" } },
  ), ENV_DEFAULT_GROUP, ctx3);
  await ctx3.flush();
  assert.match(telegramCalls[0].payload.text, /Chat ID: 555/);

  // Callback di luar grup -> penolakan.
  installMockFetch();
  const ctx4 = mockCtx();
  await handler.fetch(webhookRequest({
    callback_query: { id: "cb9", data: "outlook", message: { chat: { id: 555 } } },
  }), ENV_DEFAULT_GROUP, ctx4);
  await ctx4.flush();
  const sends = telegramCalls.filter((c) => c.method === "sendMessage");
  assert.equal(sends.length, 1);
  assert.match(sends[0].payload.text, /khusus untuk grup Social UFO/);
});

await test("perintah filter /scalping /intraday /swing + help", async () => {
  assert.match(buildReply("/help")[0], /\/scalping/);
  assert.match(buildReply("/help")[0], /\/swing/);
  const candles = syntheticCandles();
  const now = candles.M15.at(-1).time + 10 * 60_000;
  const result = analyze(candles, "data tes", {}, now);
  const scalpText = formatOutlook(result, "scalping");
  assert.match(scalpText, /OUTLOOK XAUUSD — SMC \+ SnD \+ ICT • SCALPING/);
  assert.match(scalpText, /SCALPING \(M5\/M15, SL maks 30 pips\)/);
  assert.doesNotMatch(scalpText, /SWING \(H4\/D1/);
  const swingText = formatOutlook(result, "swing");
  assert.match(swingText, /SWING \(H4\/D1, SL maks 50 pips\)/);
});

await test("anti-spam: bot hanya jalan untuk perintahnya sendiri", async () => {
  // parseBotCommand: hanya perintah dikenal milik bot ini.
  assert.equal(parseBotCommand("halo semua"), null);
  assert.equal(parseBotCommand("/foo"), null);
  assert.equal(parseBotCommand("/outlook@OtherBot"), null);
  assert.equal(parseBotCommand("cek /outlook dong"), null);
  assert.deepEqual(parseBotCommand("/outlook"),
    { command: "/outlook", argument: "" });
  assert.deepEqual(parseBotCommand("/outlook@outlook_bysocialufo_bot"),
    { command: "/outlook", argument: "" });
  assert.deepEqual(parseBotCommand("/ECHO@Outlook_BySocialUfo_Bot halo"),
    { command: "/echo", argument: "halo" });
  // BOT_USERNAME dari env menimpa default.
  assert.ok(parseBotCommand("/ping@BotBaru", { BOT_USERNAME: "@BotBaru" }));
  assert.equal(
    parseBotCommand("/ping@outlook_bysocialufo_bot", { BOT_USERNAME: "BotBaru" }),
    null);

  const sendUpdate = async (update, env = ENV) => {
    installMockFetch();
    const ctx = mockCtx();
    const res = await handler.fetch(webhookRequest(update), env, ctx);
    assert.equal(res.status, 200);
    await ctx.flush();
    return telegramCalls;
  };
  const msg = (chatId, extra) => ({
    message: { chat: { id: chatId }, from: { id: 7, first_name: "Social" }, ...extra },
  });

  // Teks biasa: diam di grup yang diizinkan maupun di luar grup/private.
  assert.equal((await sendUpdate(msg(42, { text: "gas sell gold" }))).length, 0);
  assert.equal(
    (await sendUpdate(msg(555, { text: "halo" }), ENV_DEFAULT_GROUP)).length, 0);
  // Perintah tak dikenal: diam (tidak bentrok dengan bot lain di grup).
  assert.equal((await sendUpdate(msg(42, { text: "/foo bar" }))).length, 0);
  assert.equal(
    (await sendUpdate(msg(555, { text: "/foo" }), ENV_DEFAULT_GROUP)).length, 0);
  // Perintah untuk bot lain: diam, termasuk tanpa pesan penolakan grup.
  assert.equal(
    (await sendUpdate(msg(42, { text: "/outlook@OtherBot" }))).length, 0);
  assert.equal(
    (await sendUpdate(msg(555, { text: "/outlook@OtherBot" }),
      ENV_DEFAULT_GROUP)).length, 0);
  assert.equal(
    (await sendUpdate(msg(555, { text: "/id@OtherBot" }),
      ENV_DEFAULT_GROUP)).length, 0);
  // Stiker, foto (caption perintah pun), pesan layanan, edit pesan: diam.
  assert.equal((await sendUpdate(msg(42, { sticker: { file_id: "s1" } }))).length, 0);
  assert.equal((await sendUpdate(msg(42, {
    photo: [{ file_id: "p1" }], caption: "/outlook",
  }))).length, 0);
  assert.equal((await sendUpdate(msg(42, {
    new_chat_members: [{ id: 9, first_name: "Baru" }],
  }))).length, 0);
  assert.equal((await sendUpdate(msg(42, {
    pinned_message: { message_id: 3 },
  }))).length, 0);
  assert.equal((await sendUpdate({
    edited_message: { chat: { id: 42 }, from: { id: 7 }, text: "/ping" },
  })).length, 0);

  // Perintah polos dan @username bot ini tetap jalan.
  let calls = await sendUpdate(msg(42, { text: "/ping" }));
  assert.equal(calls.length, 1);
  assert.match(calls[0].payload.text, /Pong/);
  calls = await sendUpdate(msg(42, { text: "/ping@outlook_bysocialufo_bot" }));
  assert.equal(calls.length, 1);
  assert.match(calls[0].payload.text, /Pong/);
  // Perintah bot ini di luar grup: tetap penolakan grup (bukan diam).
  calls = await sendUpdate(
    msg(555, { text: "/ping@outlook_bysocialufo_bot" }), ENV_DEFAULT_GROUP);
  assert.equal(calls.length, 1);
  assert.match(calls[0].payload.text, /khusus untuk grup Social UFO/);
  // /id polos di luar grup tetap jalan.
  calls = await sendUpdate(msg(555, { text: "/id" }), ENV_DEFAULT_GROUP);
  assert.match(calls[0].payload.text, /Chat ID: 555/);

  // Callback tak dikenal / gaya tak valid: hanya answerCallbackQuery,
  // tanpa sendMessage.
  calls = await sendUpdate({
    callback_query: { id: "cbX", data: "menu-bot-lain", message: { chat: { id: 42 } } },
  });
  assert.deepEqual(calls.map((c) => c.method), ["answerCallbackQuery"]);
  calls = await sendUpdate({
    callback_query: { id: "cbY", data: "style:ngawur", message: { chat: { id: 42 } } },
  });
  assert.deepEqual(calls.map((c) => c.method), ["answerCallbackQuery"]);
});

// --- Alert otomatis entry/TP/SL ----------------------------------------------
// Mock Durable Object PLAN_TRACKER: storage Map dengan structuredClone
// supaya mutasi referensi tidak menyembunyikan bug persistensi.
function mockTrackerEnv(baseEnv = ENV) {
  const store = new Map();
  const storage = {
    async get(key) {
      const v = store.get(key);
      return v === undefined ? undefined : structuredClone(v);
    },
    async put(key, value) {
      // Dukung put(key, value) dan put({ key: value, ... }) seperti DO asli.
      if (key && typeof key === "object") {
        for (const [k, v] of Object.entries(key)) {
          store.set(k, structuredClone(v));
        }
      } else {
        store.set(key, structuredClone(value));
      }
    },
    async delete(key) { store.delete(key); },
  };
  const tracker = new PlanTracker({ storage }, baseEnv);
  const stub = { fetch: (url, init) => tracker.fetch(new Request(url, init)) };
  const env = {
    ...baseEnv,
    PLAN_TRACKER: { idFromName: () => "tracker-id", get: () => stub },
  };
  return { env, tracker, store, stub };
}

function samplePlan(overrides = {}) {
  const now = Date.now();
  return {
    id: "42:intraday",
    chatId: "42",
    style: "intraday",
    direction: "BUY",
    entry: 100,
    stopLoss: 99,
    tp1: 102,
    tp2: 104,
    tp3: 106,
    runner: 108,
    tp1Label: "swing high H1",
    tp2Label: "EQH H4",
    tp3Label: "range high H4",
    runnerLabel: "PDH",
    zone: "Demand / Bullish OB H1: 99.50 – 101.50",
    grade: "B",
    counterTrend: false,
    issuedAt: now,
    expiresAt: now + 24 * 3_600_000,
    state: "pending",
    flags: { entry: false, tp1: false, tp2: false, tp3: false, runner: false },
    lastPrice: 101,
    lastCheckAt: now,
    ...overrides,
  };
}
const snap = (price, high = price, low = price, stale = false) =>
  ({ price, high, low, time: Date.now(), stale, source: "tes" });

await test("alert: entry terisi sekali, lalu TP1 -> TP2 berurutan", async () => {
  let plan = samplePlan();
  // Harga belum menyentuh limit: tidak ada kejadian.
  let r = evaluatePlan(plan, snap(100.8, 101.2, 100.5));
  assert.equal(r.events.length, 0);
  plan = r.plan;
  // Limit tersentuh: entry terisi.
  r = evaluatePlan(plan, snap(100.2, 100.6, 99.9));
  assert.deepEqual(r.events.map((e) => e.type), ["entry"]);
  assert.match(formatAlert(r.events[0]), /ENTRY TERISI/);
  assert.match(formatAlert(r.events[0]), /TP2 104\.00 \(RR 1:4\.00\)/);
  plan = r.plan;
  assert.equal(plan.state, "filled");
  // Cek berulang snapshot sama: tidak ada alert duplikat.
  r = evaluatePlan(plan, snap(100.2, 100.6, 99.9));
  assert.equal(r.events.length, 0);
  plan = r.plan;
  // TP1 kena.
  r = evaluatePlan(plan, snap(102.3, 102.4, 101.5));
  assert.deepEqual(r.events.map((e) => e.type), ["tp"]);
  assert.equal(r.events[0].hit[0].label, "TP1");
  assert.match(formatAlert(r.events[0]), /TP1 KENA/);
  assert.match(formatAlert(r.events[0]), /parsial dan geser SL ke BE/);
  assert.match(formatAlert(r.events[0]), /Target tersisa: TP2/);
  plan = r.plan;
  assert.equal(plan.state, "tp1");
  // TP2 kena, TP1 tidak diulang.
  r = evaluatePlan(plan, snap(104.2, 104.3, 103.5));
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].hit[0].label, "TP2");
  assert.equal(r.plan.state, "tp2");
});

await test("alert: SL sebelum entry = plan batal, SL sesudah entry = SL kena", async () => {
  // SELL pending, harga turun menyentuh SL/invalidasi sebelum limit terisi.
  const sellPlan = samplePlan({
    direction: "SELL", entry: 110, stopLoss: 111,
    tp1: 108, tp2: 106, tp3: 104, runner: null, lastPrice: 109,
  });
  let r = evaluatePlan(sellPlan, snap(110.8, 111.2, 109.9));
  // Candle menyentuh entry 110 dan SL 111 -> terisi lalu SL (konservatif).
  assert.deepEqual(r.events.map((e) => e.type), ["entry", "sl"]);
  assert.equal(r.done, true);
  // Batal murni: harga gap melewati entry + SL sekaligus, candle tidak
  // menyentuh level entry sama sekali -> plan batal sebelum entry.
  const buyPlan = samplePlan({ lastPrice: 102 });
  r = evaluatePlan(buyPlan, snap(98.8, 98.9, 98.7));
  assert.deepEqual(r.events.map((e) => e.type), ["invalidated"]);
  assert.match(formatAlert(r.events[0]), /PLAN BATAL SEBELUM ENTRY/);
  assert.equal(r.done, true);

  // SL sesudah entry terisi.
  let plan = samplePlan();
  plan = evaluatePlan(plan, snap(100.1, 100.4, 99.9)).plan;
  r = evaluatePlan(plan, snap(98.9, 99.4, 98.8));
  assert.deepEqual(r.events.map((e) => e.type), ["sl"]);
  assert.match(formatAlert(r.events[0]), /SL KENA/);
  assert.match(formatAlert(r.events[0]), /Jangan revenge/);
  assert.equal(r.done, true);

  // SL sesudah TP1: label SL/BE.
  plan = samplePlan();
  plan = evaluatePlan(plan, snap(100.1, 100.4, 99.9)).plan;
  plan = evaluatePlan(plan, snap(102.2, 102.3, 101.4)).plan;
  r = evaluatePlan(plan, snap(98.9, 99.4, 98.8));
  assert.deepEqual(r.events.map((e) => e.type), ["sl-after-tp1"]);
  assert.match(formatAlert(r.events[0]), /SL\/BE KENA/);
});

await test("alert: kedaluwarsa, data basi, dan gap menembus TP", async () => {
  const now = Date.now();
  // Pending lewat expiry -> expired, sekali saja (plan selesai).
  let r = evaluatePlan(
    samplePlan({ expiresAt: now - 1000 }), snap(100.8, 101, 100.6), now,
  );
  assert.deepEqual(r.events.map((e) => e.type), ["expired"]);
  assert.match(formatAlert(r.events[0]), /PLAN KEDALUWARSA/);
  assert.equal(r.done, true);
  // Posisi terbuka lewat expiry -> expired-open.
  let plan = evaluatePlan(samplePlan(), snap(100.1, 100.4, 99.9), now).plan;
  r = evaluatePlan({ ...plan, expiresAt: now - 1000 }, snap(101, 101.2, 100.8), now);
  assert.deepEqual(r.events.map((e) => e.type), ["expired-open"]);
  // Data basi (weekend): harga menembus TP pun tidak memicu alert.
  r = evaluatePlan(samplePlan(), snap(120, 121, 119, true), now);
  assert.equal(r.events.length, 0);
  assert.equal(r.plan.state, "pending");
  // Gap menembus TP1+TP2 sekaligus sesudah entry: satu alert gabungan.
  plan = evaluatePlan(samplePlan(), snap(100.1, 100.4, 99.9), now).plan;
  r = evaluatePlan(plan, snap(105, 105.2, 104.8), now);
  assert.equal(r.events.length, 1);
  assert.deepEqual(r.events[0].hit.map((t) => t.label), ["TP1", "TP2"]);
  assert.equal(r.events[0].gap, true);
  assert.match(formatAlert(r.events[0]), /TP1 \+ TP2 KENA/);
  assert.match(formatAlert(r.events[0]), /gap/);
  // TP3 + runner berurutan sampai selesai.
  plan = r.plan;
  r = evaluatePlan(plan, snap(106.2, 106.3, 105.5), now);
  assert.equal(r.events[0].hit[0].label, "TP3");
  assert.equal(r.done, false);
  r = evaluatePlan(r.plan, snap(108.2, 108.3, 107.5), now);
  assert.equal(r.events[0].hit[0].label, "Runner");
  assert.equal(r.events[0].final, true);
  assert.equal(r.done, true);
  assert.match(formatAlert(r.events[0]), /🏆 Runner KENA/);
});

await test("alert: outlook menyimpan plan, outlook baru mengganti, /alerts + /stopalerts", async () => {
  installMockFetch();
  _clearCache();
  const { env, store } = mockTrackerEnv();
  const nowMs = Date.now();
  const stepMs = { "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
  const shapes = { "5m": [0.3, 4], "15m": [0.55, 6], "1h": [1.1, 9], "4h": [1.6, 14], "1d": [2.2, 20] };
  biquoteBars = (interval, limit) => {
    const step = stepMs[interval];
    const [slope, amp] = shapes[interval];
    return waveSeries(step / 60_000, limit, nowMs - step * limit, slope, amp)
      .map((c) => ({
        openTime: c.time, open: c.open, high: c.high, low: c.low, close: c.close, isOpen: false,
      }));
  };
  const sendCmd = async (text) => {
    installMockFetch();
    const ctx = mockCtx();
    const res = await handler.fetch(webhookRequest(
      { message: { chat: { id: 42 }, from: { id: 7, first_name: "Social" }, text } },
    ), env, ctx);
    assert.equal(res.status, 200);
    await ctx.flush();
    return telegramCalls.filter((c) => c.method === "sendMessage");
  };

  let sends = await sendCmd("/outlook");
  const outlookText = sends.slice(1).map((c) => c.payload.text).join("\n");
  assert.match(outlookText, /Alert otomatis aktif untuk plan ini/);
  const saved1 = store.get("plans");
  const ids1 = Object.keys(saved1);
  assert.ok(ids1.length >= 1, "plan valid harus tersimpan");
  for (const plan of Object.values(saved1)) {
    assert.equal(plan.chatId, "42");
    assert.equal(plan.state, "pending");
    assert.ok(plan.expiresAt > plan.issuedAt);
    const ttlH = (plan.expiresAt - plan.issuedAt) / 3_600_000;
    assert.equal(ttlH, { scalping: 4, intraday: 24, swing: 168 }[plan.style]);
  }

  // Outlook kedua mengganti plan gaya yang sama, bukan menumpuk.
  _clearCache();
  await sendCmd("/outlook");
  assert.deepEqual(Object.keys(store.get("plans")).sort(), ids1.sort());

  // /alerts menampilkan plan aktif.
  sends = await sendCmd("/alerts");
  assert.match(sends.at(-1).payload.text, /Plan yang sedang dipantau/);
  assert.match(sends.at(-1).payload.text, /menunggu entry terisi/);
  assert.match(sends.at(-1).payload.text, /Berlaku sampai/);

  // /stopalerts mengosongkan.
  sends = await sendCmd("/stopalerts");
  assert.match(sends.at(-1).payload.text, /Pemantauan dihentikan untuk \d+ plan/);
  assert.deepEqual(store.get("plans"), {});
  sends = await sendCmd("/alerts");
  assert.match(sends.at(-1).payload.text, /Tidak ada plan yang sedang dipantau/);

  // Help menyebut perintah alert.
  assert.match(buildReply("/help")[0], /\/alerts/);
  assert.match(buildReply("/help")[0], /\/stopalerts/);
});

await test("alert: cron cek harga, kirim sekali, data basi diam, tanpa plan cepat keluar", async () => {
  installMockFetch();
  const { env, stub } = mockTrackerEnv();
  // Tanpa plan: scheduled tidak fetch harga (biquoteBars melempar bila dipanggil).
  biquoteBars = () => { throw new Error("tidak boleh fetch harga"); };
  let ctx = mockCtx();
  await handler.scheduled({ scheduledTime: Date.now() }, env, ctx);
  await ctx.flush();
  assert.equal(telegramCalls.length, 0);

  // Simpan satu plan BUY intraday langsung ke tracker.
  const plan = samplePlan();
  await stub.fetch("https://plan-tracker/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chatId: "42", replaceStyles: ["intraday"], plans: [plan],
    }),
  });

  // Data basi: tidak ada alert walau harga menembus TP.
  installMockFetch();
  let result = await runAlertCheck(env, Date.now(), snap(120, 121, 119, true));
  assert.equal(result.stale, true);
  assert.equal(telegramCalls.length, 0);

  // Entry terisi: satu alert ke grup.
  installMockFetch();
  result = await runAlertCheck(env, Date.now(), snap(100.2, 100.6, 99.9));
  assert.equal(result.alerts, 1);
  assert.equal(telegramCalls.length, 1);
  assert.equal(telegramCalls[0].payload.chat_id, "42");
  assert.match(telegramCalls[0].payload.text, /ENTRY TERISI/);

  // Cron berikutnya snapshot sama: tidak duplikat.
  installMockFetch();
  result = await runAlertCheck(env, Date.now(), snap(100.2, 100.6, 99.9));
  assert.equal(result.alerts, 0);
  assert.equal(telegramCalls.length, 0);

  // TP1 kena lewat scheduled() dengan snapshot segar dari mock biquote:
  // quote mid 3577 tidak relevan untuk plan 100, jadi pakai runAlertCheck
  // injeksi snapshot untuk determinisme.
  installMockFetch();
  result = await runAlertCheck(env, Date.now(), snap(102.3, 102.4, 101.5));
  assert.equal(result.alerts, 1);
  assert.match(telegramCalls[0].payload.text, /TP1 KENA/);
  assert.equal(result.active, 1);

  // SL kena: plan selesai dan terhapus dari tracker.
  installMockFetch();
  result = await runAlertCheck(env, Date.now(), snap(98.9, 99.4, 98.8));
  assert.equal(result.alerts, 1);
  assert.match(telegramCalls[0].payload.text, /SL\/BE KENA/);
  assert.equal(result.active, 0);
});

await test("alert: trackablePlans market tutup tidak menyimpan plan", async () => {
  const candles = syntheticCandles();
  const now = candles.M15.at(-1).time + 10 * 60_000;
  const open = analyze(candles, "data tes", {}, now);
  const trackedOpen = trackablePlans(open, 42, null, now);
  assert.ok(trackedOpen.plans.length >= 1);
  assert.equal(trackedOpen.status, "active");
  assert.deepEqual(trackedOpen.replaceStyles, ["scalping", "intraday", "swing"]);
  const filtered = trackablePlans(open, 42, "scalping", now);
  assert.deepEqual(filtered.replaceStyles, ["scalping"]);
  assert.ok(filtered.plans.every((p) => p.style === "scalping"));

  const closed = analyze(candles, "data tes", { marketState: "closed" }, now);
  const trackedClosed = trackablePlans(closed, 42, null, now);
  assert.equal(trackedClosed.plans.length, 0);
  assert.equal(trackedClosed.status, "market-closed");
  assert.match(formatOutlook(closed), /Alert belum aktif karena market tutup/);
});

// --- Jurnal backtest otomatis -------------------------------------------------
await test("journal: plan selesai TP/SL/batal/kedaluwarsa/diganti tercatat tepat sekali", async () => {
  installMockFetch();
  const { env, store, stub } = mockTrackerEnv();
  const save = (plans, replaceStyles = ["intraday"], nowMs = Date.now()) =>
    stub.fetch("https://plan-tracker/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatId: "42", replaceStyles, plans, nowMs }),
    });
  const check = (snapshot, nowMs = Date.now()) =>
    runAlertCheck(env, nowMs, snapshot);
  const journal = () => store.get("journal") || [];

  // TP final (runner): entry -> gap ke runner, satu record RUNNER +8R.
  await save([samplePlan()]);
  installMockFetch();
  await check(snap(100.2, 100.6, 99.9));
  assert.equal(journal().length, 0, "belum selesai, belum dijurnal");
  installMockFetch();
  await check(snap(108.2, 108.3, 100.5));
  assert.equal(journal().length, 1);
  let rec = journal()[0];
  assert.equal(rec.outcome, "RUNNER");
  assert.equal(rec.highestTp, "RUNNER");
  assert.equal(rec.filled, true);
  assert.equal(rec.realizedRr, 8);
  assert.equal(rec.style, "intraday");
  assert.ok(rec.closedAt >= rec.issuedAt && rec.durationMs >= 0);
  // Cron terulang: tidak ada record dobel, plan sudah terhapus.
  installMockFetch();
  await check(snap(108.2, 108.3, 100.5));
  assert.equal(journal().length, 1);

  // SL sebelum TP1: -1R.
  await save([samplePlan({ issuedAt: Date.now() + 1 })]);
  installMockFetch();
  await check(snap(100.2, 100.6, 99.9));
  installMockFetch();
  await check(snap(98.9, 99.4, 98.8));
  rec = journal().at(-1);
  assert.equal(rec.outcome, "SL");
  assert.equal(rec.realizedRr, -1);
  assert.equal(rec.highestTp, null);

  // SL/BE sesudah TP1: 0R, highestTp TP1.
  await save([samplePlan({ issuedAt: Date.now() + 2 })]);
  installMockFetch();
  await check(snap(100.2, 100.6, 99.9));
  installMockFetch();
  await check(snap(102.3, 102.4, 101.5));
  installMockFetch();
  await check(snap(98.9, 99.4, 98.8));
  rec = journal().at(-1);
  assert.equal(rec.outcome, "SL_BE");
  assert.equal(rec.realizedRr, 0);
  assert.equal(rec.highestTp, "TP1");

  // Batal sebelum entry (gap melewati entry+SL): INVALIDATED, tidak terisi.
  await save([samplePlan({ issuedAt: Date.now() + 3, lastPrice: 102 })]);
  installMockFetch();
  await check(snap(98.8, 98.9, 98.7));
  rec = journal().at(-1);
  assert.equal(rec.outcome, "INVALIDATED");
  assert.equal(rec.filled, false);
  assert.equal(rec.realizedRr, 0);
  assert.equal(rec.gap, true);

  // Kedaluwarsa sebelum entry: EXPIRED, tidak terisi.
  const now = Date.now();
  await save([samplePlan({ issuedAt: now + 4, expiresAt: now + 5 })], ["intraday"], now);
  installMockFetch();
  await check(snap(100.8, 101, 100.6), now + 10_000);
  rec = journal().at(-1);
  assert.equal(rec.outcome, "EXPIRED");
  assert.equal(rec.filled, false);

  // Diganti outlook baru sebelum selesai: REPLACED, tepat sekali walau
  // save yang sama diulang (plan lama sudah tidak ada).
  await save([samplePlan({ issuedAt: now + 6 })], ["intraday"], now);
  const before = journal().length;
  await save([samplePlan({ issuedAt: now + 7, entry: 101, stopLoss: 100 })],
    ["intraday"], now + 60_000);
  assert.equal(journal().length, before + 1);
  rec = journal().at(-1);
  assert.equal(rec.outcome, "REPLACED");
  assert.equal(rec.entry, 100);
  await save([], ["swing"], now + 61_000); // gaya lain: tidak menyentuh intraday
  assert.equal(journal().length, before + 1);
  assert.equal(Object.keys(store.get("plans")).length, 1);
});

await test("journal: ringkasan /journal per gaya + kosong", async () => {
  // Kosong: pesan ramah masa uji coba.
  assert.match(formatJournal([]), /Jurnal backtest masih kosong/);
  assert.match(formatJournal([]), /belum ada plan yang selesai/);

  const mk = (over) => journalRecord(samplePlan({
    flags: { entry: true, tp1: false, tp2: false, tp3: false, runner: false },
    ...over.plan,
  }), over.outcome, Date.now());
  const records = [
    // intraday: runner +8R, SL -1R, SL/BE 0R (TP1), batal tidak terisi
    mk({ outcome: "RUNNER", plan: { flags: { entry: true, tp1: true, tp2: true, tp3: true, runner: true } } }),
    mk({ outcome: "SL", plan: { issuedAt: 2 } }),
    mk({ outcome: "SL_BE", plan: { issuedAt: 3, flags: { entry: true, tp1: true, tp2: false, tp3: false, runner: false } } }),
    mk({ outcome: "INVALIDATED", plan: { issuedAt: 4, flags: { entry: false, tp1: false, tp2: false, tp3: false, runner: false } } }),
    // scalping: TP2 selesai +4R (entry 100 SL 99 TP2 104)
    mk({ outcome: "TP2", plan: { issuedAt: 5, style: "scalping", id: "42:scalping", flags: { entry: true, tp1: true, tp2: true, tp3: false, runner: false } } }),
  ];
  const { overall, byStyle } = summarizeJournal(records);
  assert.equal(overall.total, 5);
  assert.equal(overall.filled, 4);
  assert.equal(overall.winrate, 0.75); // 3 dari 4 terisi capai TP1+
  assert.equal(overall.tp1, 3);
  assert.equal(overall.tp2, 2);
  assert.equal(overall.tp3, 1);
  assert.equal(overall.runner, 1);
  assert.equal(overall.sl, 1);
  assert.equal(overall.slBe, 1);
  assert.equal(overall.invalidated, 1);
  assert.equal(overall.totalR, 11); // 8 -1 +0 +4
  assert.equal(overall.avgRr, 2.75);
  assert.equal(overall.best, 8);
  assert.equal(overall.worst, -1);
  assert.equal(byStyle.intraday.total, 4);
  assert.equal(byStyle.intraday.winrate, 2 / 3);
  assert.equal(byStyle.scalping.avgRr, 4);
  assert.equal(byStyle.swing.total, 0);

  const text = formatJournal(records);
  assert.match(text, /Jurnal backtest Social UFO/);
  assert.match(text, /Semua gaya: 5 plan • terisi 4 • winrate 75%/);
  assert.match(text, /SCALPING: 1 plan/);
  assert.match(text, /SWING: belum ada plan selesai/);
  assert.match(text, /5 hasil terakhir/);
  assert.match(text, /SL\/BE sesudah TP1 = 0R/);

  // Command /journal end-to-end di grup yang diizinkan + help/menu.
  installMockFetch();
  const { env, store } = mockTrackerEnv();
  store.set("journal", records);
  const ctx = mockCtx();
  const res = await handler.fetch(webhookRequest(
    { message: { chat: { id: 42 }, from: { id: 7, first_name: "Social" }, text: "/journal" } },
  ), env, ctx);
  assert.equal(res.status, 200);
  await ctx.flush();
  const sends = telegramCalls.filter((c) => c.method === "sendMessage");
  assert.match(sends.at(-1).payload.text, /Jurnal backtest/);
  const buttons = sends.at(-1).payload.reply_markup.inline_keyboard.flat();
  assert.ok(buttons.some((b) => b.callback_data === "journal" && /Jurnal/.test(b.text)));
  assert.match(buildReply("/help")[0], /\/journal/);
  assert.equal(parseBotCommand("/journal@BotLain", ENV), null);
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
    M5: walk(5, 3572, 192),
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
    `timing analyze+format (M5/M15/H1/H4/D1 candle): rata-rata ${avgMs.toFixed(3)} ms ` +
      `dari ${iterations} iterasi (output ~${Math.round(chars / iterations)} karakter)`,
  );
  assert.ok(avgMs < 10, `analisis ${avgMs} ms melebihi budget CPU gratis 10 ms`);
}

console.log(`\n${passed} test lulus.`);
