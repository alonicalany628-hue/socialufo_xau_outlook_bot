"""Webhook Telegram untuk deploy serverless (mis. Vercel).

Berbeda dengan mode polling di bot.py yang butuh server nyala terus,
mode webhook ini hanya jalan saat Telegram mengirim update, jadi cocok
untuk hosting gratis/serverless.

Environment variable yang dibutuhkan:
- TELEGRAM_BOT_TOKEN : token dari @BotFather
- WEBHOOK_SECRET     : teks rahasia bebas, harus sama dengan secret_token
                       saat setWebhook (lihat /api/setup)
"""

from __future__ import annotations

import hmac
import json
import os
import sys
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bot import TelegramClient, handle_update  # noqa: E402


def secret_ok(headers: Any) -> bool:
    expected = os.environ.get("WEBHOOK_SECRET", "").strip()
    if not expected:
        return False
    provided = headers.get("X-Telegram-Bot-Api-Secret-Token", "")
    return hmac.compare_digest(provided, expected)


def process_update(update: dict[str, Any]) -> None:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        raise RuntimeError("TELEGRAM_BOT_TOKEN belum diisi")
    handle_update(TelegramClient(token), update)


class handler(BaseHTTPRequestHandler):
    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802 - nama dari BaseHTTPRequestHandler
        self._send_json(200, {"ok": True, "service": "socialufo-xau-outlook-bot"})

    def do_POST(self) -> None:  # noqa: N802
        if not secret_ok(self.headers):
            self._send_json(403, {"ok": False, "error": "secret tidak cocok"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            update = json.loads(self.rfile.read(length) or b"{}")
            process_update(update)
        except Exception:
            # Tetap balas 200 supaya Telegram tidak mengulang update yang sama
            # berkali-kali; errornya tercatat di log platform.
            import traceback

            traceback.print_exc()
        self._send_json(200, {"ok": True})

    def log_message(self, *args: Any) -> None:
        pass
