"""Server web webhook untuk hosting gratis seperti Render (Free Web Service).

Jalankan: python3 bot_web.py
Environment: TELEGRAM_BOT_TOKEN, WEBHOOK_SECRET, PORT (dari platform).
Route: GET / (health), POST /api/webhook, GET+POST /api/setup.
"""

from __future__ import annotations

import hmac
import html
import json
import os
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent / "api"))

from bot import TelegramClient  # noqa: E402
from setup import FORM  # noqa: E402
from webhook import process_update, secret_ok  # noqa: E402


class Handler(BaseHTTPRequestHandler):
    def _json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _html(self, status: int, message: str) -> None:
        body = FORM.format(message=html.escape(message)).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/setup":
            self._html(
                200,
                "Masukkan WEBHOOK_SECRET yang kamu isi di environment "
                "variable hosting, lalu tap Aktifkan Webhook.",
            )
        else:
            self._json(200, {"ok": True, "service": "socialufo-xau-outlook-bot"})

    def do_POST(self) -> None:  # noqa: N802
        path = urllib.parse.urlparse(self.path).path
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        if path == "/api/webhook":
            if not secret_ok(self.headers):
                self._json(403, {"ok": False, "error": "secret tidak cocok"})
                return
            try:
                process_update(json.loads(raw or b"{}"))
            except Exception:
                import traceback

                traceback.print_exc()
            self._json(200, {"ok": True})
            return
        if path == "/api/setup":
            expected = os.environ.get("WEBHOOK_SECRET", "").strip()
            token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
            form = urllib.parse.parse_qs(raw.decode("utf-8"))
            provided = (form.get("secret") or [""])[0]
            if not expected or not token:
                self._html(
                    500,
                    "Environment variable TELEGRAM_BOT_TOKEN / WEBHOOK_SECRET "
                    "belum lengkap di hosting.",
                )
                return
            if not hmac.compare_digest(provided, expected):
                self._html(403, "Secret tidak cocok. Coba lagi ya.")
                return
            host = self.headers.get("X-Forwarded-Host") or self.headers.get(
                "Host", ""
            )
            try:
                TelegramClient(token).call(
                    "setWebhook",
                    {
                        "url": f"https://{host}/api/webhook",
                        "secret_token": expected,
                        "allowed_updates": [
                            "message",
                            "edited_message",
                            "callback_query",
                        ],
                        "drop_pending_updates": True,
                    },
                )
            except Exception as exc:  # noqa: BLE001
                self._html(500, f"Gagal setWebhook: {exc}")
                return
            self._html(
                200,
                "Webhook aktif! Sekarang buka bot kamu di Telegram, kirim "
                "/start lalu /outlook.",
            )
            return
        self._json(404, {"ok": False, "error": "not found"})

    def log_message(self, *args: Any) -> None:
        pass


def main() -> int:
    port = int(os.environ.get("PORT", "10000"))
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"Webhook server jalan di port {port}", flush=True)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
