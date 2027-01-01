import unittest
from datetime import datetime, timedelta, timezone

from bot import build_reply
from xau_outlook import (
    Candle,
    Zone,
    build_trade_plan,
    find_fvgs,
    format_outlook,
    analyze,
    lot_size,
)


def candle(i, o, h, l, c):
    base = datetime(2027, 1, 1, tzinfo=timezone.utc)
    return Candle(base + timedelta(minutes=15 * i), o, h, l, c)


class TradePlanTest(unittest.TestCase):
    def test_buy_plan_requires_rr_min_1_to_2(self):
        zone = Zone("demand", low=100, high=104, timeframe="H1")
        # Entry 102, SL 99 (buffer 1), risk 3 -> TP2 harus >= 108.
        plan = build_trade_plan("BUY", 110, zone, [105, 109, 115], buffer=1)
        self.assertEqual(plan.status, "TUNGGU RETEST")
        self.assertGreaterEqual(plan.rr_tp2, 2.0)
        self.assertEqual(plan.tp2, 109)

    def test_no_trade_when_no_target_reaches_rr_1_to_2(self):
        zone = Zone("demand", low=100, high=104, timeframe="H1")
        plan = build_trade_plan("BUY", 110, zone, [105, 107], buffer=1)
        self.assertEqual(plan.status, "NO TRADE")
        self.assertIn("RR 1:2", plan.reason)

    def test_sell_plan_in_zone_is_valid(self):
        zone = Zone("supply", low=196, high=200, timeframe="M15")
        plan = build_trade_plan("SELL", 198, zone, [194, 190, 185], buffer=1)
        self.assertEqual(plan.status, "VALID")
        self.assertGreater(plan.stop_loss, plan.entry)
        self.assertLess(plan.tp2, plan.entry)
        self.assertGreaterEqual(plan.rr_tp2, 2.0)


class IndicatorTest(unittest.TestCase):
    def test_bullish_fvg_detected(self):
        candles = [
            candle(0, 100, 101, 99, 100.5),
            candle(1, 100.5, 105, 100.4, 104.8),
            candle(2, 104.8, 106, 103, 105.5),  # low 103 > high candle0 101
        ]
        fvgs = find_fvgs(candles, "M15")
        self.assertEqual(len(fvgs), 1)
        self.assertEqual(fvgs[0].kind, "bullish_fvg")
        self.assertEqual((fvgs[0].low, fvgs[0].high), (101, 103))

    def test_lot_size(self):
        result = lot_size(balance=1000, risk_percent=1, entry=3577, stop_loss=3572)
        self.assertEqual(result["risk_usd"], 10)
        self.assertEqual(result["lot"], 0.02)

    def test_lot_command(self):
        text, _ = build_reply("/lot 1000 1 3577 3572")
        self.assertIn("0.02", text)


class OutlookFormatTest(unittest.TestCase):
    def test_analyze_and_format_synthetic_uptrend(self):
        def series(step_minutes, start_price, count=120):
            base = datetime(2026, 12, 30, tzinfo=timezone.utc)
            candles = []
            price = start_price
            for i in range(count):
                # Tren naik dengan pullback berkala supaya swing terbentuk.
                drift = 1.2 if i % 8 < 6 else -2.0
                o = price
                c = price + drift
                candles.append(
                    Candle(
                        base + timedelta(minutes=step_minutes * i),
                        o,
                        max(o, c) + 0.8,
                        min(o, c) - 0.8,
                        c,
                    )
                )
                price = c
            return candles

        candles = {
            "M15": series(15, 3500),
            "H1": series(60, 3480),
            "H4": series(240, 3450),
            "D1": series(1440, 3400),
        }
        now = candles["M15"][-1].time + timedelta(minutes=10)
        result = analyze(candles, "data tes", {}, now=now)
        text = format_outlook(result)
        self.assertIn("OUTLOOK XAUUSD", text)
        self.assertIn("Bias:", text)
        if result["plan"] and result["plan"].status != "NO TRADE":
            self.assertGreaterEqual(result["plan"].rr_tp2, 2.0)
            self.assertIn("Entry:", text)
            self.assertIn("SL:", text)
            self.assertIn("TP2:", text)


if __name__ == "__main__":
    unittest.main()
