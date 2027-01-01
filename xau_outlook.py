#!/usr/bin/env python3
"""
Mesin outlook XAUUSD: SMC + Supply & Demand + ICT.

Yang dianalisis (multi-timeframe D1/H4/H1/M15):
- Market structure: swing, HH/HL/LH/LL, BOS, CHoCH/MSS
- Likuiditas: equal high/low, PDH/PDL, session high/low, liquidity sweep
- Displacement, Fair Value Gap (FVG), Order Block / zona Supply & Demand
- Premium vs Discount (equilibrium dealing range)
- Killzone ICT (Asia / London / New York, waktu New York)
- Trade plan entry/SL/TP hanya ditampilkan sebagai setup valid bila
  risk:reward ke TP utama minimal 1:2. Kalau tidak, statusnya NO TRADE.

Sumber data (env DATA_PROVIDER=auto|biquote|twelvedata|binance):
- auto: Twelve Data bila TWELVEDATA_API_KEY terisi, selain itu biquote
  (XAUUSD, tanpa API key), dan Binance PAXGUSDT sebagai fallback terakhir.
- PAXG adalah proxy emas token: strukturnya mirip, harganya bisa beda
  dari spot XAUUSD broker. Outlook selalu menyebut sumber datanya.

Ini alat bantu analisis teknikal, bukan jaminan hasil. Selalu cek harga
di broker dan kelola risiko sendiri.
"""

from __future__ import annotations

import json
import math
import os
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

MIN_RR = 2.0
WITA = ZoneInfo("Asia/Makassar")
NEW_YORK = ZoneInfo("America/New_York")


@dataclass
class Candle:
    time: datetime
    open: float
    high: float
    low: float
    close: float

    @property
    def body(self) -> float:
        return abs(self.close - self.open)

    @property
    def bullish(self) -> bool:
        return self.close > self.open

    @property
    def bearish(self) -> bool:
        return self.close < self.open


@dataclass
class Zone:
    kind: str  # "demand" | "supply" | "bullish_fvg" | "bearish_fvg"
    low: float
    high: float
    timeframe: str
    index: int = 0
    fresh: bool = True

    @property
    def mid(self) -> float:
        return (self.low + self.high) / 2


# --------------------------------------------------------------------------
# Ambil data
# --------------------------------------------------------------------------

_cache: dict[str, tuple[float, Any]] = {}


def _get_json(url: str, timeout: int = 20) -> Any:
    request = urllib.request.Request(
        url, headers={"User-Agent": "SocialufoBot/1.0", "Accept": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def _parse_time(value: Any) -> datetime:
    if isinstance(value, (int, float)):
        # epoch detik atau milidetik
        seconds = value / 1000 if value > 10_000_000_000 else value
        return datetime.fromtimestamp(seconds, tz=timezone.utc)
    text = str(value).strip().replace("Z", "+00:00")
    parsed = datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def fetch_biquote(interval: str, limit: int) -> list[Candle]:
    url = (
        "https://biquote.io/api/XAUUSD/ohlc?"
        + urllib.parse.urlencode({"interval": interval, "limit": limit})
    )
    data = _get_json(url)
    bars = data.get("bars", []) if isinstance(data, dict) else []
    candles = [
        Candle(
            time=_parse_time(b["openTime"]),
            open=float(b["open"]),
            high=float(b["high"]),
            low=float(b["low"]),
            close=float(b["close"]),
        )
        for b in bars
        if not b.get("isOpen")
    ]
    return sorted(candles, key=lambda c: c.time)


def fetch_biquote_quote() -> dict[str, Any]:
    data = _get_json("https://biquote.io/api/XAUUSD")
    return data if isinstance(data, dict) else {}


_TWELVE_INTERVAL = {"15m": "15min", "1h": "1h", "4h": "4h", "1d": "1day"}


def fetch_twelvedata(interval: str, limit: int, api_key: str) -> list[Candle]:
    params = {
        "symbol": "XAU/USD",
        "interval": _TWELVE_INTERVAL[interval],
        "outputsize": limit,
        "timezone": "UTC",
        "order": "ASC",
        "apikey": api_key,
    }
    url = "https://api.twelvedata.com/time_series?" + urllib.parse.urlencode(params)
    data = _get_json(url)
    if isinstance(data, dict) and data.get("status") == "error":
        raise RuntimeError(f"Twelve Data: {data.get('message', 'error')}")
    values = data.get("values", []) if isinstance(data, dict) else []
    candles = [
        Candle(
            time=_parse_time(v["datetime"]),
            open=float(v["open"]),
            high=float(v["high"]),
            low=float(v["low"]),
            close=float(v["close"]),
        )
        for v in values
    ]
    return sorted(candles, key=lambda c: c.time)


_BINANCE_INTERVAL = {"15m": "15m", "1h": "1h", "4h": "4h", "1d": "1d"}


def fetch_binance_paxg(interval: str, limit: int) -> list[Candle]:
    params = {
        "symbol": "PAXGUSDT",
        "interval": _BINANCE_INTERVAL[interval],
        "limit": min(limit, 1000),
    }
    url = "https://api.binance.com/api/v3/klines?" + urllib.parse.urlencode(params)
    rows = _get_json(url)
    candles = [
        Candle(
            time=_parse_time(r[0]),
            open=float(r[1]),
            high=float(r[2]),
            low=float(r[3]),
            close=float(r[4]),
        )
        for r in rows[:-1]  # buang candle yang masih berjalan
    ]
    return sorted(candles, key=lambda c: c.time)


TIMEFRAMES = {"M15": ("15m", 192), "H1": ("1h", 168), "H4": ("4h", 180), "D1": ("1d", 120)}


def fetch_all() -> tuple[dict[str, list[Candle]], str, dict[str, Any]]:
    """Ambil candle semua timeframe. Return (candles, nama sumber, quote)."""
    cache_key = "xau_all"
    cached = _cache.get(cache_key)
    if cached and time.time() - cached[0] < 45:
        return cached[1]

    provider = os.environ.get("DATA_PROVIDER", "auto").strip().lower()
    api_key = os.environ.get("TWELVEDATA_API_KEY", "").strip()
    offset = float(os.environ.get("XAU_PRICE_OFFSET", "0") or 0)

    attempts: list[tuple[str, Any]] = []
    if provider == "twelvedata" or (provider == "auto" and api_key):
        attempts.append(
            ("Twelve Data XAU/USD", lambda iv, n: fetch_twelvedata(iv, n, api_key))
        )
    if provider in ("auto", "biquote"):
        attempts.append(("biquote XAUUSD", fetch_biquote))
    if provider in ("auto", "binance"):
        attempts.append(("Binance PAXGUSDT (proxy emas)", fetch_binance_paxg))
    if not attempts:
        raise RuntimeError(f"DATA_PROVIDER tidak dikenal: {provider}")

    errors: list[str] = []
    for source, fetch in attempts:
        try:
            candles = {tf: fetch(iv, n) for tf, (iv, n) in TIMEFRAMES.items()}
            if any(len(v) < 40 for v in candles.values()):
                raise RuntimeError("data candle terlalu sedikit")
            quote: dict[str, Any] = {}
            if source.startswith("biquote"):
                try:
                    quote = fetch_biquote_quote()
                except Exception:
                    quote = {}
            if offset:
                for series in candles.values():
                    for c in series:
                        c.open += offset
                        c.high += offset
                        c.low += offset
                        c.close += offset
                source += f" + offset {offset:+.2f}"
            result = (candles, source, quote)
            _cache[cache_key] = (time.time(), result)
            return result
        except Exception as exc:  # coba sumber berikutnya
            errors.append(f"{source}: {exc}")
    raise RuntimeError("Semua sumber data gagal. " + " | ".join(errors))


# --------------------------------------------------------------------------
# Indikator struktur (SMC / ICT / SnD)
# --------------------------------------------------------------------------


def atr(candles: list[Candle], period: int = 14) -> float:
    if len(candles) < 2:
        return 0.0
    ranges = []
    for prev, cur in zip(candles, candles[1:]):
        ranges.append(
            max(cur.high - cur.low, abs(cur.high - prev.close), abs(cur.low - prev.close))
        )
    window = ranges[-period:]
    return sum(window) / len(window) if window else 0.0


@dataclass
class Swing:
    index: int
    price: float
    kind: str  # "high" | "low"
    time: datetime


def find_swings(candles: list[Candle], left: int = 2, right: int = 2) -> list[Swing]:
    swings: list[Swing] = []
    for i in range(left, len(candles) - right):
        window = candles[i - left : i + right + 1]
        if candles[i].high == max(c.high for c in window) and all(
            candles[i].high > c.high for j, c in enumerate(window) if j != left
        ):
            swings.append(Swing(i, candles[i].high, "high", candles[i].time))
        if candles[i].low == min(c.low for c in window) and all(
            candles[i].low < c.low for j, c in enumerate(window) if j != left
        ):
            swings.append(Swing(i, candles[i].low, "low", candles[i].time))
    return swings


def structure(candles: list[Candle]) -> dict[str, Any]:
    """Tentukan tren struktur + event BOS/CHoCH terakhir."""
    swings = find_swings(candles)
    highs = [s for s in swings if s.kind == "high"]
    lows = [s for s in swings if s.kind == "low"]
    trend = "range"
    label = "Range / belum jelas"
    if len(highs) >= 2 and len(lows) >= 2:
        hh = highs[-1].price > highs[-2].price
        hl = lows[-1].price > lows[-2].price
        lh = highs[-1].price < highs[-2].price
        ll = lows[-1].price < lows[-2].price
        if hh and hl:
            trend, label = "bullish", "Bullish (HH + HL)"
        elif lh and ll:
            trend, label = "bearish", "Bearish (LH + LL)"
        elif hh and ll:
            label = "Ekspansi (HH + LL)"
        elif lh and hl:
            label = "Kontraksi / range menyempit (LH + HL)"

    # Event break terakhir: close menembus swing high/low sebelumnya.
    event = None
    for i in range(max(1, len(candles) - 40), len(candles)):
        prior_highs = [s for s in highs if s.index < i - 2]
        prior_lows = [s for s in lows if s.index < i - 2]
        if prior_highs:
            level = prior_highs[-1].price
            if candles[i - 1].close <= level < candles[i].close:
                event = {"direction": "bullish", "level": level, "index": i}
        if prior_lows:
            level = prior_lows[-1].price
            if candles[i - 1].close >= level > candles[i].close:
                event = {"direction": "bearish", "level": level, "index": i}
    event_label = None
    if event:
        if trend == "range" or event["direction"] == trend:
            event_label = f"BOS {event['direction']} @ {event['level']:.2f}"
        else:
            event_label = f"CHoCH/MSS {event['direction']} @ {event['level']:.2f}"

    return {
        "trend": trend,
        "label": label,
        "event": event_label,
        "event_direction": event["direction"] if event else None,
        "last_high": highs[-1].price if highs else None,
        "last_low": lows[-1].price if lows else None,
        "swings": swings,
    }


def find_fvgs(candles: list[Candle], timeframe: str) -> list[Zone]:
    zones: list[Zone] = []
    for i in range(2, len(candles)):
        a, _, c = candles[i - 2], candles[i - 1], candles[i]
        if c.low > a.high:  # bullish FVG
            zone = Zone("bullish_fvg", a.high, c.low, timeframe, i)
            zone.fresh = all(x.low > zone.low for x in candles[i + 1 :])
            zones.append(zone)
        elif c.high < a.low:  # bearish FVG
            zone = Zone("bearish_fvg", c.high, a.low, timeframe, i)
            zone.fresh = all(x.high < zone.high for x in candles[i + 1 :])
            zones.append(zone)
    return zones


def find_order_blocks(candles: list[Candle], timeframe: str) -> list[Zone]:
    """Order Block / zona SnD: candle lawan terakhir sebelum displacement
    yang menembus swing (BOS)."""
    zones: list[Zone] = []
    swings = find_swings(candles)
    atr_value = atr(candles) or 1.0
    for i in range(5, len(candles)):
        candle = candles[i]
        displacement = candle.body >= 0.9 * atr_value
        if not displacement:
            continue
        prior_highs = [s.price for s in swings if s.kind == "high" and s.index < i - 1]
        prior_lows = [s.price for s in swings if s.kind == "low" and s.index < i - 1]
        if candle.bullish and prior_highs and candle.close > prior_highs[-1]:
            for j in range(i - 1, max(i - 6, -1), -1):
                if candles[j].bearish:
                    zone = Zone(
                        "demand", candles[j].low, candles[j].high, timeframe, j
                    )
                    zone.fresh = all(
                        x.close > zone.low for x in candles[j + 1 :]
                    )
                    zones.append(zone)
                    break
        elif candle.bearish and prior_lows and candle.close < prior_lows[-1]:
            for j in range(i - 1, max(i - 6, -1), -1):
                if candles[j].bullish:
                    zone = Zone(
                        "supply", candles[j].low, candles[j].high, timeframe, j
                    )
                    zone.fresh = all(
                        x.close < zone.high for x in candles[j + 1 :]
                    )
                    zones.append(zone)
                    break
    # Dedupe zona yang sama persis.
    unique: dict[tuple[str, float, float], Zone] = {}
    for zone in zones:
        unique[(zone.kind, round(zone.low, 2), round(zone.high, 2))] = zone
    return list(unique.values())


def equal_levels(swings: list[Swing], kind: str, tolerance: float) -> list[float]:
    prices = sorted(s.price for s in swings if s.kind == kind)
    levels: list[float] = []
    for price in prices:
        if any(abs(price - level) <= tolerance for level in levels):
            continue
        if sum(1 for p in prices if abs(p - price) <= tolerance) >= 2:
            levels.append(price)
    return levels


def liquidity_sweep(candles: list[Candle], lookback: int = 16) -> dict[str, Any] | None:
    """Sweep: wick menembus swing/equal level lalu close kembali ke dalam."""
    swings = find_swings(candles)
    tolerance = max(0.1 * atr(candles), 0.5)
    highs = equal_levels(swings, "high", tolerance) + [
        s.price for s in swings if s.kind == "high"
    ]
    lows = equal_levels(swings, "low", tolerance) + [
        s.price for s in swings if s.kind == "low"
    ]
    for i in range(len(candles) - 1, max(len(candles) - lookback - 1, 0), -1):
        candle = candles[i]
        for level in sorted(set(highs), reverse=True):
            if candle.high > level and candle.close < level:
                return {
                    "direction": "bearish",
                    "label": f"Sweep buy-side liquidity @ {level:.2f} lalu reject",
                    "level": level,
                    "index": i,
                }
        for level in sorted(set(lows)):
            if candle.low < level and candle.close > level:
                return {
                    "direction": "bullish",
                    "label": f"Sweep sell-side liquidity @ {level:.2f} lalu reclaim",
                    "level": level,
                    "index": i,
                }
    return None


def dealing_range(candles: list[Candle], lookback: int = 60) -> dict[str, float]:
    window = candles[-lookback:]
    high = max(c.high for c in window)
    low = min(c.low for c in window)
    return {"high": high, "low": low, "equilibrium": (high + low) / 2}


def killzone(now_utc: datetime) -> str:
    ny = now_utc.astimezone(NEW_YORK)
    hour = ny.hour + ny.minute / 60
    if 20 <= hour or hour < 0:
        return "Asia killzone"
    if 2 <= hour < 5:
        return "London killzone"
    if 7 <= hour < 10:
        return "New York killzone"
    if 10 <= hour < 12:
        return "London close"
    return "Di luar killzone utama"


# --------------------------------------------------------------------------
# Trade plan dengan filter RR minimal 1:2
# --------------------------------------------------------------------------


@dataclass
class TradePlan:
    direction: str  # "BUY" | "SELL"
    entry_zone: Zone
    entry: float
    stop_loss: float
    tp1: float
    tp2: float
    tp3: float | None
    risk: float
    rr_tp2: float
    status: str  # "VALID" | "TUNGGU RETEST" | "NO TRADE"
    reason: str = ""
    confluence: list[str] = field(default_factory=list)

    @property
    def grade(self) -> str:
        n = len(self.confluence)
        return "A" if n >= 5 else "B" if n >= 3 else "C"


def build_trade_plan(
    direction: str,
    price: float,
    entry_zone: Zone,
    targets: list[float],
    buffer: float,
    confluence: list[str] | None = None,
) -> TradePlan:
    """Entry di 50% zona (consequent encroachment), SL di luar zona + buffer.
    TP2 wajib target likuiditas dengan RR >= 1:2, kalau tidak ada -> NO TRADE."""
    buy = direction == "BUY"
    entry = entry_zone.mid
    # Harga sudah di dalam zona: entry pakai harga sekarang bila lebih baik.
    if entry_zone.low <= price <= entry_zone.high:
        entry = price
    stop_loss = entry_zone.low - buffer if buy else entry_zone.high + buffer
    risk = abs(entry - stop_loss)
    if risk <= 0:
        raise ValueError("Risk tidak valid")

    valid_targets = sorted(
        [t for t in targets if (t > entry if buy else t < entry)],
        reverse=not buy,
    )
    rr = lambda target: abs(target - entry) / risk  # noqa: E731

    tp2_candidates = [t for t in valid_targets if rr(t) >= MIN_RR]
    one_r = entry + risk if buy else entry - risk
    tp1_candidates = [t for t in valid_targets if rr(t) >= 1.0]
    tp1 = tp1_candidates[0] if tp1_candidates else one_r

    if not tp2_candidates:
        needed = entry + MIN_RR * risk if buy else entry - MIN_RR * risk
        return TradePlan(
            direction=direction,
            entry_zone=entry_zone,
            entry=entry,
            stop_loss=stop_loss,
            tp1=tp1,
            tp2=needed,
            tp3=None,
            risk=risk,
            rr_tp2=MIN_RR,
            status="NO TRADE",
            reason=(
                f"Tidak ada target likuiditas dengan RR 1:2 "
                f"(butuh TP minimal {needed:.2f}). Tunggu entry lebih dalam "
                f"atau target baru terbentuk."
            ),
            confluence=confluence or [],
        )

    tp2 = tp2_candidates[0]
    tp3 = tp2_candidates[1] if len(tp2_candidates) > 1 else None
    in_zone = entry_zone.low <= price <= entry_zone.high
    status = "VALID" if in_zone else "TUNGGU RETEST"
    reason = (
        "Harga berada di zona entry. Tunggu konfirmasi M5/M15 "
        "(sweep + CHoCH/displacement) sebelum eksekusi."
        if in_zone
        else "Pasang limit di zona entry, jangan kejar harga (chasing)."
    )
    return TradePlan(
        direction=direction,
        entry_zone=entry_zone,
        entry=entry,
        stop_loss=stop_loss,
        tp1=tp1,
        tp2=tp2,
        tp3=tp3,
        risk=risk,
        rr_tp2=rr(tp2),
        status=status,
        reason=reason,
        confluence=confluence or [],
    )


def lot_size(balance: float, risk_percent: float, entry: float, stop_loss: float) -> dict[str, float]:
    """Lot XAUUSD: 1 lot = 100 oz, gerak $1 = $100 per lot."""
    risk_usd = balance * risk_percent / 100
    distance = abs(entry - stop_loss)
    if distance <= 0:
        raise ValueError("Jarak entry ke SL harus > 0")
    raw_lot = risk_usd / (distance * 100)
    lot = math.floor(raw_lot * 100) / 100  # bulatkan ke bawah per 0.01
    return {"risk_usd": risk_usd, "distance": distance, "raw_lot": raw_lot, "lot": lot}


# --------------------------------------------------------------------------
# Analisis gabungan + format outlook
# --------------------------------------------------------------------------


def _nearest_zone(
    zones: list[Zone], kinds: tuple[str, ...], price: float, buy: bool, max_distance: float
) -> Zone | None:
    candidates = [z for z in zones if z.kind in kinds and z.fresh]
    if buy:
        candidates = [z for z in candidates if z.high <= price + max_distance and z.low < price + max_distance]
        candidates = [z for z in candidates if z.mid <= price + max_distance * 0.25]
        candidates.sort(key=lambda z: abs(price - z.mid))
    else:
        candidates = [z for z in candidates if z.mid >= price - max_distance * 0.25]
        candidates.sort(key=lambda z: abs(price - z.mid))
    for zone in candidates:
        if abs(price - zone.mid) <= max_distance:
            return zone
    return candidates[0] if candidates else None


def analyze(
    candles_by_tf: dict[str, list[Candle]],
    source: str,
    quote: dict[str, Any] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    now = now or datetime.now(timezone.utc)
    quote = quote or {}
    m15, h1, h4, d1 = (candles_by_tf[tf] for tf in ("M15", "H1", "H4", "D1"))
    price = float(quote.get("mid") or m15[-1].close)
    last_candle_time = m15[-1].time
    stale_minutes = (now - last_candle_time).total_seconds() / 60
    market_closed = (
        str(quote.get("marketState", "")).lower() == "closed" or stale_minutes > 90
    )

    structures = {tf: structure(candles_by_tf[tf]) for tf in ("M15", "H1", "H4", "D1")}
    atr_h1 = atr(h1)
    atr_m15 = atr(m15)

    zones: list[Zone] = []
    for tf in ("H4", "H1", "M15"):
        zones += find_order_blocks(candles_by_tf[tf], tf)
        zones += find_fvgs(candles_by_tf[tf], tf)

    sweep = liquidity_sweep(h1) or liquidity_sweep(m15)
    rng = dealing_range(h4)
    premium = price > rng["equilibrium"]
    position_pct = (
        (price - rng["low"]) / (rng["high"] - rng["low"]) * 100
        if rng["high"] > rng["low"]
        else 50.0
    )

    # Skor bias: HTF lebih berat.
    score = 0.0
    reasons: list[str] = []
    weights = {"D1": 1.5, "H4": 2.0, "H1": 1.5, "M15": 1.0}
    for tf, weight in weights.items():
        trend = structures[tf]["trend"]
        if trend == "bullish":
            score += weight
        elif trend == "bearish":
            score -= weight
    if sweep:
        score += 1.0 if sweep["direction"] == "bullish" else -1.0
        reasons.append(sweep["label"])
    for tf in ("H4", "H1"):
        event_dir = structures[tf]["event_direction"]
        if event_dir:
            score += 0.5 if event_dir == "bullish" else -0.5

    if score >= 2:
        bias = "BULLISH"
    elif score <= -2:
        bias = "BEARISH"
    elif score > 0:
        bias = "Bullish lemah"
    elif score < 0:
        bias = "Bearish lemah"
    else:
        bias = "Netral / range"

    # Target likuiditas.
    tolerance = max(0.1 * atr_h1, 0.5)
    buy_targets: list[float] = []
    sell_targets: list[float] = []
    for tf in ("H4", "H1", "M15"):
        swings = structures[tf]["swings"]
        buy_targets += [s.price for s in swings if s.kind == "high"]
        sell_targets += [s.price for s in swings if s.kind == "low"]
        buy_targets += equal_levels(swings, "high", tolerance)
        sell_targets += equal_levels(swings, "low", tolerance)
    if len(d1) >= 2:
        buy_targets.append(d1[-2].high)   # PDH
        sell_targets.append(d1[-2].low)   # PDL
    # Gabungkan target yang berdekatan supaya TP1/TP2/TP3 tidak menumpuk
    # di level yang praktis sama.
    min_gap = max(2.0, 0.15 * atr_h1)

    def cluster(targets: list[float], reverse: bool) -> list[float]:
        kept: list[float] = []
        for target in sorted({round(t, 2) for t in targets}, reverse=reverse):
            if all(abs(target - existing) >= min_gap for existing in kept):
                kept.append(target)
        return kept

    buy_targets = cluster([t for t in buy_targets if t > price], reverse=False)
    sell_targets = cluster([t for t in sell_targets if t < price], reverse=True)

    # Rencana utama mengikuti bias; bias lemah tetap diberi skenario kondisional.
    buy = score >= 0
    direction = "BUY" if buy else "SELL"
    max_distance = max(2.5 * atr_h1, 15.0)
    entry_zone = _nearest_zone(
        zones,
        ("demand", "bullish_fvg") if buy else ("supply", "bearish_fvg"),
        price,
        buy,
        max_distance,
    )

    confluence: list[str] = []
    if structures["H4"]["trend"] == ("bullish" if buy else "bearish"):
        confluence.append("Struktur H4 searah bias")
    if structures["H1"]["trend"] == ("bullish" if buy else "bearish"):
        confluence.append("Struktur H1 searah bias")
    if sweep and sweep["direction"] == ("bullish" if buy else "bearish"):
        confluence.append("Liquidity sweep mendukung")
    if entry_zone and entry_zone.kind in ("demand", "supply"):
        confluence.append(f"Order Block / zona SnD {entry_zone.timeframe}")
    if entry_zone and "fvg" in entry_zone.kind:
        confluence.append(f"FVG {entry_zone.timeframe}")
    if buy and not premium:
        confluence.append("Harga di area Discount")
    if not buy and premium:
        confluence.append("Harga di area Premium")
    zone_now = killzone(now)
    if "killzone" in zone_now and "Di luar" not in zone_now and not market_closed:
        confluence.append(zone_now)

    plan: TradePlan | None = None
    if entry_zone:
        buffer = max(0.35 * atr_m15, 1.5)
        plan = build_trade_plan(
            direction,
            price,
            entry_zone,
            buy_targets if buy else sell_targets,
            buffer,
            confluence,
        )
        if abs(score) < 2 and plan.status != "NO TRADE":
            plan.status = "NO TRADE"
            plan.reason = (
                "Bias belum cukup kuat (skor konfluensi rendah). "
                "Level di bawah hanya skenario kondisional, tunggu struktur "
                "H1/M15 searah dulu."
            )
        if (buy and premium) or (not buy and not premium):
            area = "Premium" if premium else "Discount"
            ideal = "Discount" if buy else "Premium"
            plan.reason += (
                f" Hati-hati: harga di area {area}, {direction} idealnya "
                f"menunggu retrace ke area {ideal}/equilibrium dulu."
            )
        if market_closed and plan.status != "NO TRADE":
            plan.status = "TUNGGU MARKET OPEN"
            plan.reason += (
                " Market sedang tutup, jadi ini rencana persiapan — "
                "validasi ulang zona dan harga saat market buka."
            )

    return {
        "price": price,
        "source": source,
        "now": now,
        "last_candle_time": last_candle_time,
        "market_closed": market_closed,
        "structures": structures,
        "atr_h1": atr_h1,
        "atr_m15": atr_m15,
        "zones": zones,
        "sweep": sweep,
        "range": rng,
        "premium": premium,
        "position_pct": position_pct,
        "score": score,
        "bias": bias,
        "buy_targets": buy_targets,
        "sell_targets": sell_targets,
        "plan": plan,
        "killzone": zone_now,
        "pdh": d1[-2].high if len(d1) >= 2 else None,
        "pdl": d1[-2].low if len(d1) >= 2 else None,
        "day_high": d1[-1].high,
        "day_low": d1[-1].low,
    }


def _fmt(value: float | None) -> str:
    return f"{value:,.2f}" if value is not None else "-"


def _zone_text(zone: Zone) -> str:
    names = {
        "demand": "Demand / Bullish OB",
        "supply": "Supply / Bearish OB",
        "bullish_fvg": "Bullish FVG",
        "bearish_fvg": "Bearish FVG",
    }
    return f"{names[zone.kind]} {zone.timeframe}: {_fmt(zone.low)} – {_fmt(zone.high)}"


def format_outlook(result: dict[str, Any]) -> str:
    now_wita = result["now"].astimezone(WITA)
    structures = result["structures"]
    plan: TradePlan | None = result["plan"]
    lines: list[str] = []
    lines.append("🛸 OUTLOOK XAUUSD — SMC + SnD + ICT")
    lines.append(
        f"🕐 {now_wita:%d %b %Y %H:%M} WITA • {result['killzone']}"
    )
    lines.append(f"💰 Harga: {_fmt(result['price'])}  |  Sumber: {result['source']}")
    if result["market_closed"]:
        lines.append(
            "⚠️ Market tampak tutup / data terakhir "
            f"{result['last_candle_time'].astimezone(WITA):%d %b %H:%M} WITA. "
            "Outlook ini untuk persiapan sesi berikutnya, cek gap saat open."
        )
    lines.append("")
    lines.append(f"🧭 Bias: {result['bias']} (skor {result['score']:+.1f})")
    for tf in ("D1", "H4", "H1", "M15"):
        item = structures[tf]
        event = f" • {item['event']}" if item["event"] else ""
        lines.append(f"• {tf}: {item['label']}{event}")
    rng = result["range"]
    area = "Premium" if result["premium"] else "Discount"
    lines.append(
        f"• Dealing range H4: {_fmt(rng['low'])} – {_fmt(rng['high'])} "
        f"(EQ {_fmt(rng['equilibrium'])}) → harga di {area} "
        f"({result['position_pct']:.0f}%)"
    )
    lines.append(
        f"• PDH {_fmt(result['pdh'])} | PDL {_fmt(result['pdl'])} | "
        f"ATR H1 {_fmt(result['atr_h1'])}"
    )
    if result["sweep"]:
        lines.append(f"• Likuiditas: {result['sweep']['label']}")

    fresh = [z for z in result["zones"] if z.fresh]
    demand = sorted(
        [z for z in fresh if z.kind in ("demand", "bullish_fvg")],
        key=lambda z: abs(result["price"] - z.mid),
    )[:2]
    supply = sorted(
        [z for z in fresh if z.kind in ("supply", "bearish_fvg")],
        key=lambda z: abs(result["price"] - z.mid),
    )[:2]
    if demand or supply:
        lines.append("")
        lines.append("🧱 Zona SnD / OB / FVG terdekat:")
        for zone in supply:
            lines.append(f"• 🔴 {_zone_text(zone)}")
        for zone in demand:
            lines.append(f"• 🟢 {_zone_text(zone)}")

    lines.append("")
    if plan is None:
        lines.append("⛔ NO TRADE — belum ada zona entry fresh yang dekat.")
        lines.append("Tunggu harga masuk zona SnD/OB/FVG atau struktur baru terbentuk.")
    else:
        icon = "🟢" if plan.direction == "BUY" else "🔴"
        lines.append(
            f"{icon} RENCANA {plan.direction} — {plan.status} (Grade {plan.grade})"
        )
        lines.append(f"• Zona entry: {_zone_text(plan.entry_zone)}")
        lines.append(f"• Entry: {_fmt(plan.entry)}")
        lines.append(f"• SL: {_fmt(plan.stop_loss)}  (risk {_fmt(plan.risk)} poin)")
        tp1_rr = abs(plan.tp1 - plan.entry) / plan.risk
        lines.append(f"• TP1: {_fmt(plan.tp1)}  (RR 1:{tp1_rr:.2f}, parsial/BE)")
        lines.append(f"• TP2: {_fmt(plan.tp2)}  (RR 1:{plan.rr_tp2:.2f}) ✅ min 1:2")
        if plan.tp3:
            tp3_rr = abs(plan.tp3 - plan.entry) / plan.risk
            lines.append(f"• TP3: {_fmt(plan.tp3)}  (RR 1:{tp3_rr:.2f})")
        lines.append(f"• Invalidasi: close H1 menembus {_fmt(plan.stop_loss)}")
        if plan.confluence:
            lines.append("• Konfluensi: " + "; ".join(plan.confluence))
        lines.append(f"• Catatan: {plan.reason}")

    if result["buy_targets"] or result["sell_targets"]:
        lines.append("")
        lines.append("🎯 Likuiditas terdekat:")
        if result["buy_targets"]:
            lines.append(
                "• Buy-side (atas): "
                + ", ".join(_fmt(t) for t in result["buy_targets"][:3])
            )
        if result["sell_targets"]:
            lines.append(
                "• Sell-side (bawah): "
                + ", ".join(_fmt(t) for t in result["sell_targets"][:3])
            )

    lines.append("")
    lines.append(
        "⚠️ Outlook teknikal, bukan sinyal pasti. Cek spread/news, "
        "pakai lot sesuai risiko (ketik /lot), dan jangan entry tanpa konfirmasi."
    )
    return "\n".join(lines)


def get_outlook_text() -> str:
    candles, source, quote = fetch_all()
    return format_outlook(analyze(candles, source, quote))


if __name__ == "__main__":
    print(get_outlook_text())
