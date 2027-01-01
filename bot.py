#!/usr/bin/env python3
"""
Socialufo Telegram Bot (starter)

Bot Telegram sederhana tanpa library tambahan (hanya Python standard library).
Fitur awal:
- /start  : sambutan + menu tombol
- /menu   : tampilkan menu
- /help   : bantuan
- /ping   : cek bot aktif
- /echo   : ulangi teks, contoh: /echo halo
- /id     : tampilkan ID user dan chat
- /outlook: outlook XAUUSD (SMC + SnD + ICT, entry/SL/TP RR min 1:2)
- /lot    : hitung lot dari balance, risiko %, entry, dan SL

Token dibaca dari environment variable TELEGRAM_BOT_TOKEN.
Jangan tulis token langsung di kode dan jangan kirim token ke chat.
"""

from __future__ import annotations

import json
import logging
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from xau_outlook import get_outlook_text, lot_size

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
)
log = logging.getLogger("socialufo-bot")

API_BASE = "https://api.telegram.org/bot{token}/{method}"


def load_dotenv(path: Path = Path(".env")) -> None:
    """Baca file .env sederhana kalau ada (KEY=VALUE), tanpa menimpa env asli."""
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def menu_keyboard() -> dict[str, Any]:
    return {
        "inline_keyboard": [
            [{"text": "📈 Outlook XAUUSD", "callback_data": "outlook"}],
            [
                {"text": "ℹ️ Tentang", "callback_data": "about"},
                {"text": "❓ Bantuan", "callback_data": "help"},
            ],
            [{"text": "🏓 Ping", "callback_data": "ping"}],
        ]
    }


HELP_TEXT = (
    "Perintah yang tersedia:\n"
    "/start — mulai bot\n"
    "/menu — tampilkan menu\n"
    "/help — bantuan\n"
    "/ping — cek bot aktif\n"
    "/echo <teks> — ulangi teks kamu\n"
    "/id — lihat ID user & chat\n"
    "/outlook — outlook XAUUSD SMC + SnD + ICT (entry/SL/TP, RR min 1:2)\n"
    "/lot <balance> <risiko%> <entry> <sl> — hitung lot XAUUSD\n"
    "Contoh: /lot 1000 1 3577 3572"
)

ABOUT_TEXT = (
    "🛸 Socialufo Bot\n\n"
    "Bot outlook XAUUSD berbasis SMC, Supply & Demand, dan ICT: "
    "struktur multi-timeframe, likuiditas, FVG, order block, "
    "premium/discount, killzone, plus rencana entry/SL/TP "
    "dengan filter risk:reward minimal 1:2.\n\n"
    "Ketik /outlook untuk analisis terbaru."
)


def build_reply(
    text: str,
    first_name: str = "teman",
    user_id: int | None = None,
    chat_id: int | None = None,
) -> tuple[str, dict[str, Any] | None]:
    """Buat balasan bot dari teks pesan. Dipisah supaya mudah dites."""
    clean = (text or "").strip()
    # Di grup, perintah bisa berbentuk /start@NamaBot
    command = clean.split(maxsplit=1)[0].split("@", 1)[0].lower() if clean else ""
    argument = clean[len(clean.split(maxsplit=1)[0]):].strip() if clean else ""

    if command == "/start":
        return (
            f"Halo {first_name}! 👋\n"
            "Selamat datang di Socialufo Bot 🛸\n\n"
            "Pilih menu di bawah atau ketik /help.",
            menu_keyboard(),
        )
    if command == "/menu":
        return ("Pilih menu:", menu_keyboard())
    if command == "/help":
        return (HELP_TEXT, None)
    if command == "/ping":
        return ("Pong! 🏓 Bot aktif.", None)
    if command == "/echo":
        if not argument:
            return ("Contoh pakainya: /echo halo Socialufo", None)
        return (argument, None)
    if command == "/id":
        return (f"User ID: {user_id}\nChat ID: {chat_id}", None)
    if command in ("/outlook", "/xau", "/gold"):
        return ("Sebentar, aku ambil data XAUUSD dan analisis dulu… 📈", None)
    if command == "/lot":
        parts = argument.replace(",", ".").split()
        if len(parts) != 4:
            return (
                "Format: /lot <balance> <risiko%> <entry> <sl>\n"
                "Contoh: /lot 1000 1 3577 3572\n"
                "Artinya balance $1000, risiko 1%, entry 3577, SL 3572.",
                None,
            )
        try:
            balance, risk_percent, entry, stop_loss = (float(p) for p in parts)
            result = lot_size(balance, risk_percent, entry, stop_loss)
        except ValueError:
            return ("Angkanya tidak valid. Contoh: /lot 1000 1 3577 3572", None)
        if result["lot"] < 0.01:
            return (
                f"Risiko {risk_percent:g}% dari ${balance:,.2f} = "
                f"${result['risk_usd']:,.2f}, jarak SL {result['distance']:.2f} poin.\n"
                f"Lot hasil hitungan {result['raw_lot']:.4f} — di bawah minimum 0.01. "
                "Kurangi jarak SL, tambah balance, atau lewati setup ini.",
                None,
            )
        return (
            f"🧮 Lot XAUUSD\n"
            f"Balance ${balance:,.2f} • risiko {risk_percent:g}% "
            f"= ${result['risk_usd']:,.2f}\n"
            f"Entry {entry:,.2f} • SL {stop_loss:,.2f} • "
            f"jarak {result['distance']:.2f} poin\n"
            f"👉 Lot: {result['lot']:.2f}",
            None,
        )
    if command.startswith("/"):
        return ("Perintah itu belum aku kenal. Ketik /help ya.", None)
    if not clean:
        return ("Kirim /start untuk mulai ya.", menu_keyboard())

    return (
        f"Pesan kamu diterima: “{clean}”\n\n"
        "Ketik /outlook untuk outlook XAUUSD terbaru, atau /menu untuk menu lain.",
        menu_keyboard(),
    )


def build_callback_reply(data: str) -> tuple[str, dict[str, Any] | None]:
    if data == "about":
        return (ABOUT_TEXT, menu_keyboard())
    if data == "help":
        return (HELP_TEXT, menu_keyboard())
    if data == "ping":
        return ("Pong! 🏓 Bot aktif.", menu_keyboard())
    return ("Menu tidak dikenal. Ketik /menu ya.", menu_keyboard())


class TelegramClient:
    def __init__(self, token: str) -> None:
        self.token = token

    def call(self, method: str, payload: dict[str, Any] | None = None) -> Any:
        url = API_BASE.format(token=self.token, method=method)
        data = json.dumps(payload or {}).encode("utf-8")
        request = urllib.request.Request(
            url,
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=40) as response:
            body = json.loads(response.read().decode("utf-8"))
        if not body.get("ok"):
            raise RuntimeError(f"Telegram API error pada {method}: {body}")
        return body.get("result")

    def send_message(
        self,
        chat_id: int,
        text: str,
        reply_markup: dict[str, Any] | None = None,
    ) -> None:
        # Telegram membatasi 4096 karakter per pesan; pecah per baris bila perlu.
        chunks: list[str] = []
        current = ""
        for line in text.split("\n"):
            if len(current) + len(line) + 1 > 4000 and current:
                chunks.append(current)
                current = line
            else:
                current = f"{current}\n{line}" if current else line
        if current:
            chunks.append(current)
        for index, chunk in enumerate(chunks):
            payload: dict[str, Any] = {"chat_id": chat_id, "text": chunk}
            if reply_markup and index == len(chunks) - 1:
                payload["reply_markup"] = reply_markup
            self.call("sendMessage", payload)


def send_outlook(client: TelegramClient, chat_id: int) -> None:
    client.send_message(chat_id, "Sebentar, aku ambil data XAUUSD dan analisis dulu… 📈")
    try:
        client.send_message(chat_id, get_outlook_text(), menu_keyboard())
    except Exception:
        log.exception("Gagal membuat outlook XAUUSD")
        client.send_message(
            chat_id,
            "Maaf, data XAUUSD lagi tidak bisa diambil. Coba lagi beberapa menit ya.",
            menu_keyboard(),
        )


def handle_update(client: TelegramClient, update: dict[str, Any]) -> None:
    callback = update.get("callback_query")
    if callback:
        message = callback.get("message") or {}
        chat = message.get("chat") or {}
        chat_id = chat.get("id")
        # Hentikan animasi loading di tombol Telegram.
        try:
            client.call("answerCallbackQuery", {"callback_query_id": callback.get("id")})
        except Exception:
            log.exception("Gagal menjawab callback query")
        if chat_id is not None:
            if callback.get("data") == "outlook":
                send_outlook(client, chat_id)
            else:
                reply, keyboard = build_callback_reply(callback.get("data") or "")
                client.send_message(chat_id, reply, keyboard)
        return

    message = update.get("message") or update.get("edited_message")
    if not message:
        return
    chat = message.get("chat") or {}
    chat_id = chat.get("id")
    if chat_id is None:
        return
    sender = message.get("from") or {}
    text = (message.get("text") or "").strip()
    command = text.split(maxsplit=1)[0].split("@", 1)[0].lower() if text else ""
    if command in ("/outlook", "/xau", "/gold"):
        send_outlook(client, chat_id)
        return
    reply, keyboard = build_reply(
        message.get("text") or "",
        first_name=sender.get("first_name") or "teman",
        user_id=sender.get("id"),
        chat_id=chat_id,
    )
    client.send_message(chat_id, reply, keyboard)


def main() -> int:
    load_dotenv()
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        print(
            "TELEGRAM_BOT_TOKEN belum diisi.\n"
            "Buat bot lewat @BotFather di Telegram, lalu isi tokennya sebagai "
            "environment variable (lihat README.md). Jangan kirim token ke chat.",
            file=sys.stderr,
        )
        return 1

    client = TelegramClient(token)
    me = client.call("getMe")
    log.info("Bot aktif sebagai @%s", me.get("username", "?"))

    # Outlook otomatis (opsional): isi AUTO_OUTLOOK_CHAT_ID dengan chat ID
    # tujuan (lihat /id) dan AUTO_OUTLOOK_HOURS, misal 4 untuk tiap 4 jam.
    auto_chat_id = os.environ.get("AUTO_OUTLOOK_CHAT_ID", "").strip()
    auto_hours = float(os.environ.get("AUTO_OUTLOOK_HOURS", "0") or 0)
    if auto_chat_id and auto_hours > 0:

        def auto_outlook_loop() -> None:
            while True:
                time.sleep(auto_hours * 3600)
                try:
                    client.send_message(int(auto_chat_id), get_outlook_text())
                except Exception:
                    log.exception("Outlook otomatis gagal dikirim")

        threading.Thread(target=auto_outlook_loop, daemon=True).start()
        log.info(
            "Outlook otomatis tiap %s jam ke chat %s", auto_hours, auto_chat_id
        )

    offset: int | None = None
    while True:
        try:
            payload: dict[str, Any] = {
                "timeout": 30,
                "allowed_updates": ["message", "edited_message", "callback_query"],
            }
            if offset is not None:
                payload["offset"] = offset
            updates = client.call("getUpdates", payload) or []
            for update in updates:
                offset = int(update["update_id"]) + 1
                try:
                    handle_update(client, update)
                except Exception:
                    log.exception("Gagal memproses update %s", update.get("update_id"))
        except KeyboardInterrupt:
            log.info("Bot dihentikan.")
            return 0
        except (urllib.error.URLError, TimeoutError, RuntimeError):
            log.exception("Koneksi/API bermasalah, coba lagi dalam 5 detik...")
            time.sleep(5)


if __name__ == "__main__":
    raise SystemExit(main())
