"""Halaman setup webhook: buka /api/setup setelah deploy, masukkan
WEBHOOK_SECRET yang sama dengan environment variable, lalu submit.
Token bot tidak pernah diminta di sini; token dibaca dari environment.
"""

from __future__ import annotations

import hmac
import html
import os
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bot import TelegramClient  # noqa: E402

FORM = """<!doctype html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Setup Webhook Socialufo XAU Bot</title></head>
<body style="font-family:sans-serif;max-width:480px;margin:40px auto;padding:0 16px">
<h2>Setup Webhook Bot XAU</h2>
<p>{message}</p>
<form method="post">
<label>WEBHOOK_SECRET<br>
<input type="password" name="secret" required style="width:100%;padding:10px">
</label><br><br>
<button type="submit" style="padding:10px 20px">Aktifkan Webhook</button>
</form>
</body></html>"""


class handler(BaseHTTPRequestHandler):
    def _send_html(self, status: int, message: str) -> None:
        body = FORM.format(message=html.escape(message)).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        self._send_html(
            200,
            "Masukkan WEBHOOK_SECRET yang kamu isi di environment variable "
            "hosting, lalu tap Aktifkan Webhook.",
        )

    def do_POST(self) -> None:  # noqa: N802
        expected = os.environ.get("WEBHOOK_SECRET", "").strip()
        token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
        length = int(self.headers.get("Content-Length") or 0)
        form = urllib.parse.parse_qs(self.rfile.read(length).decode("utf-8"))
        provided = (form.get("secret") or [""])[0]
        if not expected or not token:
            self._send_html(
                500,
                "Environment variable TELEGRAM_BOT_TOKEN / WEBHOOK_SECRET "
                "belum lengkap di hosting.",
            )
            return
        if not hmac.compare_digest(provided, expected):
            self._send_html(403, "Secret tidak cocok. Coba lagi ya.")
            return
        host = self.headers.get("X-Forwarded-Host") or self.headers.get("Host", "")
        webhook_url = f"https://{host}/api/webhook"
        try:
            TelegramClient(token).call(
                "setWebhook",
                {
                    "url": webhook_url,
                    "secret_token": expected,
                    "allowed_updates": ["message", "edited_message", "callback_query"],
                    "drop_pending_updates": True,
                },
            )
        except Exception as exc:  # noqa: BLE001
            self._send_html(500, f"Gagal setWebhook: {exc}")
            return
        self._send_html(
            200,
            "Webhook aktif! Sekarang buka bot kamu di Telegram, kirim /start "
            "lalu /outlook.",
        )

    def log_message(self, *args: Any) -> None:
        pass
