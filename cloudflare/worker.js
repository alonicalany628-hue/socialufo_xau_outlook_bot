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
//
// Route: GET / (health), POST /webhook, GET+POST /setup.
// Jangan tulis token/secret langsung di kode ini.

const MIN_RR = 2.0;
const TIMEFRAMES = { M15: ["15m", 192], H1: ["1h", 168], H4: ["4h", 180], D1: ["1d", 120] };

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

const TWELVE_INTERVAL = { "15m": "15min", "1h": "1h", "4h": "4h", "1d": "1day" };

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
  const validTargets = targets
    .filter((t) => (buy ? t > entry : t < entry))
    .sort((a, b) => (buy ? a - b : b - a));
  const rr = (target) =>
    target === null || target === undefined ? null : Math.abs(target - entry) / risk;
  const tp2Candidates = validTargets.filter((t) => rr(t) >= MIN_RR);
  const tp1Candidates = validTargets.filter((t) => rr(t) >= 1.0);
  const oneR = buy ? entry + risk : entry - risk;
  const tp1 = tp1Candidates.length ? tp1Candidates[0] : oneR;
  const neededTp2 = buy ? entry + MIN_RR * risk : entry - MIN_RR * risk;
  const tp2 = tp2Candidates.length ? tp2Candidates[0] : neededTp2;
  const tp3 = tp2Candidates.length > 1 ? tp2Candidates[1] : null;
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
  const limitEntry = buy
    ? entryZone.low + 0.25 * zoneWidth
    : entryZone.low + 0.75 * zoneWidth;
  const stopLoss = buy ? entryZone.low - buffer : entryZone.high + buffer;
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
        ? ` dan di area ${buy ? "Premium" : "Discount"}, jadi entry sekarang ` +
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
    limitOption,
    marketOption,
    midpoint,
    price,
    inZone,
    zonePositionPct,
    recommendation,
    confluence,
  };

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
  for (const tf of ["M15", "H1", "H4", "D1"]) structures[tf] = structure(candlesByTf[tf]);
  const atrH1 = atr(h1);
  const atrM15 = atr(m15);

  const zones = [];
  for (const tf of ["H4", "H1", "M15"]) {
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

  // Target likuiditas.
  const tolerance = Math.max(0.1 * atrH1, 0.5);
  let buyTargets = [];
  let sellTargets = [];
  for (const tf of ["H4", "H1", "M15"]) {
    const swings = structures[tf].swings;
    buyTargets.push(...swings.filter((s) => s.kind === "high").map((s) => s.price));
    sellTargets.push(...swings.filter((s) => s.kind === "low").map((s) => s.price));
    buyTargets.push(...equalLevels(swings, "high", tolerance));
    sellTargets.push(...equalLevels(swings, "low", tolerance));
  }
  if (d1.length >= 2) {
    buyTargets.push(d1.at(-2).high); // PDH
    sellTargets.push(d1.at(-2).low); // PDL
  }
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
  buyTargets = cluster(buyTargets.filter((t) => t > price), false);
  sellTargets = cluster(sellTargets.filter((t) => t < price), true);

  // Equal highs/lows (EQH/EQL) terdekat untuk ditampilkan sebagai likuiditas.
  const eqHighsAll = [];
  const eqLowsAll = [];
  for (const tf of ["H4", "H1", "M15"]) {
    eqHighsAll.push(...equalLevels(structures[tf].swings, "high", tolerance));
    eqLowsAll.push(...equalLevels(structures[tf].swings, "low", tolerance));
  }
  const equalHighs = cluster(eqHighsAll.filter((t) => t > price), false).slice(0, 3);
  const equalLows = cluster(eqLowsAll.filter((t) => t < price), true).slice(0, 3);

  // Rencana utama mengikuti bias; bias lemah tetap diberi skenario kondisional.
  const buy = score >= 0;
  const direction = buy ? "BUY" : "SELL";
  const maxDistance = Math.max(2.5 * atrH1, 15.0);
  const entryZone = nearestZone(
    zones,
    buy ? ["demand", "bullish_fvg"] : ["supply", "bearish_fvg"],
    price,
    buy,
    maxDistance,
  );

  const confluence = [];
  if (structures.H4.trend === (buy ? "bullish" : "bearish")) {
    confluence.push("Struktur H4 searah bias");
  }
  if (structures.H1.trend === (buy ? "bullish" : "bearish")) {
    confluence.push("Struktur H1 searah bias");
  }
  if (sweep && sweep.direction === (buy ? "bullish" : "bearish")) {
    confluence.push("Liquidity sweep mendukung");
  }
  if (entryZone && (entryZone.kind === "demand" || entryZone.kind === "supply")) {
    confluence.push(`Order Block / zona SnD ${entryZone.timeframe}`);
  }
  if (entryZone && entryZone.kind.includes("fvg")) {
    confluence.push(`FVG ${entryZone.timeframe}`);
  }
  if (buy && !premium) confluence.push("Harga di area Discount");
  if (!buy && premium) confluence.push("Harga di area Premium");
  const zoneNow = killzone(nowMs);
  if (zoneNow.includes("killzone") && !zoneNow.includes("Di luar") && !marketClosed) {
    confluence.push(zoneNow);
  }

  let plan = null;
  if (entryZone) {
    const buffer = Math.max(0.35 * atrM15, 1.5);
    plan = buildTradePlan(
      direction,
      price,
      entryZone,
      buy ? buyTargets : sellTargets,
      buffer,
      confluence,
      { premium, marketClosed },
    );
    if (Math.abs(score) < 2 && plan.status !== "NO TRADE") {
      plan.status = "NO TRADE";
      plan.reason =
        "Bias belum cukup kuat (skor konfluensi rendah). " +
        "Level di bawah hanya skenario kondisional, tunggu struktur " +
        "H1/M15 searah dulu.";
    }
    if ((buy && premium) || (!buy && !premium)) {
      const area = premium ? "Premium" : "Discount";
      const ideal = buy ? "Discount" : "Premium";
      plan.reason +=
        ` Hati-hati: harga di area ${area}, ${direction} idealnya ` +
        `menunggu retrace ke area ${ideal}/equilibrium dulu.`;
    }
    if (marketClosed && plan.status !== "NO TRADE") {
      plan.status = "TUNGGU MARKET OPEN";
      plan.reason +=
        " Market sedang tutup, jadi ini rencana persiapan saja, bukan " +
        "instruksi entry — validasi ulang zona dan harga saat market " +
        "buka, waspada gap/spread di open, dan pending limit hanya " +
        "dipasang setelah revalidasi itu.";
    }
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
    plan,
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

export function formatOutlook(result) {
  const lines = [];
  lines.push("🛸 OUTLOOK XAUUSD — SMC + SnD + ICT");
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
  lines.push("📐 Struktur per timeframe:");
  for (const tf of ["D1", "H4", "H1", "M15"]) {
    const item = result.structures[tf];
    const event = item.event ? ` • ${item.event}` : "";
    lines.push(`• ${tf}: ${item.label}${event}`);
  }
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
    .slice(0, 2);
  const supply = fresh
    .filter((z) => z.kind === "supply" || z.kind === "bearish_fvg")
    .sort(byDistance)
    .slice(0, 2);
  if (demand.length || supply.length) {
    lines.push("");
    lines.push("🧱 Zona SnD / OB / FVG terdekat:");
    for (const zone of supply) lines.push(`• 🔴 ${zoneText(zone)}`);
    for (const zone of demand) lines.push(`• 🟢 ${zoneText(zone)}`);
  }

  lines.push("");
  const plan = result.plan;
  if (!plan) {
    lines.push("⛔ NO TRADE — belum ada zona entry fresh yang dekat.");
    lines.push("Tunggu harga masuk zona SnD/OB/FVG atau struktur baru terbentuk.");
  } else {
    const icon = plan.direction === "BUY" ? "🟢" : "🔴";
    const statusText =
      plan.status === "VALID" ? "VALID — TUNGGU KONFIRMASI M5/M15" : plan.status;
    lines.push(
      `${icon} TRADE PLAN ${plan.direction} — ${statusText} ` +
        `(Grade ${planGrade(plan)}, konfluensi ${plan.confluence.length})`,
    );
    lines.push(`• Zona entry: ${zoneText(plan.entryZone)}`);
    const buy = plan.direction === "BUY";
    const limit = plan.limitOption;
    const market = plan.marketOption;
    const rrLine = (label, target, rr, suffix = "") =>
      target === null || target === undefined
        ? null
        : `• ${label}: ${fmt(target)}  (RR 1:${rr.toFixed(2)}${suffix})`;
    const tpLines = (option, isLimit) => {
      const out = [];
      const tp1 = rrLine("TP1", option.tp1, option.rrTp1, ", parsial/BE");
      if (tp1) out.push(tp1);
      if (option.rrOk) {
        out.push(rrLine("TP2", option.tp2, option.rrTp2, " ✅ min 1:2"));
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
      const tp3 = rrLine("TP3", option.tp3, option.rrTp3);
      if (tp3) out.push(tp3);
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
      `• Risk: ${fmt(limit.risk)} poin = $${fmt(limit.risk)} per 0.01 lot`,
    );
    lines.push(...tpLines(limit, true));
    lines.push(
      "• Catatan fill: limit lebih dalam = harga & RR lebih baik, tapi " +
        "peluang terisi lebih kecil — bisa saja harga berbalik sebelum " +
        "menyentuh limit. Itu tradeoff-nya, bukan kegagalan plan.",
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
      `• Risk: ${fmt(market.risk)} poin = $${fmt(market.risk)} per 0.01 lot`,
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

  if (result.buyTargets.length || result.sellTargets.length) {
    lines.push("");
    lines.push("🎯 Likuiditas terdekat:");
    if (result.buyTargets.length) {
      lines.push("• Buy-side (atas): " + result.buyTargets.slice(0, 3).map(fmt).join(", "));
    }
    if (result.sellTargets.length) {
      lines.push("• Sell-side (bawah): " + result.sellTargets.slice(0, 3).map(fmt).join(", "));
    }
  }

  lines.push("");
  lines.push(
    "⚠️ Outlook teknikal, bukan sinyal pasti. Cek spread/news, " +
      "pakai lot sesuai risiko (ketik /lot), dan jangan entry tanpa konfirmasi.",
  );
  return lines.join("\n");
}

export async function getOutlookText(env) {
  const { candles, source, quote } = await fetchAll(env);
  return formatOutlook(analyze(candles, source, quote));
}

// ---------------------------------------------------------------------------
// Bot: perintah, menu, callback
// ---------------------------------------------------------------------------

function menuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "📈 Outlook XAUUSD", callback_data: "outlook" }],
      [
        { text: "ℹ️ Tentang", callback_data: "about" },
        { text: "❓ Bantuan", callback_data: "help" },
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
  "/outlook — outlook XAUUSD SMC + SnD + ICT (entry/SL/TP, RR min 1:2)\n" +
  "/lot <balance> <risiko%> <entry> <sl> — hitung lot XAUUSD\n" +
  "Contoh: /lot 1000 1 3577 3572";

const ABOUT_TEXT =
  "🛸 Socialufo Bot\n\n" +
  "Bot outlook XAUUSD berbasis SMC, Supply & Demand, dan ICT: " +
  "struktur multi-timeframe, likuiditas, FVG, order block, " +
  "premium/discount, killzone, plus rencana entry/SL/TP " +
  "dengan filter risk:reward minimal 1:2.\n\n" +
  "Ketik /outlook untuk analisis terbaru.";

export function buildReply(text, firstName = "teman", userId = null, chatId = null) {
  const clean = String(text || "").trim();
  // Di grup, perintah bisa berbentuk /start@NamaBot
  const firstToken = clean ? clean.split(/\s+/)[0] : "";
  const command = firstToken.split("@")[0].toLowerCase();
  const argument = clean ? clean.slice(firstToken.length).trim() : "";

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
  if (command === "/outlook" || command === "/xau" || command === "/gold") {
    return ["Sebentar, aku ambil data XAUUSD dan analisis dulu… 📈", null];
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
  if (command.startsWith("/")) {
    return ["Perintah itu belum aku kenal. Ketik /help ya.", null];
  }
  if (!clean) return ["Kirim /start untuk mulai ya.", menuKeyboard()];
  return [
    `Pesan kamu diterima: “${clean}”\n\n` +
      "Ketik /outlook untuk outlook XAUUSD terbaru, atau /menu untuk menu lain.",
    menuKeyboard(),
  ];
}

export function buildCallbackReply(data) {
  if (data === "about") return [ABOUT_TEXT, menuKeyboard()];
  if (data === "help") return [HELP_TEXT, menuKeyboard()];
  if (data === "ping") return ["Pong! 🏓 Bot aktif.", menuKeyboard()];
  return ["Menu tidak dikenal. Ketik /menu ya.", menuKeyboard()];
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

async function sendOutlook(env, chatId) {
  const token = env.TELEGRAM_BOT_TOKEN;
  await sendMessage(token, chatId, "Sebentar, aku ambil data XAUUSD dan analisis dulu… 📈");
  try {
    await sendMessage(token, chatId, await getOutlookText(env), menuKeyboard());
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
    // Hentikan animasi loading di tombol Telegram.
    try {
      await telegramCall(token, "answerCallbackQuery", { callback_query_id: callback.id });
    } catch (err) {
      console.error("Gagal menjawab callback query", err);
    }
    if (chatId !== undefined && chatId !== null) {
      if (callback.data === "outlook") {
        await sendOutlook(env, chatId);
      } else {
        const [reply, keyboard] = buildCallbackReply(callback.data || "");
        await sendMessage(token, chatId, reply, keyboard);
      }
    }
    return;
  }

  const message = update.message || update.edited_message;
  if (!message) return;
  const chatId = message.chat?.id;
  if (chatId === undefined || chatId === null) return;
  const sender = message.from || {};
  const text = String(message.text || "").trim();
  const command = text ? text.split(/\s+/)[0].split("@")[0].toLowerCase() : "";
  if (command === "/outlook" || command === "/xau" || command === "/gold") {
    await sendOutlook(env, chatId);
    return;
  }
  const [reply, keyboard] = buildReply(
    message.text || "",
    sender.first_name || "teman",
    sender.id ?? null,
    chatId,
  );
  await sendMessage(token, chatId, reply, keyboard);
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
          allowed_updates: ["message", "edited_message", "callback_query"],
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
