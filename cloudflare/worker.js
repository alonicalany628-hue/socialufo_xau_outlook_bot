// Socialufo XAUUSD Outlook Bot — Cloudflare Worker (single file, no dependencies).
//
// Port dari versi Python (bot.py + xau_outlook.py + api/webhook.py + api/setup.py).
// Outlook XAUUSD SMC + Supply & Demand + ICT: struktur multi-timeframe
// D1/H4/H1/M15, likuiditas, FVG, order block, premium/discount, killzone,
// rencana entry/SL/TP dengan filter risk:reward minimal 1:2 (NO TRADE bila
// tidak ada target likuiditas yang mencapai RR 1:2).
//
// Secrets (Settings > Variables and Secrets di dashboard Cloudflare):
// - TELEGRAM_BOT_TOKEN : token dari @BotFather (wajib)
// - WEBHOOK_SECRET     : teks rahasia bebas (wajib, dipakai di /setup)
// - TWELVEDATA_API_KEY : opsional; bila diisi, data dari Twelve Data
// - XAU_PRICE_OFFSET   : opsional; geser semua level harga, mis. "1.50"
// - DATA_PROVIDER      : opsional; auto|biquote|twelvedata|binance
// - ALLOWED_CHAT_IDS   : opsional; daftar chat ID dipisah koma. Default hanya
//                        grup Social UFO (-1004472412247).
// - BOT_USERNAME       : opsional; username bot tanpa @. Default
//                        outlook_bysocialufo_bot. Perintah berbentuk
//                        /outlook@BotLain diabaikan supaya tidak spam /
//                        bentrok dengan bot lain di grup.
//
// Route: GET / (health), POST /webhook, GET+POST /setup.
// Alert otomatis entry/TP/SL: plan valid dari /outlook disimpan di Durable
// Object PLAN_TRACKER (SQLite, gratis) dan dicek Cron Trigger tiap menit
// lewat scheduled(). Binding + cron diatur di wrangler.toml, jadi deploy
// harus lewat Wrangler/Workers Builds (paste dashboard saja tidak cukup).
// Plan yang selesai (TP final/SL/batal/kedaluwarsa/diganti outlook baru)
// dicatat sekali ke jurnal backtest di Durable Object yang sama; ringkasan
// masa uji coba dilihat lewat /journal.
// Jangan tulis token/secret langsung di kode ini.

const MIN_RR = 2.0;
const TIMEFRAMES = {
  M5: ["5m", 192], M15: ["15m", 192], H1: ["1h", 168], H4: ["4h", 180], D1: ["1d", 120],
};

// Gaya trading: zona peruntukan area + batas SL (1 poin XAU = 10 pips).
const STYLES = {
  scalping: {
    label: "SCALPING", icon: "⚡", timeframes: ["M5", "M15"], slCap: 3.0,
    expiryMs: 4 * 3_600_000, // alert plan scalping berlaku 4 jam
  },
  intraday: {
    label: "INTRADAY", icon: "🎯", timeframes: ["M15", "H1"], slCap: 4.0,
    expiryMs: 24 * 3_600_000, // 24 jam
  },
  swing: {
    label: "SWING", icon: "🌊", timeframes: ["H4", "D1"], slCap: 5.0,
    expiryMs: 7 * 24 * 3_600_000, // 7 hari
  },
};
const GROUP_LINK = "https://t.me/soocialufodisc";
const DEFAULT_ALLOWED_CHAT_IDS = ["-1004472412247"];
const DEFAULT_BOT_USERNAME = "outlook_bysocialufo_bot";
// Satu-satunya perintah yang boleh memicu bot. Di luar daftar ini bot diam
// total (teks biasa, perintah tak dikenal, perintah untuk bot lain,
// stiker/foto/pesan layanan) supaya tidak spam di grup.
const BOT_COMMANDS = new Set([
  "/start", "/menu", "/help", "/ping", "/echo", "/id",
  "/outlook", "/xau", "/gold", "/scalping", "/intraday", "/swing", "/lot",
  "/alerts", "/stopalerts", "/journal",
]);

// ---------------------------------------------------------------------------
// Util format
// ---------------------------------------------------------------------------

const nf2 = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function fmt(value) {
  return value === null || value === undefined ? "-" : nf2.format(value);
}

// Mirip format Python f"{x:g}".
function fmtG(x) {
  return String(parseFloat(Number(x).toPrecision(6)));
}

const witaParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Makassar",
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function fmtWita(ms, withYear) {
  const p = {};
  for (const part of witaParts.formatToParts(new Date(ms))) p[part.type] = part.value;
  return withYear
    ? `${p.day} ${p.month} ${p.year} ${p.hour}:${p.minute}`
    : `${p.day} ${p.month} ${p.hour}:${p.minute}`;
}

const nyParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function killzone(nowMs) {
  const p = {};
  for (const part of nyParts.formatToParts(new Date(nowMs))) p[part.type] = part.value;
  const hour = Number(p.hour) + Number(p.minute) / 60;
  if (hour >= 20) return "Asia killzone";
  if (hour >= 2 && hour < 5) return "London killzone";
  if (hour >= 7 && hour < 10) return "New York killzone";
  if (hour >= 10 && hour < 12) return "London close";
  return "Di luar killzone utama";
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Perbandingan secret konstan-waktu (pengganti hmac.compare_digest).
function secretEquals(provided, expected) {
  if (!expected) return false;
  const a = new TextEncoder().encode(String(provided ?? ""));
  const b = new TextEncoder().encode(String(expected));
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Ambil data candle
// Candle: { time (epoch ms), open, high, low, close }
// ---------------------------------------------------------------------------

let cache = null; // { key, at, result } — cache 45 detik per isolate Worker.

export function _clearCache() {
  cache = null;
}

async function getJson(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": "SocialufoBot/1.0", Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} dari ${new URL(url).host}`);
  return res.json();
}

function parseTime(value) {
  if (typeof value === "number") {
    return value > 10_000_000_000 ? value : value * 1000;
  }
  let text = String(value).trim().replace(" ", "T");
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(text)) text += "Z";
  return Date.parse(text);
}

function toCandle(time, open, high, low, close) {
  return { time, open: Number(open), high: Number(high), low: Number(low), close: Number(close) };
}

async function fetchBiquote(interval, limit) {
  const url = `https://biquote.io/api/XAUUSD/ohlc?interval=${interval}&limit=${limit}`;
  const data = await getJson(url);
  const bars = data && Array.isArray(data.bars) ? data.bars : [];
  return bars
    .filter((b) => !b.isOpen)
    .map((b) => toCandle(parseTime(b.openTime), b.open, b.high, b.low, b.close))
    .sort((a, b) => a.time - b.time);
}

async function fetchBiquoteQuote() {
  const data = await getJson("https://biquote.io/api/XAUUSD");
  return data && typeof data === "object" ? data : {};
}

const TWELVE_INTERVAL = {
  "1m": "1min", "5m": "5min", "15m": "15min", "1h": "1h", "4h": "4h", "1d": "1day",
};

async function fetchTwelveData(interval, limit, apiKey) {
  const params = new URLSearchParams({
    symbol: "XAU/USD",
    interval: TWELVE_INTERVAL[interval],
    outputsize: String(limit),
    timezone: "UTC",
    order: "ASC",
    apikey: apiKey,
  });
  const data = await getJson(`https://api.twelvedata.com/time_series?${params}`);
  if (data && data.status === "error") {
    throw new Error(`Twelve Data: ${data.message || "error"}`);
  }
  const values = data && Array.isArray(data.values) ? data.values : [];
  return values
    .map((v) => toCandle(parseTime(v.datetime), v.open, v.high, v.low, v.close))
    .sort((a, b) => a.time - b.time);
}

async function fetchBinancePaxg(interval, limit) {
  const params = new URLSearchParams({
    symbol: "PAXGUSDT",
    interval,
    limit: String(Math.min(limit, 1000)),
  });
  const rows = await getJson(`https://api.binance.com/api/v3/klines?${params}`);
  // Buang candle terakhir yang masih berjalan.
  return rows
    .slice(0, -1)
    .map((r) => toCandle(parseTime(r[0]), r[1], r[2], r[3], r[4]))
    .sort((a, b) => a.time - b.time);
}

export async function fetchAll(env) {
  const provider = String(env.DATA_PROVIDER || "auto").trim().toLowerCase();
  const apiKey = String(env.TWELVEDATA_API_KEY || "").trim();
  const offset = Number(env.XAU_PRICE_OFFSET || 0) || 0;

  const cacheKey = `${provider}|${offset}|${apiKey ? "td" : ""}`;
  if (cache && cache.key === cacheKey && Date.now() - cache.at < 45_000) {
    return cache.result;
  }

  const attempts = [];
  if (provider === "twelvedata" || (provider === "auto" && apiKey)) {
    attempts.push(["Twelve Data XAU/USD", (iv, n) => fetchTwelveData(iv, n, apiKey)]);
  }
  if (provider === "auto" || provider === "biquote") {
    attempts.push(["biquote XAUUSD", fetchBiquote]);
  }
  if (provider === "auto" || provider === "binance") {
    attempts.push(["Binance PAXGUSDT (proxy emas)", fetchBinancePaxg]);
  }
  if (!attempts.length) throw new Error(`DATA_PROVIDER tidak dikenal: ${provider}`);

  const errors = [];
  for (const [sourceName, fetchFn] of attempts) {
    try {
      // Empat timeframe diambil paralel (versi Python berurutan).
      const entries = await Promise.all(
        Object.entries(TIMEFRAMES).map(async ([tf, [iv, n]]) => [tf, await fetchFn(iv, n)]),
      );
      const candles = Object.fromEntries(entries);
      if (Object.values(candles).some((v) => v.length < 40)) {
        throw new Error("data candle terlalu sedikit");
      }
      let quote = {};
      if (sourceName.startsWith("biquote")) {
        try {
          quote = await fetchBiquoteQuote();
        } catch {
          quote = {};
        }
      }
      let source = sourceName;
      if (offset) {
        for (const series of Object.values(candles)) {
          for (const c of series) {
            c.open += offset;
            c.high += offset;
            c.low += offset;
            c.close += offset;
          }
        }
        source += ` + offset ${offset >= 0 ? "+" : ""}${offset.toFixed(2)}`;
      }
      const result = { candles, source, quote };
      cache = { key: cacheKey, at: Date.now(), result };
      return result;
    } catch (err) {
      errors.push(`${sourceName}: ${err.message || err}`);
    }
  }
  throw new Error("Semua sumber data gagal. " + errors.join(" | "));
}

// Harga terakhir untuk cek alert: { price, high, low, time, stale, source }.
// high/low mencakup candle terakhir (termasuk yang masih berjalan) supaya
// level yang tersentuh di antara dua cek cron tetap terdeteksi. Data basi
// (market tutup/weekend) ditandai stale dan tidak dipakai memicu alert.
let latestPriceCache = null; // { key, at, result } — cache 20 detik.

export async function fetchLatestPrice(env, nowMs = Date.now()) {
  const provider = String(env.DATA_PROVIDER || "auto").trim().toLowerCase();
  const apiKey = String(env.TWELVEDATA_API_KEY || "").trim();
  const offset = Number(env.XAU_PRICE_OFFSET || 0) || 0;
  const cacheKey = `${provider}|${offset}|${apiKey ? "td" : ""}`;
  if (latestPriceCache && latestPriceCache.key === cacheKey &&
      nowMs - latestPriceCache.at < 20_000) {
    return latestPriceCache.result;
  }

  const finish = (snap) => {
    const result = {
      ...snap,
      price: snap.price + offset,
      high: snap.high + offset,
      low: snap.low + offset,
    };
    latestPriceCache = { key: cacheKey, at: nowMs, result };
    return result;
  };
  const fromCandles = (candles, source, staleAfterMs, marketClosed = false) => {
    if (!candles.length) throw new Error("candle kosong");
    const last = candles.at(-1);
    const recent = candles.filter((c) => c.time >= nowMs - 15 * 60_000);
    const pool = recent.length ? recent : [last];
    return finish({
      price: last.close,
      high: Math.max(...pool.map((c) => c.high)),
      low: Math.min(...pool.map((c) => c.low)),
      time: last.time,
      stale: marketClosed || nowMs - last.time > staleAfterMs,
      source,
    });
  };

  const errors = [];
  if (provider === "twelvedata" || (provider === "auto" && apiKey)) {
    try {
      const candles = await fetchTwelveData("1m", 3, apiKey);
      return fromCandles(candles, "Twelve Data XAU/USD", 10 * 60_000);
    } catch (err) {
      errors.push(`Twelve Data: ${err.message || err}`);
    }
  }
  if (provider === "auto" || provider === "biquote") {
    try {
      const data = await getJson("https://biquote.io/api/XAUUSD/ohlc?interval=5m&limit=3");
      const bars = data && Array.isArray(data.bars) ? data.bars : [];
      // Di sini candle yang masih berjalan (isOpen) justru dibutuhkan.
      const candles = bars
        .map((b) => toCandle(parseTime(b.openTime), b.open, b.high, b.low, b.close))
        .sort((a, b) => a.time - b.time);
      let quote = {};
      try {
        quote = await fetchBiquoteQuote();
      } catch {
        quote = {};
      }
      const snap = fromCandles(
        candles, "biquote XAUUSD", 20 * 60_000,
        String(quote.marketState || "").toLowerCase() === "closed",
      );
      if (Number(quote.mid)) {
        snap.price = Number(quote.mid) + offset;
        snap.high = Math.max(snap.high, snap.price);
        snap.low = Math.min(snap.low, snap.price);
      }
      return snap;
    } catch (err) {
      errors.push(`biquote: ${err.message || err}`);
    }
  }
  if (provider === "auto" || provider === "binance") {
    try {
      const params = new URLSearchParams({ symbol: "PAXGUSDT", interval: "1m", limit: "3" });
      const rows = await getJson(`https://api.binance.com/api/v3/klines?${params}`);
      // Candle terakhir masih berjalan; untuk alert itu yang dibutuhkan.
      const candles = rows
        .map((r) => toCandle(parseTime(r[0]), r[1], r[2], r[3], r[4]))
        .sort((a, b) => a.time - b.time);
      return fromCandles(candles, "Binance PAXGUSDT (proxy emas)", 10 * 60_000);
    } catch (err) {
      errors.push(`Binance: ${err.message || err}`);
    }
  }
  throw new Error("Harga terakhir gagal diambil. " + errors.join(" | "));
}

// ---------------------------------------------------------------------------
// Indikator struktur (SMC / ICT / SnD)
// ---------------------------------------------------------------------------

function atr(candles, period = 14) {
  if (candles.length < 2) return 0;
  const ranges = [];
  for (let i = 1; i < candles.length; i++) {
    const prev = candles[i - 1];
    const cur = candles[i];
    ranges.push(
      Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close)),
    );
  }
  const window = ranges.slice(-period);
  return window.length ? window.reduce((s, v) => s + v, 0) / window.length : 0;
}

// Swing: { index, price, kind: "high"|"low", time }
function findSwings(candles, left = 2, right = 2) {
  const swings = [];
  for (let i = left; i < candles.length - right; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (!(candles[i].high > candles[j].high)) isHigh = false;
      if (!(candles[i].low < candles[j].low)) isLow = false;
    }
    if (isHigh) swings.push({ index: i, price: candles[i].high, kind: "high", time: candles[i].time });
    if (isLow) swings.push({ index: i, price: candles[i].low, kind: "low", time: candles[i].time });
  }
  return swings;
}

function structure(candles) {
  const swings = findSwings(candles);
  const highs = swings.filter((s) => s.kind === "high");
  const lows = swings.filter((s) => s.kind === "low");
  let trend = "range";
  let label = "Range / belum jelas";
  if (highs.length >= 2 && lows.length >= 2) {
    const hh = highs.at(-1).price > highs.at(-2).price;
    const hl = lows.at(-1).price > lows.at(-2).price;
    const lh = highs.at(-1).price < highs.at(-2).price;
    const ll = lows.at(-1).price < lows.at(-2).price;
    if (hh && hl) {
      trend = "bullish";
      label = "Bullish (HH + HL)";
    } else if (lh && ll) {
      trend = "bearish";
      label = "Bearish (LH + LL)";
    } else if (hh && ll) {
      label = "Ekspansi (HH + LL)";
    } else if (lh && hl) {
      label = "Kontraksi / range menyempit (LH + HL)";
    }
  }

  // Event break terakhir: close menembus swing high/low sebelumnya.
  let event = null;
  let hiPtr = -1;
  let loPtr = -1;
  for (let i = Math.max(1, candles.length - 40); i < candles.length; i++) {
    while (hiPtr + 1 < highs.length && highs[hiPtr + 1].index < i - 2) hiPtr++;
    while (loPtr + 1 < lows.length && lows[loPtr + 1].index < i - 2) loPtr++;
    if (hiPtr >= 0) {
      const level = highs[hiPtr].price;
      if (candles[i - 1].close <= level && level < candles[i].close) {
        event = { direction: "bullish", level, index: i };
      }
    }
    if (loPtr >= 0) {
      const level = lows[loPtr].price;
      if (candles[i - 1].close >= level && level > candles[i].close) {
        event = { direction: "bearish", level, index: i };
      }
    }
  }
  let eventLabel = null;
  if (event) {
    const kind = trend === "range" || event.direction === trend ? "BOS" : "CHoCH/MSS";
    eventLabel = `${kind} ${event.direction} @ ${event.level.toFixed(2)}`;
  }

  return {
    trend,
    label,
    event: eventLabel,
    eventDirection: event ? event.direction : null,
    lastHigh: highs.length ? highs.at(-1).price : null,
    lastLow: lows.length ? lows.at(-1).price : null,
    swings,
  };
}

// Zone: { kind, low, high, timeframe, index, fresh } ; mid = (low+high)/2
function zoneMid(z) {
  return (z.low + z.high) / 2;
}

// Suffix min/max supaya cek "fresh" O(1) per zona (hemat CPU Worker).
function suffixMinMax(candles, pick) {
  const n = candles.length;
  const sufMin = new Array(n + 1).fill(Infinity);
  const sufMax = new Array(n + 1).fill(-Infinity);
  for (let i = n - 1; i >= 0; i--) {
    const v = pick(candles[i]);
    sufMin[i] = Math.min(v, sufMin[i + 1]);
    sufMax[i] = Math.max(v, sufMax[i + 1]);
  }
  return { sufMin, sufMax };
}

export function findFvgs(candles, timeframe) {
  const zones = [];
  const { sufMin: sufMinLow } = suffixMinMax(candles, (c) => c.low);
  const { sufMax: sufMaxHigh } = suffixMinMax(candles, (c) => c.high);
  for (let i = 2; i < candles.length; i++) {
    const a = candles[i - 2];
    const c = candles[i];
    if (c.low > a.high) {
      // Bullish FVG; fresh bila low sesudahnya tidak pernah masuk zona.
      zones.push({
        kind: "bullish_fvg", low: a.high, high: c.low, timeframe, index: i,
        fresh: sufMinLow[i + 1] > a.high,
      });
    } else if (c.high < a.low) {
      zones.push({
        kind: "bearish_fvg", low: c.high, high: a.low, timeframe, index: i,
        fresh: sufMaxHigh[i + 1] < a.low,
      });
    }
  }
  return zones;
}

function findOrderBlocks(candles, timeframe) {
  // Order Block / zona SnD: candle lawan terakhir sebelum displacement
  // yang menembus swing (BOS).
  const zones = [];
  const swings = findSwings(candles);
  const highs = swings.filter((s) => s.kind === "high");
  const lows = swings.filter((s) => s.kind === "low");
  const atrValue = atr(candles) || 1.0;
  const { sufMin: sufMinClose, sufMax: sufMaxClose } = suffixMinMax(candles, (c) => c.close);
  let hiPtr = -1;
  let loPtr = -1;
  for (let i = 5; i < candles.length; i++) {
    while (hiPtr + 1 < highs.length && highs[hiPtr + 1].index < i - 1) hiPtr++;
    while (loPtr + 1 < lows.length && lows[loPtr + 1].index < i - 1) loPtr++;
    const candle = candles[i];
    const body = Math.abs(candle.close - candle.open);
    if (body < 0.9 * atrValue) continue;
    const bullish = candle.close > candle.open;
    const bearish = candle.close < candle.open;
    if (bullish && hiPtr >= 0 && candle.close > highs[hiPtr].price) {
      for (let j = i - 1; j > Math.max(i - 6, -1); j--) {
        if (candles[j].close < candles[j].open) {
          zones.push({
            kind: "demand", low: candles[j].low, high: candles[j].high, timeframe, index: j,
            fresh: sufMinClose[j + 1] > candles[j].low,
          });
          break;
        }
      }
    } else if (bearish && loPtr >= 0 && candle.close < lows[loPtr].price) {
      for (let j = i - 1; j > Math.max(i - 6, -1); j--) {
        if (candles[j].close > candles[j].open) {
          zones.push({
            kind: "supply", low: candles[j].low, high: candles[j].high, timeframe, index: j,
            fresh: sufMaxClose[j + 1] < candles[j].high,
          });
          break;
        }
      }
    }
  }
  // Dedupe zona yang sama persis (yang terakhir menang, seperti versi Python).
  const unique = new Map();
  for (const z of zones) {
    unique.set(`${z.kind}|${z.low.toFixed(2)}|${z.high.toFixed(2)}`, z);
  }
  return [...unique.values()];
}

function equalLevels(swings, kind, tolerance) {
  const prices = swings.filter((s) => s.kind === kind).map((s) => s.price).sort((a, b) => a - b);
  const levels = [];
  // Hitung tetangga dalam toleransi via binary search.
  const lowerBound = (x) => {
    let lo = 0, hi = prices.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (prices[mid] < x) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  const upperBound = (x) => {
    let lo = 0, hi = prices.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (prices[mid] <= x) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  for (const price of prices) {
    if (levels.some((level) => Math.abs(price - level) <= tolerance)) continue;
    const count = upperBound(price + tolerance) - lowerBound(price - tolerance);
    if (count >= 2) levels.push(price);
  }
  return levels;
}

function liquiditySweep(candles, lookback = 16) {
  // Sweep: wick menembus swing/equal level lalu close kembali ke dalam.
  const swings = findSwings(candles);
  const tolerance = Math.max(0.1 * atr(candles), 0.5);
  const highs = [...new Set([
    ...equalLevels(swings, "high", tolerance),
    ...swings.filter((s) => s.kind === "high").map((s) => s.price),
  ])].sort((a, b) => b - a);
  const lows = [...new Set([
    ...equalLevels(swings, "low", tolerance),
    ...swings.filter((s) => s.kind === "low").map((s) => s.price),
  ])].sort((a, b) => a - b);
  for (let i = candles.length - 1; i > Math.max(candles.length - lookback - 1, 0); i--) {
    const candle = candles[i];
    for (const level of highs) {
      if (candle.high > level && candle.close < level) {
        return {
          direction: "bearish",
          label: `Sweep buy-side liquidity @ ${level.toFixed(2)} lalu reject`,
          level,
          index: i,
        };
      }
    }
    for (const level of lows) {
      if (candle.low < level && candle.close > level) {
        return {
          direction: "bullish",
          label: `Sweep sell-side liquidity @ ${level.toFixed(2)} lalu reclaim`,
          level,
          index: i,
        };
      }
    }
  }
  return null;
}

function dealingRange(candles, lookback = 60) {
  const window = candles.slice(-lookback);
  const high = Math.max(...window.map((c) => c.high));
  const low = Math.min(...window.map((c) => c.low));
  return { high, low, equilibrium: (high + low) / 2 };
}

// ---------------------------------------------------------------------------
// Trade plan dengan filter RR minimal 1:2
// ---------------------------------------------------------------------------

function buildEntryOption(direction, entry, stopLoss, targets) {
  // Satu opsi eksekusi: entry tertentu, SL yang sama, TP dari likuiditas.
  // TP2 wajib target likuiditas dengan RR >= 1:2.
  const buy = direction === "BUY";
  const risk = Math.abs(entry - stopLoss);
  const norm = targets.map((t) =>
    typeof t === "number" ? { price: t, label: null } : t,
  );
  const validLevels = norm
    .filter((t) => (buy ? t.price > entry : t.price < entry))
    .sort((a, b) => (buy ? a.price - b.price : b.price - a.price));
  const validTargets = validLevels.map((t) => t.price);
  const labelOf = (price) => {
    const hit = validLevels.find((t) => t.price === price);
    return hit ? hit.label : null;
  };
  const rr = (target) =>
    target === null || target === undefined ? null : Math.abs(target - entry) / risk;
  const tp2Candidates = validTargets.filter((t) => rr(t) >= MIN_RR);
  const tp1Candidates = validTargets.filter((t) => rr(t) >= 1.0);
  const oneR = buy ? entry + risk : entry - risk;
  // TP1 parsial: target struktur pertama >= 1R yang belum mencapai TP2.
  const tp2Price = tp2Candidates.length ? tp2Candidates[0] : null;
  const partial = tp1Candidates.find((t) =>
    tp2Price === null || (buy ? t < tp2Price : t > tp2Price));
  const tp1 = partial !== undefined ? partial
    : tp1Candidates.length ? tp1Candidates[0] : oneR;
  const neededTp2 = buy ? entry + MIN_RR * risk : entry - MIN_RR * risk;
  const tp2 = tp2Candidates.length ? tp2Candidates[0] : neededTp2;
  const tp3 = tp2Candidates.length > 1 ? tp2Candidates[1] : null;
  // Runner: target struktur terjauh yang RR-nya >= 1:4 (bisa 1:8+).
  const runnerCandidates = validTargets.filter((t) => rr(t) >= 4.0);
  const tpRunner = runnerCandidates.length ? runnerCandidates.at(-1) : null;
  return {
    entry,
    stopLoss,
    risk,
    tp1,
    tp2,
    tp3,
    rrTp1: rr(tp1),
    rrTp2: rr(tp2),
    rrTp3: rr(tp3),
    // rrOk hanya true bila tp2 adalah target likuiditas nyata (bukan level
    // minimal yang dibutuhkan).
    rrOk: tp2Candidates.length > 0,
    neededTp2,
    tp1Label: labelOf(tp1),
    tp2Label: labelOf(tp2),
    tp3Label: labelOf(tp3),
    tpRunner,
    rrRunner: rr(tpRunner),
    tpRunnerLabel: labelOf(tpRunner),
  };
}

export function buildTradePlan(
  direction,
  price,
  entryZone,
  targets,
  buffer,
  confluence = [],
  context = {},
) {
  // Dua opsi eksekusi dengan SL yang sama (di luar zona + buffer):
  // 1) Entry limit ideal (diutamakan): SELL di 75% zona supply, BUY di 25%
  //    zona demand. Filter RR minimal 1:2 dinilai dari opsi limit ini.
  // 2) Entry market di harga sekarang: hanya kondisional bila harga sudah
  //    di dalam zona DAN konfirmasi M5/M15 muncul.
  const buy = direction === "BUY";
  const zoneWidth = entryZone.high - entryZone.low;
  const midpoint = zoneMid(entryZone); // 50% zona (consequent encroachment)
  const stopLoss = buy ? entryZone.low - buffer : entryZone.high + buffer;
  let limitEntry = buy
    ? entryZone.low + 0.25 * zoneWidth
    : entryZone.low + 0.75 * zoneWidth;
  // Batas SL gaya trading: risk dari limit tidak boleh melebihi cap.
  // Bila SL struktur terlalu jauh, limit digeser lebih dalam ke zona
  // (harga lebih baik, peluang fill lebih kecil). SL TIDAK PERNAH
  // dipersempit masuk ke dalam zona/struktur hanya demi cap.
  const slCap = context.slCap || null;
  let limitAdjusted = false;
  let slCapExceeded = false;
  if (slCap && Math.abs(limitEntry - stopLoss) > slCap) {
    const deeper = buy ? stopLoss + slCap : stopLoss - slCap;
    if (deeper >= entryZone.low && deeper <= entryZone.high) {
      limitEntry = deeper;
      limitAdjusted = true;
    } else {
      slCapExceeded = true;
    }
  }
  if (Math.abs(limitEntry - stopLoss) <= 0) throw new Error("Risk tidak valid");

  const limitOption = { ...buildEntryOption(direction, limitEntry, stopLoss, targets), midpoint };
  let marketOption = buildEntryOption(direction, price, stopLoss, targets);
  if (limitOption.rrOk) {
    // Samakan target TP kedua opsi supaya RR bisa dibandingkan apple-to-apple:
    // target likuiditasnya sama, yang beda hanya harga entry-nya.
    const rrAtMarket = (target) =>
      target === null || target === undefined
        ? null
        : ((buy ? target - price : price - target) / marketOption.risk);
    marketOption = {
      ...marketOption,
      tp1: limitOption.tp1,
      tp2: limitOption.tp2,
      tp3: limitOption.tp3,
      rrTp1: rrAtMarket(limitOption.tp1),
      rrTp2: rrAtMarket(limitOption.tp2),
      rrTp3: rrAtMarket(limitOption.tp3),
      rrOk: rrAtMarket(limitOption.tp2) >= MIN_RR,
      tp1Label: limitOption.tp1Label,
      tp2Label: limitOption.tp2Label,
      tp3Label: limitOption.tp3Label,
      tpRunner: limitOption.tpRunner,
      rrRunner: rrAtMarket(limitOption.tpRunner),
      tpRunnerLabel: limitOption.tpRunnerLabel,
    };
  }

  const inZone = entryZone.low <= price && price <= entryZone.high;
  const zonePositionPct =
    zoneWidth > 0 ? ((price - entryZone.low) / zoneWidth) * 100 : 50;
  // Harga sudah melewati level limit ideal (SELL di atas 75% zona / BUY di
  // bawah 25% zona): limit di level itu akan langsung terisi seperti market.
  const pastLimit = buy ? price <= limitEntry : price >= limitEntry;
  const wrongArea =
    context.premium === undefined ? false : buy ? context.premium : !context.premium;
  const limitName = buy ? "buy limit" : "sell limit";
  const priceLabel = context.marketClosed ? "harga terakhir" : "harga sekarang";
  const rrText = (option) =>
    option.rrTp2 === null ? "-" : `1:${option.rrTp2.toFixed(2)}`;

  let recommendation;
  if (!limitOption.rrOk && !marketOption.rrOk) {
    recommendation =
      `Tidak ada opsi yang lolos RR 1:2 (limit ${rrText(limitOption)}, ` +
      `market ${rrText(marketOption)}). Jangan dipaksakan.`;
  } else if (limitOption.rrOk && !marketOption.rrOk) {
    recommendation =
      `Utamakan ${limitName} ${fmt(limitEntry)}: RR-nya ${rrText(limitOption)} ` +
      `dan lolos min 1:2, sedangkan entry di ${priceLabel} RR-nya hanya ` +
      `${rrText(marketOption)} (tidak lolos). Jangan kejar harga.`;
  } else if (!limitOption.rrOk && marketOption.rrOk) {
    recommendation =
      `Plan ini tetap NO TRADE karena dinilai dari entry limit ideal ` +
      `(RR ${rrText(limitOption)}, tidak lolos 1:2), walaupun entry di ` +
      `${priceLabel} secara hitungan RR-nya ${rrText(marketOption)}. Harga sudah ` +
      `melewati level limit ideal; jangan jadikan itu alasan market entry ` +
      `tanpa konfirmasi kuat.`;
  } else if (inZone && pastLimit) {
    recommendation =
      `Harga sudah di area limit ideal zona, jadi entry terkonfirmasi di ` +
      `sekitar ${priceLabel} masuk akal (RR ${rrText(marketOption)}) — ` +
      `tetap hanya setelah konfirmasi M5/M15. ${limitName} ${fmt(limitEntry)} ` +
      `sudah terlewati dan akan terisi seperti market, bukan lagi limit ` +
      `yang lebih baik.`;
  } else {
    const half = buy
      ? "paruh atas zona demand"
      : "paruh bawah zona supply";
    recommendation =
      `Utamakan ${limitName} ${fmt(limitEntry)} (RR ${rrText(limitOption)} ` +
      `vs market ${rrText(marketOption)}): harga masih di ${half}` +
      (wrongArea
        ? ` dan di area ${buy ? "Premium" : "Discount"}, jadi entry di ${priceLabel} ` +
          `kurang ideal secara lokasi`
        : "") +
      `. Entry market hanya bila konfirmasi M5/M15 muncul dan harga mulai ` +
      `displacement menjauh dari zona (risiko limit tidak terisi).`;
  }
  if (context.marketClosed) {
    recommendation =
      `Market tutup: ini rencana persiapan, bukan instruksi entry. ` +
      recommendation +
      ` Pending limit hanya dipasang setelah revalidasi saat market buka ` +
      `(waspada gap dan spread melebar di open).`;
  }

  const base = {
    direction,
    entryZone,
    // Field utama = opsi limit ideal (yang diutamakan).
    entry: limitOption.entry,
    stopLoss,
    tp1: limitOption.tp1,
    tp2: limitOption.tp2,
    tp3: limitOption.tp3,
    risk: limitOption.risk,
    rrTp2: limitOption.rrTp2,
    rrOk: limitOption.rrOk,
    tp1Label: limitOption.tp1Label,
    tp2Label: limitOption.tp2Label,
    tp3Label: limitOption.tp3Label,
    limitOption,
    marketOption,
    midpoint,
    slCap,
    limitAdjusted,
    slCapExceeded,
    style: context.style || null,
    counterTrend: Boolean(context.counterTrend),
    price,
    inZone,
    zonePositionPct,
    recommendation,
    confluence,
  };

  if (slCapExceeded) {
    return {
      ...base,
      status: "NO TRADE",
      reason:
        `SL struktur ${fmt(stopLoss)} berjarak ${fmt(limitOption.risk)} poin ` +
        `(${Math.round(limitOption.risk * 10)} pips) dari limit ideal, ` +
        `melebihi batas SL gaya ini ${fmt(slCap)} poin ` +
        `(${Math.round(slCap * 10)} pips), dan limit lebih dalam pun ` +
        `tidak cukup. SL tidak dipersempit masuk zona — setup ini dilewati.`,
    };
  }
  if (!limitOption.rrOk) {
    return {
      ...base,
      status: "NO TRADE",
      reason:
        `Tidak ada target likuiditas dengan RR 1:2 dari entry limit ideal ` +
        `${fmt(limitEntry)} (butuh TP minimal ${fmt(limitOption.neededTp2)}). ` +
        `Tunggu entry lebih dalam atau target baru terbentuk.`,
    };
  }

  return {
    ...base,
    status: inZone ? "VALID" : "TUNGGU RETEST",
    reason: inZone
      ? `Harga berada di zona entry, tapi itu bukan berarti eksekusi ` +
        `saat itu juga. Pasang ${limitName} di level ideal, atau tunggu ` +
        `konfirmasi M5/M15 (sweep + CHoCH/displacement) sebelum eksekusi.`
      : `Pasang ${limitName} di zona entry, jangan kejar harga (chasing).`,
  };
}

function planGrade(plan) {
  const n = plan.confluence.length;
  return n >= 5 ? "A" : n >= 3 ? "B" : "C";
}

export function lotSize(balance, riskPercent, entry, stopLoss) {
  // Lot XAUUSD: 1 lot = 100 oz, gerak $1 = $100 per lot.
  const riskUsd = (balance * riskPercent) / 100;
  const distance = Math.abs(entry - stopLoss);
  if (distance <= 0) throw new Error("Jarak entry ke SL harus > 0");
  const rawLot = riskUsd / (distance * 100);
  const lot = Math.floor(rawLot * 100) / 100; // bulatkan ke bawah per 0.01
  return { riskUsd, distance, rawLot, lot };
}

// ---------------------------------------------------------------------------
// Analisis gabungan + format outlook
// ---------------------------------------------------------------------------

function nearestZone(zones, kinds, price, buy, maxDistance) {
  let candidates = zones.filter((z) => kinds.includes(z.kind) && z.fresh);
  if (buy) {
    candidates = candidates.filter(
      (z) => z.high <= price + maxDistance && z.low < price + maxDistance,
    );
    candidates = candidates.filter((z) => zoneMid(z) <= price + maxDistance * 0.25);
  } else {
    candidates = candidates.filter((z) => zoneMid(z) >= price - maxDistance * 0.25);
  }
  candidates.sort((a, b) => Math.abs(price - zoneMid(a)) - Math.abs(price - zoneMid(b)));
  for (const zone of candidates) {
    if (Math.abs(price - zoneMid(zone)) <= maxDistance) return zone;
  }
  return candidates.length ? candidates[0] : null;
}

export function analyze(candlesByTf, source, quote = {}, nowMs = Date.now()) {
  const m15 = candlesByTf.M15;
  const h1 = candlesByTf.H1;
  const h4 = candlesByTf.H4;
  const d1 = candlesByTf.D1;
  const price = Number(quote.mid) || m15.at(-1).close;
  const lastCandleTime = m15.at(-1).time;
  const staleMinutes = (nowMs - lastCandleTime) / 60_000;
  const marketClosed =
    String(quote.marketState || "").toLowerCase() === "closed" || staleMinutes > 90;

  const structures = {};
  for (const tf of ["M5", "M15", "H1", "H4", "D1"]) {
    if (candlesByTf[tf] && candlesByTf[tf].length >= 10) {
      structures[tf] = structure(candlesByTf[tf]);
    }
  }
  const atrH1 = atr(h1);
  const atrM15 = atr(m15);

  const zones = [];
  for (const tf of ["D1", "H4", "H1", "M15", "M5"]) {
    if (!candlesByTf[tf]) continue;
    zones.push(...findOrderBlocks(candlesByTf[tf], tf));
    zones.push(...findFvgs(candlesByTf[tf], tf));
  }

  const sweep = liquiditySweep(h1) || liquiditySweep(m15);
  // Displacement terakhir di LTF: body candle >= 0.9x ATR timeframe-nya.
  let displacement = null;
  for (const [tf, series, atrTf] of [["H1", h1, atrH1], ["M15", m15, atrM15]]) {
    for (let i = series.length - 1; i > Math.max(series.length - 17, 0); i--) {
      const c = series[i];
      if (Math.abs(c.close - c.open) >= 0.9 * atrTf && atrTf > 0) {
        displacement = {
          timeframe: tf,
          direction: c.close > c.open ? "bullish" : "bearish",
          label:
            `Displacement ${c.close > c.open ? "bullish" : "bearish"} ${tf} ` +
            `(${fmt(Math.min(c.open, c.close))} – ${fmt(Math.max(c.open, c.close))})`,
        };
        break;
      }
    }
    if (displacement) break;
  }
  const range = dealingRange(h4);
  const premium = price > range.equilibrium;
  const positionPct =
    range.high > range.low ? ((price - range.low) / (range.high - range.low)) * 100 : 50;

  // Skor bias: HTF lebih berat.
  let score = 0;
  const weights = { D1: 1.5, H4: 2.0, H1: 1.5, M15: 1.0 };
  for (const [tf, weight] of Object.entries(weights)) {
    const trend = structures[tf].trend;
    if (trend === "bullish") score += weight;
    else if (trend === "bearish") score -= weight;
  }
  if (sweep) score += sweep.direction === "bullish" ? 1.0 : -1.0;
  for (const tf of ["H4", "H1"]) {
    const eventDir = structures[tf].eventDirection;
    if (eventDir) score += eventDir === "bullish" ? 0.5 : -0.5;
  }

  let bias;
  if (score >= 2) bias = "BULLISH";
  else if (score <= -2) bias = "BEARISH";
  else if (score > 0) bias = "Bullish lemah";
  else if (score < 0) bias = "Bearish lemah";
  else bias = "Netral / range";

  // Target likuiditas berlabel struktur: swing, EQH/EQL, PDH/PDL,
  // ekstrem dealing range, dan zona lawan (supply/demand).
  const tolerance = Math.max(0.1 * atrH1, 0.5);
  let buyLevels = [];
  let sellLevels = [];
  for (const tf of ["D1", "H4", "H1", "M15", "M5"]) {
    if (!structures[tf]) continue;
    const swings = structures[tf].swings;
    buyLevels.push(...swings.filter((x) => x.kind === "high")
      .map((x) => ({ price: x.price, label: `swing high ${tf}` })));
    sellLevels.push(...swings.filter((x) => x.kind === "low")
      .map((x) => ({ price: x.price, label: `swing low ${tf}` })));
    buyLevels.push(...equalLevels(swings, "high", tolerance)
      .map((price) => ({ price, label: `EQH ${tf}` })));
    sellLevels.push(...equalLevels(swings, "low", tolerance)
      .map((price) => ({ price, label: `EQL ${tf}` })));
  }
  if (d1.length >= 2) {
    buyLevels.push({ price: d1.at(-2).high, label: "PDH" });
    sellLevels.push({ price: d1.at(-2).low, label: "PDL" });
  }
  buyLevels.push({ price: range.high, label: "range high H4" });
  sellLevels.push({ price: range.low, label: "range low H4" });
  for (const z of zones.filter((z) => z.fresh)) {
    if (z.kind === "supply" || z.kind === "bearish_fvg") {
      buyLevels.push({ price: z.low, label: `supply ${z.timeframe}` });
    } else {
      sellLevels.push({ price: z.high, label: `demand ${z.timeframe}` });
    }
  }
  let buyTargets = buyLevels.map((t) => t.price);
  let sellTargets = sellLevels.map((t) => t.price);
  // Gabungkan target berdekatan supaya TP1/TP2/TP3 tidak menumpuk.
  const minGap = Math.max(2.0, 0.15 * atrH1);
  const cluster = (targets, reverse) => {
    const kept = [];
    const uniqueSorted = [...new Set(targets.map((t) => Math.round(t * 100) / 100))].sort(
      (a, b) => (reverse ? b - a : a - b),
    );
    for (const target of uniqueSorted) {
      if (kept.every((existing) => Math.abs(target - existing) >= minGap)) kept.push(target);
    }
    return kept;
  };
  const clusterLevels = (levels, reverse) => {
    const kept = [];
    const sorted = levels
      .map((t) => ({ price: Math.round(t.price * 100) / 100, label: t.label }))
      .sort((a, b) => (reverse ? b.price - a.price : a.price - b.price));
    for (const level of sorted) {
      if (kept.every((k) => Math.abs(level.price - k.price) >= minGap)) kept.push(level);
    }
    return kept;
  };
  const buyTargetLevels = clusterLevels(buyLevels.filter((t) => t.price > price), false);
  const sellTargetLevels = clusterLevels(sellLevels.filter((t) => t.price < price), true);
  buyTargets = buyTargetLevels.map((t) => t.price);
  sellTargets = sellTargetLevels.map((t) => t.price);

  // Equal highs/lows (EQH/EQL) terdekat untuk ditampilkan sebagai likuiditas.
  const eqHighsAll = [];
  const eqLowsAll = [];
  for (const tf of ["H4", "H1", "M15"]) {
    eqHighsAll.push(...equalLevels(structures[tf].swings, "high", tolerance));
    eqLowsAll.push(...equalLevels(structures[tf].swings, "low", tolerance));
  }
  const equalHighs = cluster(eqHighsAll.filter((t) => t > price), false).slice(0, 3);
  const equalLows = cluster(eqLowsAll.filter((t) => t < price), true).slice(0, 3);

  // Rencana per gaya trading. Area menentukan gaya: zona M5/M15 =
  // scalping (SL maks 30 pips), M15/H1 = intraday (40 pips),
  // H4/D1 = swing (50 pips). 1 poin XAU = 10 pips.
  const zoneNow = killzone(nowMs);
  const buy = score >= 0;
  const direction = buy ? "BUY" : "SELL";
  const weakBias = Math.abs(score) < 2;
  const styleBuffer = {
    scalping: Math.max(0.25 * atrM15, 0.8),
    intraday: Math.max(0.35 * atrM15, 1.5),
    swing: Math.max(0.4 * atrH1, 2.0),
  };
  const styleMaxDistance = {
    scalping: Math.max(1.5 * atrM15, 8),
    intraday: Math.max(2.5 * atrH1, 15),
    swing: Math.max(4 * atrH1, 30),
  };
  const baseConfluence = (zone, dirBuy) => {
    const list = [];
    if (structures.H4.trend === (dirBuy ? "bullish" : "bearish")) list.push("Struktur H4 searah bias");
    if (structures.H1.trend === (dirBuy ? "bullish" : "bearish")) list.push("Struktur H1 searah bias");
    if (sweep && sweep.direction === (dirBuy ? "bullish" : "bearish")) list.push("Liquidity sweep mendukung");
    if (zone && (zone.kind === "demand" || zone.kind === "supply")) list.push(`Order Block / zona SnD ${zone.timeframe}`);
    if (zone && zone.kind.includes("fvg")) list.push(`FVG ${zone.timeframe}`);
    if (dirBuy && !premium) list.push("Harga di area Discount");
    if (!dirBuy && premium) list.push("Harga di area Premium");
    if (zoneNow.includes("killzone") && !zoneNow.includes("Di luar") && !marketClosed) list.push(zoneNow);
    return list;
  };

  const buildStylePlan = (styleKey, dirBuy, counterTrend) => {
    const cfg = STYLES[styleKey];
    const kinds = dirBuy ? ["demand", "bullish_fvg"] : ["supply", "bearish_fvg"];
    const candidates = zones
      .filter((z) => z.fresh && kinds.includes(z.kind) && cfg.timeframes.includes(z.timeframe))
      .filter((z) => Math.abs(price - zoneMid(z)) <= styleMaxDistance[styleKey])
      .sort((a, b) => Math.abs(price - zoneMid(a)) - Math.abs(price - zoneMid(b)))
      .slice(0, 6);
    if (!candidates.length) return null;
    let best = null;
    for (const zone of candidates) {
      const candidate = buildTradePlan(
        dirBuy ? "BUY" : "SELL", price, zone,
        dirBuy ? buyTargetLevels : sellTargetLevels,
        styleBuffer[styleKey], baseConfluence(zone, dirBuy),
        { premium, marketClosed, slCap: cfg.slCap, style: styleKey, counterTrend },
      );
      if (!best) best = candidate;
      if (candidate.status !== "NO TRADE") { best = candidate; break; }
      // Simpan alasan NO TRADE yang paling informatif (cap/RR).
      if (candidate.slCapExceeded && !best.slCapExceeded) best = candidate;
    }
    return best;
  };

  const stylePlans = {};
  for (const styleKey of Object.keys(STYLES)) {
    let stylePlan = buildStylePlan(styleKey, buy, false);
    if (!stylePlan || stylePlan.status === "NO TRADE") {
      // Coba arah lawan, dilabeli jelas counter-trend.
      const counter = buildStylePlan(styleKey, !buy, true);
      if (counter && counter.status !== "NO TRADE" && !weakBias) {
        counter.reason =
          "Counter-trend melawan bias utama — hanya untuk trader agresif " +
          "dengan konfirmasi kuat, ukuran posisi lebih kecil. " + counter.reason;
        stylePlan = counter;
      }
    }
    if (stylePlan && weakBias && stylePlan.status !== "NO TRADE") {
      stylePlan.status = "NO TRADE";
      stylePlan.reason =
        "Bias belum cukup kuat (skor konfluensi rendah). Level ini hanya " +
        "skenario kondisional, tunggu struktur H1/M15 searah dulu. " +
        stylePlan.reason;
    }
    if (stylePlan && marketClosed && stylePlan.status !== "NO TRADE") {
      stylePlan.status = "TUNGGU MARKET OPEN";
    }
    stylePlans[styleKey] = stylePlan;
  }

  // Plan utama = gaya valid terbaik (utamakan intraday, lalu scalping,
  // lalu swing; harga di zona dan RR besar jadi nilai tambah).
  const styleScore = (plan) =>
    !plan ? -99
    : (plan.status === "NO TRADE" ? 0 : 10) +
      (plan.inZone ? 3 : 0) +
      Math.min(plan.rrTp2 || 0, 4) +
      (plan.counterTrend ? -4 : 0);
  let primaryStyle = "intraday";
  for (const key of ["scalping", "intraday", "swing"]) {
    if (styleScore(stylePlans[key]) > styleScore(stylePlans[primaryStyle])) {
      primaryStyle = key;
    }
  }
  let plan = stylePlans[primaryStyle];
  if (!plan) {
    plan = stylePlans.scalping || stylePlans.swing || null;
    if (plan) primaryStyle = plan.style;
  }
  if (plan) {
    const planBuy = plan.direction === "BUY";
    if ((planBuy && premium) || (!planBuy && !premium)) {
      const area = premium ? "Premium" : "Discount";
      const ideal = planBuy ? "Discount" : "Premium";
      plan.reason +=
        ` Hati-hati: harga di area ${area}, ${plan.direction} idealnya ` +
        `menunggu retrace ke area ${ideal}/equilibrium dulu.`;
    }
    if (marketClosed && plan.status !== "NO TRADE") {
      plan.reason +=
        " Market sedang tutup, jadi ini rencana persiapan saja, bukan " +
        "instruksi entry — validasi ulang zona dan harga saat market " +
        "buka, waspada gap/spread di open, dan pending limit hanya " +
        "dipasang setelah revalidasi itu.";
    }
  }

  // Catatan ahli: baca likuiditas, lokasi, timing, invalidasi.
  const expertNotes = [];
  if (sweep) {
    expertNotes.push(
      `${sweep.label} — likuiditas di level itu sudah diambil; ` +
      `reaksi sesudahnya lebih penting daripada levelnya sendiri.`,
    );
  } else if (equalHighs.length || equalLows.length) {
    const eq = buy ? equalHighs[0] : equalLows[0];
    if (eq) {
      expertNotes.push(
        `${buy ? "EQH" : "EQL"} di ${fmt(eq)} adalah magnet likuiditas ` +
        `(inducement) — harga sering menyapu level seperti ini dulu ` +
        `sebelum bergerak ke arah sebenarnya.`,
      );
    }
  }
  expertNotes.push(
    premium
      ? `Harga di Premium (${positionPct.toFixed(0)}% dealing range H4): ` +
        `lokasi mahal untuk buy, wajar untuk mencari sell di zona supply.`
      : `Harga di Discount (${positionPct.toFixed(0)}% dealing range H4): ` +
        `lokasi murah untuk buy, sell di sini melawan lokasi.`,
  );
  if (displacement) {
    expertNotes.push(
      `${displacement.label} — displacement menandakan order institusi ` +
      `masuk; FVG yang ditinggalkannya adalah area entry yang dicari.`,
    );
  }
  expertNotes.push(
    marketClosed
      ? "Market tutup: jangan pasang pending membabi buta. Tunggu open, " +
        "lihat gap dan sweep pertama di killzone, baru validasi zona."
      : zoneNow.includes("killzone") && !zoneNow.includes("Di luar")
        ? `${zoneNow}: jendela manipulasi + distribusi ICT. Sweep di ` +
          `jendela ini, lalu entry searah bias, adalah setup klasiknya.`
        : "Di luar killzone utama: gerakan cenderung lambat dan penuh " +
          "inducement. Sabar menunggu London/New York lebih baik daripada " +
          "memaksa entry di tengah range.",
  );
  if (plan && plan.status !== "NO TRADE") {
    expertNotes.push(
      `Invalidasi plan utama: close H1 menembus ${fmt(plan.stopLoss)}. ` +
        `Di luar itu, bias dan zona harus dinilai ulang, bukan ditambah posisi.`,
    );
  }

  return {
    price,
    source,
    now: nowMs,
    lastCandleTime,
    marketClosed,
    structures,
    atrH1,
    atrM15,
    zones,
    sweep,
    displacement,
    equalHighs,
    equalLows,
    range,
    premium,
    positionPct,
    score,
    bias,
    buyTargets,
    sellTargets,
    buyTargetLevels,
    sellTargetLevels,
    plan,
    stylePlans,
    primaryStyle,
    expertNotes,
    killzone: zoneNow,
    pdh: d1.length >= 2 ? d1.at(-2).high : null,
    pdl: d1.length >= 2 ? d1.at(-2).low : null,
    dayHigh: d1.at(-1).high,
    dayLow: d1.at(-1).low,
  };
}

function zoneText(zone) {
  const names = {
    demand: "Demand / Bullish OB",
    supply: "Supply / Bearish OB",
    bullish_fvg: "Bullish FVG",
    bearish_fvg: "Bearish FVG",
  };
  return `${names[zone.kind]} ${zone.timeframe}: ${fmt(zone.low)} – ${fmt(zone.high)}`;
}

function pips(points) {
  return Math.round(points * 10);
}

function stylePlanLines(result, styleKey) {
  const cfg = STYLES[styleKey];
  const plan = result.stylePlans ? result.stylePlans[styleKey] : null;
  const head = `${cfg.icon} ${cfg.label} (${cfg.timeframes.join("/")}, SL maks ` +
    `${pips(cfg.slCap)} pips)`;
  if (!plan) {
    return [`${head}: ⛔ NO TRADE — belum ada zona fresh ${cfg.timeframes.join("/")} ` +
      `yang dekat untuk gaya ini.`];
  }
  if (plan.status === "NO TRADE") {
    return [`${head}: ⛔ NO TRADE ${plan.direction}` +
      `${plan.counterTrend ? " (counter-trend)" : ""} — ${plan.reason}`];
  }
  const limit = plan.limitOption;
  const tpText = (label, target, rr, tpLabel) =>
    target === null || target === undefined
      ? null
      : `${label} ${fmt(target)}${tpLabel ? ` (${tpLabel})` : ""} RR 1:${rr.toFixed(2)}`;
  const tps = [
    tpText("TP1", limit.tp1, limit.rrTp1, limit.tp1Label),
    tpText("TP2", limit.tp2, limit.rrTp2, limit.tp2Label),
    tpText("TP3", limit.tp3, limit.rrTp3, limit.tp3Label),
  ].filter(Boolean).join(" • ");
  const lines = [
    `${head}: ${plan.direction === "BUY" ? "🟢" : "🔴"} ${plan.direction}` +
      `${plan.counterTrend ? " (counter-trend)" : ""} — ${plan.status} ` +
      `(Grade ${planGrade(plan)})`,
    `  Zona ${zoneText(plan.entryZone)}`,
    `  Limit ${fmt(limit.entry)}${plan.limitAdjusted ? " (digeser lebih dalam agar SL dalam batas)" : ""} • ` +
      `SL ${fmt(plan.stopLoss)} (${fmt(limit.risk)} poin / ${pips(limit.risk)} pips)`,
    `  ${tps}`,
  ];
  if (limit.tpRunner && limit.rrRunner >= 4) {
    lines.push(
      `  🏃 Runner ${fmt(limit.tpRunner)}` +
        `${limit.tpRunnerLabel ? ` (${limit.tpRunnerLabel})` : ""} ` +
        `RR 1:${limit.rrRunner.toFixed(2)} — sisakan sebagian posisi untuk target struktur ini.`,
    );
  }
  return lines;
}

export function formatOutlook(result, styleFilter = null, opts = {}) {
  const lines = [];
  lines.push(
    "🛸 OUTLOOK XAUUSD — SMC + SnD + ICT" +
      (styleFilter ? ` • ${STYLES[styleFilter].label}` : ""),
  );
  lines.push(`🕐 ${fmtWita(result.now, true)} WITA • ${result.killzone}`);
  lines.push(`💰 Harga: ${fmt(result.price)}  |  Sumber: ${result.source}`);
  if (result.marketClosed) {
    lines.push(
      "⚠️ Market tampak tutup / data terakhir " +
        `${fmtWita(result.lastCandleTime, false)} WITA. ` +
        "Outlook ini untuk persiapan sesi berikutnya, cek gap saat open.",
    );
  }
  lines.push("");
  const scoreText = `${result.score >= 0 ? "+" : ""}${result.score.toFixed(1)}`;
  lines.push(`🧭 Bias: ${result.bias} (skor ${scoreText})`);
  const s = result.structures;
  lines.push(`• HTF bias (D1/H4): ${s.D1.label} / ${s.H4.label}`);
  lines.push(
    `• LTF konfirmasi (H1/M15): ${s.H1.label} / ${s.M15.label}` +
      (s.H1.event || s.M15.event
        ? ` • ${[s.H1.event, s.M15.event].filter(Boolean).join(" • ")}`
        : ""),
  );
  const rng = result.range;
  const area = result.premium ? "Premium" : "Discount";
  lines.push(
    `• Dealing range H4: ${fmt(rng.low)} – ${fmt(rng.high)} ` +
      `(EQ ${fmt(rng.equilibrium)}) → harga di ${area} ` +
      `(${result.positionPct.toFixed(0)}%)`,
  );
  lines.push(`• PDH ${fmt(result.pdh)} | PDL ${fmt(result.pdl)} | ATR H1 ${fmt(result.atrH1)}`);
  lines.push("");
  lines.push("💧 Likuiditas:");
  if (result.equalHighs.length) {
    lines.push("• Equal highs (EQH): " + result.equalHighs.map(fmt).join(", "));
  }
  if (result.equalLows.length) {
    lines.push("• Equal lows (EQL): " + result.equalLows.map(fmt).join(", "));
  }
  lines.push(
    result.sweep
      ? `• Sweep: ${result.sweep.label}`
      : "• Sweep: belum ada sweep + reclaim/reject terbaru di H1/M15",
  );
  if (result.displacement) lines.push(`• ${result.displacement.label}`);

  const fresh = result.zones.filter((z) => z.fresh);
  const byDistance = (a, b) =>
    Math.abs(result.price - zoneMid(a)) - Math.abs(result.price - zoneMid(b));
  const demand = fresh
    .filter((z) => z.kind === "demand" || z.kind === "bullish_fvg")
    .sort(byDistance)
    .slice(0, 1);
  const supply = fresh
    .filter((z) => z.kind === "supply" || z.kind === "bearish_fvg")
    .sort(byDistance)
    .slice(0, 1);
  if (demand.length || supply.length) {
    lines.push("");
    lines.push("🧱 Zona SnD / OB / FVG terdekat:");
    for (const zone of supply) lines.push(`• 🔴 ${zoneText(zone)}`);
    for (const zone of demand) lines.push(`• 🟢 ${zoneText(zone)}`);
  }

  lines.push("");
  lines.push("🗺️ Peta gaya trading (1 poin = 10 pips):");
  for (const key of Object.keys(STYLES)) {
    if (styleFilter && key !== styleFilter) continue;
    lines.push(...stylePlanLines(result, key));
  }

  lines.push("");
  const plan = styleFilter
    ? (result.stylePlans && result.stylePlans[styleFilter]) || null
    : result.plan;
  if (!plan) {
    lines.push("⛔ NO TRADE — belum ada zona entry fresh yang dekat.");
    lines.push("Tunggu harga masuk zona SnD/OB/FVG atau struktur baru terbentuk.");
  } else {
    const icon = plan.direction === "BUY" ? "🟢" : "🔴";
    const statusText =
      plan.status === "VALID" ? "VALID — TUNGGU KONFIRMASI M5/M15" : plan.status;
    lines.push(
      `${icon} TRADE PLAN ${plan.direction} — ${statusText} ` +
        `(Grade ${planGrade(plan)}, konfluensi ${plan.confluence.length}` +
        `${plan.style ? `, gaya ${STYLES[plan.style].label}` : ""}` +
        `${plan.counterTrend ? ", counter-trend" : ""})`,
    );
    lines.push(`• Zona entry: ${zoneText(plan.entryZone)}`);
    const buy = plan.direction === "BUY";
    const limit = plan.limitOption;
    const market = plan.marketOption;
    const rrLine = (label, target, rr, suffix = "", tpLabel = null) =>
      target === null || target === undefined
        ? null
        : `• ${label}: ${fmt(target)}${tpLabel ? ` (${tpLabel})` : ""}  ` +
          `(RR 1:${rr.toFixed(2)}${suffix})`;
    const tpLines = (option, isLimit) => {
      const out = [];
      const tp1 = rrLine("TP1", option.tp1, option.rrTp1, ", parsial/BE", option.tp1Label);
      if (tp1) out.push(tp1);
      if (option.rrOk) {
        out.push(rrLine("TP2", option.tp2, option.rrTp2, " ✅ min 1:2", option.tp2Label));
      } else if (isLimit) {
        out.push(
          `• TP2 minimal dibutuhkan: ${fmt(option.neededTp2)} (RR 1:2.00) — ` +
            "belum ada target likuiditas sejauh itu ⛔",
        );
      } else {
        out.push(
          rrLine("TP2", option.tp2, option.rrTp2, " ⛔ di bawah min 1:2"),
        );
      }
      const tp3 = rrLine("TP3", option.tp3, option.rrTp3, "", option.tp3Label);
      if (tp3) out.push(tp3);
      if (option.tpRunner && option.rrRunner >= 4) {
        out.push(
          rrLine("🏃 Runner", option.tpRunner, option.rrRunner,
            " — target struktur jauh, sisakan sebagian posisi", option.tpRunnerLabel),
        );
      }
      return out;
    };

    lines.push(
      `• SL bersama: ${fmt(plan.stopLoss)}  • Invalidasi: close H1 ` +
        `menembus ${fmt(plan.stopLoss)}`,
    );
    lines.push("");
    lines.push("🎯 Opsi 1 — Entry limit ideal (diutamakan)");
    lines.push(
      `• ${buy ? "Buy" : "Sell"} limit: ${fmt(limit.entry)} ` +
        `(${buy ? "25%" : "75%"} zona; alternatif 50%/CE ${fmt(plan.midpoint)})`,
    );
    lines.push(
      `• Risk: ${fmt(limit.risk)} poin (${pips(limit.risk)} pips` +
        `${plan.slCap ? `, batas gaya ini ${pips(plan.slCap)} pips` : ""}) ` +
        `= $${fmt(limit.risk)} per 0.01 lot` +
        `${plan.limitAdjusted ? " • limit digeser lebih dalam agar SL tetap di luar struktur tapi dalam batas" : ""}`,
    );
    lines.push(...tpLines(limit, true));
    lines.push(
      "• Catatan fill: limit lebih dalam = RR lebih baik, peluang terisi " +
        "lebih kecil. Itu tradeoff-nya, bukan kegagalan plan.",
    );
    lines.push("");
    if (result.marketClosed) {
      lines.push("⚡ Opsi 2 — Entry saat market buka (kondisional, bukan sekarang)");
      lines.push(
        `• Harga terakhir: ${fmt(result.price)}` +
          (plan.inZone
            ? ` (di dalam zona, posisi ${plan.zonePositionPct.toFixed(0)}% zona)`
            : " (di luar zona entry)"),
      );
    } else {
      lines.push("⚡ Opsi 2 — Entry sekarang / market (kondisional)");
      lines.push(
        `• Harga sekarang: ${fmt(result.price)}` +
          (plan.inZone
            ? ` (di dalam zona, posisi ${plan.zonePositionPct.toFixed(0)}% zona)`
            : " (di luar zona entry)"),
      );
    }
    lines.push(
      `• Risk: ${fmt(market.risk)} poin (${pips(market.risk)} pips) ` +
        `= $${fmt(market.risk)} per 0.01 lot`,
    );
    lines.push(...tpLines(market, false));
    if (!plan.inZone) {
      lines.push(
        "• Harga belum di zona entry — market entry di sini tidak " +
          "disarankan; RR di atas hanya perbandingan hitungan.",
      );
    }
    lines.push(
      result.marketClosed
        ? "• Jangan entry saat market tutup. Opsi ini hanya dipertimbangkan " +
            "setelah market buka, zona/harga direvalidasi, dan konfirmasi " +
            "M5/M15 (sweep + CHoCH/displacement) muncul. Waspada gap dan " +
            "spread melebar di open."
        : "• Hanya bila konfirmasi M5/M15 (sweep + CHoCH/displacement) " +
            "muncul. Jangan market entry tanpa konfirmasi.",
    );
    lines.push("");
    lines.push(`⭐ Rekomendasi: ${plan.recommendation}`);
    if (plan.confluence.length) {
      lines.push("• Konfluensi: " + plan.confluence.join("; "));
    }
    lines.push(`• Catatan: ${plan.reason}`);
  }

  if (result.expertNotes && result.expertNotes.length) {
    lines.push("");
    lines.push("🧠 Catatan ahli:");
    for (const note of result.expertNotes) lines.push(`• ${note}`);
  }

  // Footer alert otomatis entry/TP/SL.
  const validStyles = Object.keys(STYLES).filter((key) => {
    if (styleFilter && key !== styleFilter) return false;
    const p = result.stylePlans && result.stylePlans[key];
    return p && p.status !== "NO TRADE";
  });
  const alertStatus = opts.alertStatus ||
    (validStyles.length
      ? (result.marketClosed ? "market-closed" : "active")
      : "none");
  lines.push("");
  if (alertStatus === "active" && validStyles.length) {
    lines.push(
      "🔔 Alert otomatis aktif untuk plan ini (" +
        validStyles.map((k) => STYLES[k].label).join(", ") +
        "): bot akan kabari di grup saat entry terisi, TP/SL kena, " +
        "plan batal, atau kedaluwarsa. /alerts untuk status, " +
        "/stopalerts untuk berhenti memantau.",
    );
  } else if (alertStatus === "market-closed" && validStyles.length) {
    lines.push(
      "🔔 Alert belum aktif karena market tutup. Kirim /outlook lagi " +
        "setelah market buka dan zona direvalidasi untuk mengaktifkan " +
        "alert plan terbaru.",
    );
  } else if (alertStatus === "unavailable" && validStyles.length) {
    lines.push(
      "🔔 Alert otomatis belum bisa diaktifkan (penyimpanan plan belum " +
        "tersedia di hosting). Pantau level entry/TP/SL secara manual ya.",
    );
  } else {
    lines.push("🔔 Tidak ada plan valid untuk dipantau alert saat ini.");
  }
  lines.push(
    "⚠️ Outlook teknikal, bukan sinyal pasti. Cek spread/news, " +
      "pakai lot sesuai risiko (ketik /lot), dan jangan entry tanpa konfirmasi.",
  );
  return lines.join("\n");
}

export async function getOutlookText(env, styleFilter = null) {
  const { candles, source, quote } = await fetchAll(env);
  return formatOutlook(analyze(candles, source, quote), styleFilter);
}

// ---------------------------------------------------------------------------
// Bot: perintah, menu, callback
// ---------------------------------------------------------------------------

function menuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "📈 Outlook XAUUSD", callback_data: "outlook" }],
      [
        { text: "⚡ Scalping", callback_data: "style:scalping" },
        { text: "🎯 Intraday", callback_data: "style:intraday" },
        { text: "🌊 Swing", callback_data: "style:swing" },
      ],
      [
        { text: "ℹ️ Tentang", callback_data: "about" },
        { text: "❓ Bantuan", callback_data: "help" },
      ],
      [
        { text: "🔔 Alert plan", callback_data: "alerts" },
        { text: "📓 Jurnal", callback_data: "journal" },
      ],
      [{ text: "🏓 Ping", callback_data: "ping" }],
    ],
  };
}

const HELP_TEXT =
  "Perintah yang tersedia:\n" +
  "/start — mulai bot\n" +
  "/menu — tampilkan menu\n" +
  "/help — bantuan\n" +
  "/ping — cek bot aktif\n" +
  "/echo <teks> — ulangi teks kamu\n" +
  "/id — lihat ID user & chat\n" +
  "/outlook — outlook XAUUSD SMC + SnD + ICT (scalping/intraday/swing, entry/SL/TP, RR min 1:2)\n" +
  "/scalping — outlook gaya scalping (SL maks 30 pips)\n" +
  "/intraday — outlook gaya intraday (SL maks 40 pips)\n" +
  "/swing — outlook gaya swing (SL maks 50 pips)\n" +
  "/lot <balance> <risiko%> <entry> <sl> — hitung lot XAUUSD\n" +
  "Contoh: /lot 1000 1 3577 3572\n" +
  "/alerts — status plan yang sedang dipantau (alert entry/TP/SL otomatis)\n" +
  "/stopalerts — berhenti memantau semua plan\n" +
  "/journal — ringkasan jurnal backtest masa uji coba (winrate + RR per gaya)";

const ABOUT_TEXT =
  "🛸 Socialufo Bot\n\n" +
  "Bot outlook XAUUSD berbasis SMC, Supply & Demand, dan ICT: " +
  "struktur multi-timeframe, likuiditas, FVG, order block, " +
  "premium/discount, killzone, plus rencana entry/SL/TP " +
  "dengan filter risk:reward minimal 1:2.\n\n" +
  "Ketik /outlook untuk analisis terbaru.";

// Parse perintah milik bot ini saja. Mengembalikan { command, argument }
// atau null bila pesan harus diabaikan diam-diam: teks biasa, perintah tak
// dikenal, atau perintah yang ditujukan ke bot lain (/outlook@BotLain).
// Perintah polos (/outlook) dan yang ditujukan ke bot ini
// (/outlook@outlook_bysocialufo_bot, tidak peka huruf besar/kecil) diterima.
export function parseBotCommand(text, env = {}) {
  const clean = String(text || "").trim();
  if (!clean.startsWith("/")) return null;
  const firstToken = clean.split(/\s+/)[0];
  const match = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?$/.exec(firstToken);
  if (!match) return null;
  const command = `/${match[1].toLowerCase()}`;
  if (!BOT_COMMANDS.has(command)) return null;
  if (match[2]) {
    const ownUsername = String(env.BOT_USERNAME || DEFAULT_BOT_USERNAME)
      .trim()
      .replace(/^@/, "")
      .toLowerCase();
    if (match[2].toLowerCase() !== ownUsername) return null;
  }
  return { command, argument: clean.slice(firstToken.length).trim() };
}

export function buildReply(text, firstName = "teman", userId = null, chatId = null, env = {}) {
  const parsed = parseBotCommand(text, env);
  if (!parsed) return null; // bukan perintah bot ini -> diam, jangan spam
  const { command, argument } = parsed;

  if (command === "/start") {
    return [
      `Halo ${firstName}! 👋\n` +
        "Selamat datang di Socialufo Bot 🛸\n\n" +
        "Pilih menu di bawah atau ketik /help.",
      menuKeyboard(),
    ];
  }
  if (command === "/menu") return ["Pilih menu:", menuKeyboard()];
  if (command === "/help") return [HELP_TEXT, null];
  if (command === "/ping") return ["Pong! 🏓 Bot aktif.", null];
  if (command === "/echo") {
    if (!argument) return ["Contoh pakainya: /echo halo Socialufo", null];
    return [argument, null];
  }
  if (command === "/id") return [`User ID: ${userId}\nChat ID: ${chatId}`, null];
  if (
    command === "/outlook" || command === "/xau" || command === "/gold" ||
    command === "/scalping" || command === "/intraday" || command === "/swing"
  ) {
    return ["Sebentar, aku ambil data XAUUSD dan analisis dulu… 📈", null];
  }
  if (command === "/alerts") {
    return ["Sebentar, aku cek plan yang sedang dipantau… 🔔", null];
  }
  if (command === "/stopalerts") {
    return ["Sebentar, aku hentikan pemantauan plan… 🔕", null];
  }
  if (command === "/journal") {
    return ["Sebentar, aku buka jurnal backtest… 📓", null];
  }
  if (command === "/lot") {
    const parts = argument.replace(/,/g, ".").split(/\s+/).filter(Boolean);
    if (parts.length !== 4) {
      return [
        "Format: /lot <balance> <risiko%> <entry> <sl>\n" +
          "Contoh: /lot 1000 1 3577 3572\n" +
          "Artinya balance $1000, risiko 1%, entry 3577, SL 3572.",
        null,
      ];
    }
    const [balance, riskPercent, entry, stopLoss] = parts.map(Number);
    let result;
    try {
      if ([balance, riskPercent, entry, stopLoss].some((v) => !Number.isFinite(v))) {
        throw new Error("bukan angka");
      }
      result = lotSize(balance, riskPercent, entry, stopLoss);
    } catch {
      return ["Angkanya tidak valid. Contoh: /lot 1000 1 3577 3572", null];
    }
    if (result.lot < 0.01) {
      return [
        `Risiko ${fmtG(riskPercent)}% dari $${fmt(balance)} = ` +
          `$${fmt(result.riskUsd)}, jarak SL ${result.distance.toFixed(2)} poin.\n` +
          `Lot hasil hitungan ${result.rawLot.toFixed(4)} — di bawah minimum 0.01. ` +
          "Kurangi jarak SL, tambah balance, atau lewati setup ini.",
        null,
      ];
    }
    return [
      "🧮 Lot XAUUSD\n" +
        `Balance $${fmt(balance)} • risiko ${fmtG(riskPercent)}% ` +
        `= $${fmt(result.riskUsd)}\n` +
        `Entry ${fmt(entry)} • SL ${fmt(stopLoss)} • ` +
        `jarak ${result.distance.toFixed(2)} poin\n` +
        `👉 Lot: ${result.lot.toFixed(2)}`,
      null,
    ];
  }
  return null; // tidak terjangkau: parseBotCommand sudah menyaring perintah
}

export function buildCallbackReply(data) {
  if (data === "about") return [ABOUT_TEXT, menuKeyboard()];
  if (data === "help") return [HELP_TEXT, menuKeyboard()];
  if (data === "ping") return ["Pong! 🏓 Bot aktif.", menuKeyboard()];
  return null; // callback bukan dari menu bot ini -> diam
}

// ---------------------------------------------------------------------------
// Klien Telegram
// ---------------------------------------------------------------------------

async function telegramCall(token, method, payload = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!body.ok) {
    throw new Error(`Telegram API error pada ${method}: ${JSON.stringify(body)}`);
  }
  return body.result;
}

async function sendMessage(token, chatId, text, replyMarkup = null) {
  // Telegram membatasi 4096 karakter per pesan; pecah per baris bila perlu.
  const chunks = [];
  let current = "";
  for (const line of text.split("\n")) {
    if (current.length + line.length + 1 > 4000 && current) {
      chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);
  for (let i = 0; i < chunks.length; i++) {
    const payload = { chat_id: chatId, text: chunks[i] };
    if (replyMarkup && i === chunks.length - 1) payload.reply_markup = replyMarkup;
    await telegramCall(token, "sendMessage", payload);
  }
}

// Bot hanya untuk grup Social UFO. ALLOWED_CHAT_IDS (koma) menimpa default.
// Bentuk -1004472412247 dan 1004472412247 sama-sama diterima.
export function allowedChatIds(env) {
  const raw = String(env.ALLOWED_CHAT_IDS || "").trim();
  const configured = raw
    ? raw.split(",").map((x) => x.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_CHAT_IDS;
  const set = new Set();
  for (const id of configured) {
    set.add(id);
    if (id.startsWith("-")) set.add(id.slice(1));
    else if (/^\d+$/.test(id)) set.add(`-${id}`);
  }
  return set;
}

export function isAllowedChat(chatId, env) {
  if (chatId === undefined || chatId === null) return false;
  return allowedChatIds(env).has(String(chatId));
}

const GROUP_ONLY_TEXT =
  "🛸 Bot ini khusus untuk grup Social UFO ya.\n" +
  "Outlook XAUUSD-nya hanya dibagikan di sana. Gabung di sini: " +
  GROUP_LINK;

// ---------------------------------------------------------------------------
// Alert otomatis entry/TP/SL
// Plan valid dari outlook disimpan di Durable Object PLAN_TRACKER (SQLite).
// Cron Trigger tiap menit memanggil runAlertCheck(): ambil harga terakhir,
// evaluasi tiap plan (state machine murni di evaluatePlan), kirim alert
// sekali per kejadian ke grup. Outlook baru mengganti plan gaya yang sama.
// ---------------------------------------------------------------------------

// Ubah hasil analyze() jadi record plan yang bisa dipantau.
export function trackablePlans(result, chatId, styleFilter = null, nowMs = Date.now()) {
  const replaceStyles = styleFilter ? [styleFilter] : Object.keys(STYLES);
  const plans = [];
  // Market tutup: plan hanya persiapan; alert baru aktif dari outlook
  // setelah market buka + revalidasi (hindari gap open memicu alert palsu).
  if (result.marketClosed) return { plans, replaceStyles, status: "market-closed" };
  for (const styleKey of replaceStyles) {
    const plan = result.stylePlans && result.stylePlans[styleKey];
    if (!plan || plan.status === "NO TRADE") continue;
    const limit = plan.limitOption;
    plans.push({
      id: `${chatId}:${styleKey}`,
      chatId: String(chatId),
      style: styleKey,
      direction: plan.direction,
      entry: limit.entry,
      stopLoss: plan.stopLoss,
      tp1: limit.tp1,
      tp2: limit.tp2,
      tp3: limit.tp3,
      runner: limit.tpRunner,
      tp1Label: limit.tp1Label,
      tp2Label: limit.tp2Label,
      tp3Label: limit.tp3Label,
      runnerLabel: limit.tpRunnerLabel,
      zone: zoneText(plan.entryZone),
      grade: planGrade(plan),
      counterTrend: Boolean(plan.counterTrend),
      issuedAt: nowMs,
      expiresAt: nowMs + STYLES[styleKey].expiryMs,
      state: "pending", // pending -> filled -> tp1 -> tp2 -> tp3 -> done
      flags: { entry: false, tp1: false, tp2: false, tp3: false, runner: false },
      lastPrice: result.price,
      lastCheckAt: nowMs,
      gap: false, // ada kejadian gap selama plan dipantau (untuk jurnal)
    });
  }
  return { plans, replaceStyles, status: plans.length ? "active" : "none" };
}

// Target TP terurut dari entry, target berimpit (TP1=TP2, TP3=runner)
// digabung jadi satu kejadian berlabel tertinggi.
function planTargets(plan) {
  const buy = plan.direction === "BUY";
  const risk = Math.abs(plan.entry - plan.stopLoss);
  const raw = [
    { key: "tp1", label: "TP1", price: plan.tp1, structLabel: plan.tp1Label },
    { key: "tp2", label: "TP2", price: plan.tp2, structLabel: plan.tp2Label },
    { key: "tp3", label: "TP3", price: plan.tp3, structLabel: plan.tp3Label },
    { key: "runner", label: "Runner", price: plan.runner, structLabel: plan.runnerLabel },
  ].filter((t) => t.price !== null && t.price !== undefined &&
    (buy ? t.price > plan.entry : t.price < plan.entry));
  const byPrice = new Map();
  for (const t of raw) {
    const key = Math.round(t.price * 100) / 100;
    const prev = byPrice.get(key);
    // Label tertinggi menang; semua key di harga itu tetap ditandai kena.
    byPrice.set(key, {
      price: t.price,
      label: prev ? `${prev.label}/${t.label}` : t.label,
      structLabel: t.structLabel || (prev && prev.structLabel) || null,
      keys: prev ? [...prev.keys, t.key] : [t.key],
      rr: risk > 0 ? Math.abs(t.price - plan.entry) / risk : null,
    });
  }
  return [...byPrice.values()].sort((a, b) =>
    buy ? a.price - b.price : b.price - a.price);
}

function crossedGap(plan, snapshot, level) {
  // Harga melompat melewati level tanpa candle menyentuhnya.
  const last = plan.lastPrice;
  if (last === null || last === undefined) return false;
  const between = (last < level && snapshot.price > level) ||
    (last > level && snapshot.price < level);
  return between && (level < snapshot.low || level > snapshot.high);
}

// State machine murni: (plan, snapshot harga, waktu) -> { plan, events, done }.
// snapshot: { price, high, low, stale }. Data basi tidak memicu apa pun.
export function evaluatePlan(plan, snapshot, nowMs = Date.now()) {
  const next = {
    ...plan,
    flags: { ...plan.flags },
  };
  const events = [];
  if (!snapshot || snapshot.stale || !Number.isFinite(snapshot.price)) {
    return { plan: next, events, done: false };
  }
  const buy = plan.direction === "BUY";
  const lo = Math.min(snapshot.low ?? snapshot.price, snapshot.price);
  const hi = Math.max(snapshot.high ?? snapshot.price, snapshot.price);
  const targets = planTargets(plan);
  const remainingAfter = (hitPrice) =>
    targets.filter((t) => !t.keys.every((k) => next.flags[k]) && t.price !== hitPrice);
  const mkEvent = (type, level, extra = {}) => ({
    type,
    style: plan.style,
    direction: plan.direction,
    entry: plan.entry,
    stopLoss: plan.stopLoss,
    zone: plan.zone,
    grade: plan.grade,
    level,
    price: snapshot.price,
    gap: level !== null && level !== undefined
      ? crossedGap(plan, snapshot, level)
      : false,
    ...extra,
  });

  const entryTouched = buy ? lo <= plan.entry : hi >= plan.entry;
  const slTouched = buy ? lo <= plan.stopLoss : hi >= plan.stopLoss;
  let justFilled = false;

  if (next.state === "pending") {
    const entryInRange = lo <= plan.entry && plan.entry <= hi;
    if (slTouched && !entryInRange) {
      // Harga gap melewati entry + SL sekaligus (candle tidak menyentuh
      // level entry): plan batal sebelum entry, jangan dikejar di harga
      // yang sudah di luar SL. Bila candle menyentuh entry dan SL,
      // diasumsikan terisi lalu SL kena (konservatif, di bawah).
      events.push(mkEvent("invalidated", plan.stopLoss));
      next.state = "done";
      next.lastPrice = snapshot.price;
      next.lastCheckAt = nowMs;
      return { plan: next, events, done: true };
    }
    if (entryTouched) {
      next.flags.entry = true;
      next.state = "filled";
      justFilled = true;
      events.push(mkEvent("entry", plan.entry, {
        targets: targets.map((t) => ({ label: t.label, price: t.price, rr: t.rr })),
      }));
    }
  }

  if (next.state !== "pending" && next.state !== "done") {
    const hitTargets = targets.filter((t) =>
      !t.keys.every((k) => next.flags[k]) &&
      (buy ? hi >= t.price : lo <= t.price));
    if (slTouched && (justFilled || hitTargets.length)) {
      // Entry/TP dan SL tersentuh dalam candle yang sama: urutannya tidak
      // diketahui, ambil asumsi konservatif SL yang kena.
      events.push(mkEvent(next.flags.tp1 ? "sl-after-tp1" : "sl", plan.stopLoss, {
        sameCandle: true,
      }));
      next.state = "done";
    } else if (slTouched) {
      events.push(mkEvent(next.flags.tp1 ? "sl-after-tp1" : "sl", plan.stopLoss));
      next.state = "done";
    } else if (hitTargets.length) {
      for (const t of hitTargets) {
        for (const k of t.keys) next.flags[k] = true;
      }
      const highest = hitTargets.at(-1);
      const isFinal = highest === targets.at(-1);
      next.state = isFinal ? "done" : highest.keys.at(-1);
      events.push(mkEvent("tp", highest.price, {
        hit: hitTargets.map((t) => ({
          label: t.label, price: t.price, rr: t.rr, structLabel: t.structLabel,
        })),
        remaining: remainingAfter(highest.price).map((t) => ({
          label: t.label, price: t.price, rr: t.rr,
        })),
        final: isFinal,
      }));
    }
  }

  if (next.state !== "done" && nowMs > plan.expiresAt) {
    events.push(mkEvent(
      next.state === "pending" ? "expired" : "expired-open", null,
      { expiresAt: plan.expiresAt },
    ));
    next.state = "done";
  }

  next.lastPrice = snapshot.price;
  next.lastCheckAt = nowMs;
  return { plan: next, events, done: next.state === "done" };
}

export function formatAlert(event) {
  const cfg = STYLES[event.style] || { label: String(event.style || "").toUpperCase(), icon: "🔔" };
  const dirIcon = event.direction === "BUY" ? "🟢" : "🔴";
  const head = `${cfg.icon} ${cfg.label} ${dirIcon} ${event.direction}` +
    (event.grade ? ` (Grade ${event.grade})` : "");
  const lines = [];
  const gapNote = event.gap
    ? "\n• Harga melompat (gap) melewati level ini — harga eksekusi nyata " +
      "di broker bisa berbeda dari level plan."
    : "";
  const disclaimer = "\n⚠️ Alert teknikal, bukan sinyal pasti. Cek spread/news sebelum eksekusi.";

  if (event.type === "entry") {
    lines.push(`✅ ENTRY TERISI — ${head}`);
    lines.push(
      `• Limit ${fmt(event.entry)} tersentuh, harga sekarang ${fmt(event.price)}.` +
        gapNote,
    );
    if (event.zone) lines.push(`• Zona: ${event.zone}`);
    lines.push(`• SL ${fmt(event.stopLoss)}`);
    for (const t of event.targets || []) {
      lines.push(`• ${t.label} ${fmt(t.price)} (RR 1:${t.rr.toFixed(2)})`);
    }
    lines.push(
      "• Saran: biarkan plan berjalan sesuai level. Jangan tambah posisi " +
        "tanpa konfirmasi baru, dan pastikan SL sudah terpasang.",
    );
  } else if (event.type === "tp") {
    const labels = event.hit.map((t) => t.label).join(" + ");
    const icon = event.final ? "🏆" : "🎯";
    lines.push(`${icon} ${labels} KENA — ${head}`);
    for (const t of event.hit) {
      lines.push(
        `• ${t.label} ${fmt(t.price)}${t.structLabel ? ` (${t.structLabel})` : ""} ` +
          `— RR terealisasi 1:${t.rr.toFixed(2)}`,
      );
    }
    lines.push(`• Entry ${fmt(event.entry)} • harga sekarang ${fmt(event.price)}.` + gapNote);
    if (event.remaining && event.remaining.length) {
      lines.push(
        "• Target tersisa: " +
          event.remaining.map((t) => `${t.label} ${fmt(t.price)}`).join(", "),
      );
      lines.push(
        event.hit.some((t) => t.label.includes("TP1"))
          ? "• Saran: pertimbangkan ambil parsial dan geser SL ke BE (entry), " +
              "sisakan posisi untuk target berikutnya."
          : "• Saran: amankan sebagian profit; sisanya biarkan menuju target " +
              "berikutnya dengan SL yang sudah diamankan.",
      );
    } else {
      lines.push("• Semua target plan tercapai. Plan selesai — jangan kejar harga sesudahnya.");
    }
  } else if (event.type === "sl" || event.type === "sl-after-tp1") {
    lines.push(
      event.type === "sl-after-tp1"
        ? `🛑 SL/BE KENA — ${head}`
        : `🛑 SL KENA — ${head}`,
    );
    lines.push(
      `• Entry ${fmt(event.entry)} • SL ${fmt(event.stopLoss)} • ` +
        `harga sekarang ${fmt(event.price)}.` + gapNote,
    );
    if (event.sameCandle) {
      lines.push(
        "• Entry/TP dan SL tersentuh dalam candle yang sama; bot mengambil " +
          "asumsi konservatif SL yang kena.",
      );
    }
    lines.push(
      event.type === "sl-after-tp1"
        ? "• TP1 sudah diamankan sebelumnya, sisa posisi selesai di SL/BE. " +
            "Plan ditutup, evaluasi lagi dari outlook berikutnya."
        : "• Plan selesai. Jangan revenge trade — tunggu outlook/zona baru " +
            "yang valid.",
    );
  } else if (event.type === "invalidated") {
    lines.push(`❌ PLAN BATAL SEBELUM ENTRY — ${head}`);
    lines.push(
      `• Harga menyentuh invalidasi ${fmt(event.stopLoss)} sebelum limit ` +
        `${fmt(event.entry)} terisi. Harga sekarang ${fmt(event.price)}.` + gapNote,
    );
    lines.push(
      "• Zona dianggap gagal. Jangan kejar harga; tunggu struktur dan " +
        "outlook baru.",
    );
  } else if (event.type === "expired" || event.type === "expired-open") {
    lines.push(`⌛ PLAN KEDALUWARSA — ${head}`);
    lines.push(
      event.type === "expired"
        ? `• Limit ${fmt(event.entry)} tidak terisi sampai masa berlaku plan ` +
            `habis. Harga sekarang ${fmt(event.price)}.`
        : `• Masa pantau plan habis saat posisi masih terbuka ` +
            `(entry ${fmt(event.entry)}, harga ${fmt(event.price)}). ` +
            "Bot berhenti memantau plan ini.",
    );
    lines.push("• Kirim /outlook lagi untuk plan dan alert yang fresh.");
  } else {
    lines.push(`🔔 Update plan — ${head}`);
    lines.push(`• Harga sekarang ${fmt(event.price)}.`);
  }
  return lines.join("\n") + disclaimer;
}


// ---------------------------------------------------------------------------
// Jurnal backtest otomatis (masa uji coba)
// Plan yang selesai dicatat sekali ke key "journal" di Durable Object yang
// sama (maks JOURNAL_CAP record terakhir). Penulisan jurnal terjadi dalam
// operasi Durable Object yang sama dengan penghapusan plan, dan tiap record
// punya id unik (plan + issuedAt) supaya cron/save yang terulang tidak
// menggandakan catatan.
//
// Asumsi RR terealisasi (sederhana & jujur, bukan eksekusi broker):
// - Selesai di TP final: RR target tertinggi yang kena.
// - SL sebelum TP1: -1R. SL/BE sesudah TP1: 0R (parsial TP1 dianggap
//   menutup risiko sisa posisi; tidak dihitung sebagai profit tambahan).
// - Batal sebelum entry / kedaluwarsa sebelum entry / diganti outlook baru:
//   0R (tidak ada posisi, atau hasil belum tuntas saat diganti).
// - Kedaluwarsa saat posisi terbuka: RR target tertinggi yang sudah kena
//   (0R bila belum ada TP), karena pemantauan berhenti di titik itu.
// ---------------------------------------------------------------------------

const JOURNAL_CAP = 500;

function highestTpKey(plan) {
  for (const key of ["runner", "tp3", "tp2", "tp1"]) {
    if (plan.flags && plan.flags[key]) return key;
  }
  return null;
}

function rrOfLevel(plan, price) {
  const risk = Math.abs(plan.entry - plan.stopLoss);
  if (!risk || price === null || price === undefined) return null;
  return Math.abs(price - plan.entry) / risk;
}

// Bangun record jurnal dari plan yang selesai. outcome salah satu:
// TP1/TP2/TP3/RUNNER/SL/SL_BE/INVALIDATED/EXPIRED/REPLACED.
export function journalRecord(plan, outcome, closedAt = Date.now()) {
  const highest = highestTpKey(plan);
  const filled = Boolean(plan.flags && plan.flags.entry);
  let realizedRr = 0;
  if (["TP1", "TP2", "TP3", "RUNNER"].includes(outcome)) {
    realizedRr = rrOfLevel(plan, plan[outcome.toLowerCase()]) ?? 0;
  } else if (outcome === "SL") {
    realizedRr = -1;
  } else if (outcome === "EXPIRED" && filled && highest) {
    realizedRr = rrOfLevel(plan, plan[highest]) ?? 0;
  }
  // SL_BE / INVALIDATED / EXPIRED belum terisi / REPLACED: 0R (lihat asumsi).
  return {
    id: `${plan.id}:${plan.issuedAt}`,
    chatId: String(plan.chatId),
    issuedAt: plan.issuedAt,
    closedAt,
    style: plan.style,
    direction: plan.direction,
    entry: plan.entry,
    stopLoss: plan.stopLoss,
    tp1: plan.tp1 ?? null,
    tp2: plan.tp2 ?? null,
    tp3: plan.tp3 ?? null,
    runner: plan.runner ?? null,
    grade: plan.grade ?? null,
    counterTrend: Boolean(plan.counterTrend),
    filled,
    outcome,
    highestTp: highest ? highest.toUpperCase() : null,
    realizedRr: Math.round(realizedRr * 100) / 100,
    durationMs: Math.max(0, closedAt - plan.issuedAt),
    gap: Boolean(plan.gap),
  };
}

// Tentukan outcome jurnal dari event penutup evaluatePlan.
function outcomeFromEvents(plan, events) {
  for (const event of events) {
    if (event.type === "tp" && event.final) {
      const highest = highestTpKey(plan);
      return highest ? highest.toUpperCase() : "TP1";
    }
    if (event.type === "sl") return "SL";
    if (event.type === "sl-after-tp1") return "SL_BE";
    if (event.type === "invalidated") return "INVALIDATED";
    if (event.type === "expired" || event.type === "expired-open") {
      return "EXPIRED";
    }
  }
  return null;
}

function appendJournal(journal, record) {
  if (journal.some((r) => r.id === record.id)) return journal; // tepat sekali
  return [...journal, record].slice(-JOURNAL_CAP);
}

export function summarizeJournal(records) {
  const summarize = (list) => {
    const filledList = list.filter((r) => r.filled);
    const wins = filledList.filter((r) => r.highestTp);
    const reached = (key) => list.filter((r) => {
      const order = ["TP1", "TP2", "TP3", "RUNNER"];
      return r.highestTp && order.indexOf(r.highestTp) >= order.indexOf(key);
    }).length;
    const totalR = filledList.reduce((sum, r) => sum + r.realizedRr, 0);
    const rrList = filledList.map((r) => r.realizedRr);
    return {
      total: list.length,
      filled: filledList.length,
      winrate: filledList.length ? wins.length / filledList.length : null,
      tp1: reached("TP1"),
      tp2: reached("TP2"),
      tp3: reached("TP3"),
      runner: reached("RUNNER"),
      sl: list.filter((r) => r.outcome === "SL").length,
      slBe: list.filter((r) => r.outcome === "SL_BE").length,
      invalidated: list.filter((r) => r.outcome === "INVALIDATED").length,
      expired: list.filter((r) => r.outcome === "EXPIRED").length,
      replaced: list.filter((r) => r.outcome === "REPLACED").length,
      totalR: Math.round(totalR * 100) / 100,
      avgRr: filledList.length
        ? Math.round((totalR / filledList.length) * 100) / 100
        : null,
      best: rrList.length ? Math.max(...rrList) : null,
      worst: rrList.length ? Math.min(...rrList) : null,
    };
  };
  const byStyle = {};
  for (const styleKey of Object.keys(STYLES)) {
    byStyle[styleKey] = summarize(records.filter((r) => r.style === styleKey));
  }
  return { overall: summarize(records), byStyle };
}

function fmtR(value) {
  if (value === null || value === undefined) return "-";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}R`;
}

function journalStatsLine(label, stats) {
  if (!stats.total) return `${label}: belum ada plan selesai`;
  const winrate = stats.winrate === null
    ? "-"
    : `${Math.round(stats.winrate * 100)}%`;
  return (
    `${label}: ${stats.total} plan • terisi ${stats.filled} • ` +
    `winrate ${winrate} (TP1+ dari yang terisi)\n` +
    `  TP1 ${stats.tp1} • TP2 ${stats.tp2} • TP3 ${stats.tp3}` +
    (stats.runner ? ` • Runner ${stats.runner}` : "") +
    ` • SL ${stats.sl}` +
    (stats.slBe ? ` • SL/BE ${stats.slBe}` : "") +
    ` • batal ${stats.invalidated} • kedaluwarsa ${stats.expired}` +
    (stats.replaced ? ` • diganti ${stats.replaced}` : "") + "\n" +
    `  Total ${fmtR(stats.totalR)} • rata-rata ${fmtR(stats.avgRr)}/plan terisi` +
    ` • terbaik ${fmtR(stats.best)} • terburuk ${fmtR(stats.worst)}`
  );
}

export function formatJournal(records) {
  if (!records.length) {
    return "📓 Jurnal backtest masih kosong.\n" +
      "Masa uji coba belum ada plan yang selesai. Plan valid dari " +
      "/outlook saat market buka akan dipantau, dan hasilnya (TP/SL/" +
      "batal/kedaluwarsa) otomatis tercatat di sini.";
  }
  const { overall, byStyle } = summarizeJournal(records);
  const lines = [
    "📓 Jurnal backtest Social UFO (masa uji coba)",
    journalStatsLine("🌐 Semua gaya", overall),
  ];
  for (const styleKey of Object.keys(STYLES)) {
    const cfg = STYLES[styleKey];
    lines.push(journalStatsLine(`${cfg.icon} ${cfg.label}`, byStyle[styleKey]));
  }
  lines.push("", "5 hasil terakhir:");
  for (const r of records.slice(-5).reverse()) {
    const cfg = STYLES[r.style] || { label: String(r.style).toUpperCase(), icon: "•" };
    lines.push(
      `• ${fmtWita(r.closedAt, true)} WITA ${cfg.icon} ${cfg.label} ` +
        `${r.direction} entry ${fmt(r.entry)} → ${r.outcome}` +
        (r.filled ? ` (${fmtR(r.realizedRr)})` : " (tidak terisi)") +
        (r.gap ? " • gap" : ""),
    );
  }
  lines.push(
    "",
    "Catatan hitungan: winrate = plan terisi yang mencapai minimal TP1. " +
      "RR terealisasi sederhana: selesai di TP = RR target tertinggi, " +
      "SL sebelum TP1 = -1R, SL/BE sesudah TP1 = 0R, batal/kedaluwarsa " +
      "sebelum entry/diganti outlook baru = 0R. Ini catatan level teknikal, " +
      "bukan hasil eksekusi broker (spread/slippage tidak dihitung).",
  );
  return lines.join("\n");
}

// Durable Object penyimpan plan. Satu instance global; storage SQLite
// (state.storage) persisten melewati redeploy, jadi alert tidak berulang.
export class PlanTracker {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async loadState() {
    const [plans, journal] = await Promise.all([
      this.state.storage.get("plans"),
      this.state.storage.get("journal"),
    ]);
    return { plans: plans || {}, journal: journal || [] };
  }

  // Plan + jurnal ditulis dalam satu put supaya plan yang selesai tidak
  // pernah terhapus tanpa tercatat, atau tercatat dua kali.
  async saveState(plans, journal) {
    await this.state.storage.put({ plans, journal });
  }

  async fetch(request) {
    // Serialisasi request supaya cron dan outlook bersamaan tidak saling
    // menimpa state (tepat-sekali untuk alert + jurnal).
    if (typeof this.state.blockConcurrencyWhile === "function") {
      return this.state.blockConcurrencyWhile(() => this.handle(request));
    }
    return this.handle(request);
  }

  async handle(request) {
    const url = new URL(request.url);
    const body = request.method === "POST"
      ? await request.json().catch(() => ({}))
      : {};
    let { plans, journal } = await this.loadState();

    if (url.pathname === "/save") {
      const chatId = String(body.chatId);
      const nowMs = body.nowMs || Date.now();
      for (const styleKey of body.replaceStyles || []) {
        const old = plans[`${chatId}:${styleKey}`];
        if (old) {
          // Plan lama belum selesai tapi diganti outlook baru (atau gaya
          // itu sekarang NO TRADE): catat ke jurnal sebagai REPLACED.
          journal = appendJournal(journal, journalRecord(old, "REPLACED", nowMs));
          delete plans[`${chatId}:${styleKey}`];
        }
      }
      for (const plan of body.plans || []) plans[plan.id] = plan;
      await this.saveState(plans, journal);
      return jsonResponse(200, { ok: true, saved: (body.plans || []).length });
    }
    if (url.pathname === "/journal") {
      const chatId = url.searchParams.get("chatId");
      const records = journal.filter(
        (r) => !chatId || r.chatId === String(chatId),
      );
      return jsonResponse(200, { ok: true, records });
    }
    if (url.pathname === "/list") {
      const chatId = url.searchParams.get("chatId");
      const list = Object.values(plans)
        .filter((p) => !chatId || p.chatId === String(chatId))
        .sort((a, b) => a.issuedAt - b.issuedAt);
      return jsonResponse(200, { ok: true, plans: list });
    }
    if (url.pathname === "/stop") {
      const chatId = String(body.chatId);
      let removed = 0;
      for (const id of Object.keys(plans)) {
        if (plans[id].chatId === chatId) {
          delete plans[id];
          removed++;
        }
      }
      await this.saveState(plans, journal);
      return jsonResponse(200, { ok: true, removed });
    }
    if (url.pathname === "/count") {
      return jsonResponse(200, { ok: true, count: Object.keys(plans).length });
    }
    if (url.pathname === "/check") {
      const alerts = [];
      const nowMs = body.nowMs || Date.now();
      let journaled = 0;
      for (const plan of Object.values(plans)) {
        const { plan: updated, events, done } = evaluatePlan(
          plan, body.snapshot, nowMs,
        );
        updated.gap = Boolean(plan.gap || events.some((e) => e.gap));
        for (const event of events) {
          alerts.push({ chatId: plan.chatId, text: formatAlert(event), event });
        }
        if (done) {
          const outcome = outcomeFromEvents(updated, events);
          if (outcome) {
            const before = journal.length;
            journal = appendJournal(
              journal, journalRecord(updated, outcome, nowMs),
            );
            if (journal.length > before) journaled++;
          }
          delete plans[plan.id];
        } else {
          plans[plan.id] = updated;
        }
      }
      await this.saveState(plans, journal);
      return jsonResponse(200, {
        ok: true, alerts, active: Object.keys(plans).length, journaled,
      });
    }
    return jsonResponse(404, { ok: false, error: "not found" });
  }
}

function trackerStub(env) {
  const ns = env.PLAN_TRACKER;
  if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") {
    return null;
  }
  return ns.get(ns.idFromName("socialufo-plan-tracker"));
}

async function trackerCall(env, path, payload = null) {
  const stub = trackerStub(env);
  if (!stub) return null;
  const res = await stub.fetch(`https://plan-tracker${path}`, payload === null
    ? { method: "GET" }
    : {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) {
    throw new Error(`PlanTracker ${path} gagal: ${JSON.stringify(body)}`);
  }
  return body;
}

// Dipanggil Cron Trigger tiap menit. Tanpa plan aktif langsung keluar
// (tidak fetch harga). Data basi/weekend: tidak ada alert.
export async function runAlertCheck(env, nowMs = Date.now(), snapshotOverride = null) {
  if (!trackerStub(env)) return { disabled: true, active: 0, alerts: 0 };
  const { count } = await trackerCall(env, "/count");
  if (!count) return { active: 0, alerts: 0 };
  let snapshot = snapshotOverride;
  if (!snapshot) {
    try {
      snapshot = await fetchLatestPrice(env, nowMs);
    } catch (err) {
      console.error("Gagal mengambil harga untuk alert", err);
      return { active: count, alerts: 0, error: String(err.message || err) };
    }
  }
  if (snapshot.stale) return { active: count, alerts: 0, stale: true };
  const result = await trackerCall(env, "/check", { snapshot, nowMs });
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  let sent = 0;
  for (const alert of result.alerts) {
    try {
      await sendMessage(token, alert.chatId, alert.text, menuKeyboard());
      sent++;
    } catch (err) {
      console.error("Gagal mengirim alert ke grup", err);
    }
  }
  return { active: result.active, alerts: sent };
}

function formatAlertsList(plans) {
  if (!plans.length) {
    return "🔔 Tidak ada plan yang sedang dipantau.\n" +
      "Kirim /outlook — plan valid akan otomatis dipantau alert entry/TP/SL-nya.";
  }
  const stateLabel = {
    pending: "menunggu entry terisi",
    filled: "entry terisi, menuju TP1",
    tp1: "TP1 kena, menuju target berikutnya",
    tp2: "TP2 kena, menuju target berikutnya",
    tp3: "TP3 kena, menuju runner",
  };
  const lines = ["🔔 Plan yang sedang dipantau:"];
  for (const plan of plans) {
    const cfg = STYLES[plan.style];
    const targets = planTargets(plan)
      .map((t) => `${t.label} ${fmt(t.price)}`)
      .join(" • ");
    lines.push(
      `${cfg.icon} ${cfg.label} ${plan.direction === "BUY" ? "🟢" : "🔴"} ` +
        `${plan.direction} — ${stateLabel[plan.state] || plan.state}`,
    );
    lines.push(
      `  Limit ${fmt(plan.entry)} • SL ${fmt(plan.stopLoss)} • ${targets}`,
    );
    lines.push(
      `  Berlaku sampai ${fmtWita(plan.expiresAt, true)} WITA` +
        (plan.zone ? ` • ${plan.zone}` : ""),
    );
  }
  lines.push("Ketik /stopalerts untuk berhenti memantau semua plan.");
  return lines.join("\n");
}

async function sendAlertsList(env, chatId) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!trackerStub(env)) {
    await sendMessage(
      token, chatId,
      "🔔 Alert otomatis belum aktif di hosting ini (penyimpanan plan " +
        "belum tersedia). Deploy lewat Wrangler/Workers Builds supaya " +
        "binding PLAN_TRACKER + cron terpasang.",
      menuKeyboard(),
    );
    return;
  }
  try {
    const { plans } = await trackerCall(
      env, `/list?chatId=${encodeURIComponent(chatId)}`,
    );
    await sendMessage(token, chatId, formatAlertsList(plans), menuKeyboard());
  } catch (err) {
    console.error("Gagal membaca daftar alert", err);
    await sendMessage(token, chatId, "Maaf, daftar plan lagi tidak bisa dibaca. Coba lagi ya.", menuKeyboard());
  }
}

async function sendJournal(env, chatId) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!trackerStub(env)) {
    await sendMessage(
      token, chatId,
      "📓 Jurnal backtest belum aktif di hosting ini (penyimpanan plan " +
        "belum tersedia). Deploy lewat Wrangler/Workers Builds supaya " +
        "binding PLAN_TRACKER + cron terpasang.",
      menuKeyboard(),
    );
    return;
  }
  try {
    const { records } = await trackerCall(
      env, `/journal?chatId=${encodeURIComponent(chatId)}`,
    );
    await sendMessage(token, chatId, formatJournal(records), menuKeyboard());
  } catch (err) {
    console.error("Gagal membaca jurnal backtest", err);
    await sendMessage(token, chatId, "Maaf, jurnal lagi tidak bisa dibaca. Coba lagi ya.", menuKeyboard());
  }
}

async function stopAlerts(env, chatId) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!trackerStub(env)) {
    await sendMessage(token, chatId, "🔕 Alert otomatis memang belum aktif di hosting ini.", menuKeyboard());
    return;
  }
  try {
    const { removed } = await trackerCall(env, "/stop", { chatId: String(chatId) });
    await sendMessage(
      token, chatId,
      removed
        ? `🔕 Pemantauan dihentikan untuk ${removed} plan. ` +
            "Kirim /outlook lagi kalau mau alert aktif kembali."
        : "🔕 Tidak ada plan yang sedang dipantau.",
      menuKeyboard(),
    );
  } catch (err) {
    console.error("Gagal menghentikan alert", err);
    await sendMessage(token, chatId, "Maaf, pemantauan lagi tidak bisa dihentikan. Coba lagi ya.", menuKeyboard());
  }
}

async function sendOutlook(env, chatId, styleFilter = null) {
  const token = env.TELEGRAM_BOT_TOKEN;
  await sendMessage(token, chatId, "Sebentar, aku ambil data XAUUSD dan analisis dulu… 📈");
  try {
    const { candles, source, quote } = await fetchAll(env);
    const result = analyze(candles, source, quote);
    const tracked = trackablePlans(result, chatId, styleFilter, result.now);
    let alertStatus = tracked.status;
    if (!result.marketClosed) {
      if (!trackerStub(env)) {
        alertStatus = tracked.plans.length ? "unavailable" : "none";
      } else {
        try {
          // Outlook terbaru mengganti plan gaya yang sama (termasuk
          // membatalkan plan lama bila gaya itu sekarang NO TRADE).
          await trackerCall(env, "/save", {
            chatId: String(chatId),
            replaceStyles: tracked.replaceStyles,
            plans: tracked.plans,
            nowMs: result.now,
          });
        } catch (err) {
          console.error("Gagal menyimpan plan untuk alert", err);
          alertStatus = tracked.plans.length ? "unavailable" : "none";
        }
      }
    }
    await sendMessage(
      token, chatId,
      formatOutlook(result, styleFilter, { alertStatus }),
      menuKeyboard(),
    );
  } catch (err) {
    console.error("Gagal membuat outlook XAUUSD", err);
    await sendMessage(
      token,
      chatId,
      "Maaf, data XAUUSD lagi tidak bisa diambil. Coba lagi beberapa menit ya.",
      menuKeyboard(),
    );
  }
}

export async function handleUpdate(update, env) {
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN belum diisi");

  const callback = update.callback_query;
  if (callback) {
    const chatId = callback.message?.chat?.id;
    const data = String(callback.data || "");
    const style = data.startsWith("style:") ? data.slice(6) : null;
    // Hanya tombol dari menu bot ini yang diproses; callback lain diam saja.
    const knownCallback =
      data === "outlook" || data === "about" || data === "help" ||
      data === "ping" || data === "alerts" || data === "journal" ||
      (style !== null && Boolean(STYLES[style]));
    // Hentikan animasi loading di tombol Telegram.
    try {
      await telegramCall(token, "answerCallbackQuery", { callback_query_id: callback.id });
    } catch (err) {
      console.error("Gagal menjawab callback query", err);
    }
    if (!knownCallback) return;
    if (chatId !== undefined && chatId !== null) {
      if (!isAllowedChat(chatId, env)) {
        await sendMessage(token, chatId, GROUP_ONLY_TEXT);
      } else if (data === "outlook") {
        await sendOutlook(env, chatId);
      } else if (style !== null) {
        await sendOutlook(env, chatId, style);
      } else if (data === "alerts") {
        await sendAlertsList(env, chatId);
      } else if (data === "journal") {
        await sendJournal(env, chatId);
      } else {
        const built = buildCallbackReply(data);
        if (built) await sendMessage(token, chatId, built[0], built[1]);
      }
    }
    return;
  }

  // Hanya pesan teks baru berisi perintah bot ini yang diproses. Pesan
  // hasil edit, teks biasa, stiker/foto (termasuk caption perintah), dan
  // pesan layanan (member bergabung, pin, dll.) diabaikan diam-diam
  // supaya bot tidak spam saat member ngobrol biasa.
  const message = update.message;
  if (!message || typeof message.text !== "string") return;
  const chatId = message.chat?.id;
  if (chatId === undefined || chatId === null) return;
  const parsed = parseBotCommand(message.text, env);
  if (!parsed) return;
  const { command } = parsed;
  const sender = message.from || {};
  // /id tetap jalan di mana saja (hanya menampilkan ID chat itu sendiri,
  // supaya admin bisa verifikasi ID grup). Selain itu khusus grup Social UFO.
  if (!isAllowedChat(chatId, env) && command !== "/id") {
    await sendMessage(token, chatId, GROUP_ONLY_TEXT);
    return;
  }
  const styleCommands = {
    "/scalping": "scalping", "/intraday": "intraday", "/swing": "swing",
  };
  if (command === "/outlook" || command === "/xau" || command === "/gold") {
    await sendOutlook(env, chatId);
    return;
  }
  if (styleCommands[command]) {
    await sendOutlook(env, chatId, styleCommands[command]);
    return;
  }
  if (command === "/alerts") {
    await sendAlertsList(env, chatId);
    return;
  }
  if (command === "/stopalerts") {
    await stopAlerts(env, chatId);
    return;
  }
  if (command === "/journal") {
    await sendJournal(env, chatId);
    return;
  }
  const built = buildReply(
    message.text,
    sender.first_name || "teman",
    sender.id ?? null,
    chatId,
    env,
  );
  if (built) await sendMessage(token, chatId, built[0], built[1]);
}

// ---------------------------------------------------------------------------
// Route Worker: GET / , POST /webhook , GET+POST /setup
// ---------------------------------------------------------------------------

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setupPage(status, message) {
  const html = `<!doctype html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Setup Webhook Socialufo XAU Bot</title></head>
<body style="font-family:sans-serif;max-width:480px;margin:40px auto;padding:0 16px">
<h2>Setup Webhook Bot XAU</h2>
<p>${escapeHtml(message)}</p>
<form method="post">
<label>WEBHOOK_SECRET<br>
<input type="password" name="secret" required style="width:100%;padding:10px">
</label><br><br>
<button type="submit" style="padding:10px 20px">Aktifkan Webhook</button>
</form>
</body></html>`;
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export default {
  // Cron Trigger tiap menit: cek plan aktif, kirim alert entry/TP/SL.
  async scheduled(event, env, ctx) {
    const work = runAlertCheck(
      env, (event && event.scheduledTime) || Date.now(),
    ).catch((err) => console.error("Gagal menjalankan cek alert", err));
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(work);
    } else {
      await work;
    }
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path === "/") {
      return jsonResponse(200, { ok: true, service: "socialufo-xau-outlook-bot" });
    }

    if (request.method === "POST" && path === "/webhook") {
      const provided = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      if (!secretEquals(provided, String(env.WEBHOOK_SECRET || "").trim())) {
        return jsonResponse(403, { ok: false, error: "secret tidak cocok" });
      }
      let update = {};
      try {
        update = await request.json();
      } catch {
        update = {};
      }
      // Proses di background supaya Telegram cepat dapat 200 dan tidak
      // mengulang update yang sama; error tercatat di log Worker.
      const work = handleUpdate(update, env).catch((err) =>
        console.error("Gagal memproses update", err),
      );
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(work);
      } else {
        await work;
      }
      return jsonResponse(200, { ok: true });
    }

    if (request.method === "GET" && path === "/setup") {
      return setupPage(
        200,
        "Masukkan WEBHOOK_SECRET yang kamu isi di environment variable " +
          "hosting, lalu tap Aktifkan Webhook.",
      );
    }

    if (request.method === "POST" && path === "/setup") {
      const expected = String(env.WEBHOOK_SECRET || "").trim();
      const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
      let provided = "";
      try {
        const form = await request.formData();
        provided = String(form.get("secret") || "");
      } catch {
        provided = "";
      }
      if (!expected || !token) {
        return setupPage(
          500,
          "Environment variable TELEGRAM_BOT_TOKEN / WEBHOOK_SECRET " +
            "belum lengkap di hosting.",
        );
      }
      if (!secretEquals(provided, expected)) {
        return setupPage(403, "Secret tidak cocok. Coba lagi ya.");
      }
      try {
        await telegramCall(token, "setWebhook", {
          url: `https://${url.host}/webhook`,
          secret_token: expected,
          allowed_updates: ["message", "callback_query"],
          drop_pending_updates: true,
        });
      } catch (err) {
        return setupPage(500, `Gagal setWebhook: ${err.message || err}`);
      }
      return setupPage(
        200,
        "Webhook aktif! Sekarang buka bot kamu di Telegram, kirim /start " +
          "lalu /outlook.",
      );
    }

    return jsonResponse(404, { ok: false, error: "not found" });
  },
};
