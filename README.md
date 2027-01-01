# Socialufo Telegram Bot 🛸 — Outlook XAUUSD

Bot Telegram outlook **XAUUSD** berbasis **SMC + Supply & Demand + ICT**.
Tidak perlu install library tambahan — cukup Python 3.10+.

## Fitur

Perintah `/outlook` (atau `/xau`, `/gold`, atau tombol **📈 Outlook XAUUSD**)
menganalisis multi-timeframe **D1 / H4 / H1 / M15**:

- **Market structure** — swing HH/HL/LH/LL, BOS, CHoCH/MSS
- **Likuiditas** — equal high/low, PDH/PDL, liquidity sweep (grab & reclaim/reject)
- **Displacement + FVG** — Fair Value Gap yang masih fresh
- **Order Block / zona Supply & Demand** — candle lawan terakhir sebelum
  displacement yang menembus struktur
- **Premium vs Discount** — posisi harga terhadap equilibrium dealing range H4
- **Killzone ICT** — Asia / London / New York (waktu New York)
- **Trade plan** — zona entry, entry (50% zona), SL di luar zona + buffer,
  TP1 (parsial/BE), TP2, TP3 dari target likuiditas
- **Filter RR minimal 1:2** — setup hanya berstatus VALID/TUNGGU RETEST bila
  TP utama mencapai risk:reward 1:2. Kalau tidak ada target likuiditas
  sejauh itu, bot menjawab **NO TRADE** beserta alasannya. Bias lemah atau
  market tutup juga ditandai, bukan dipaksakan jadi sinyal.

Perintah lain:

- `/start`, `/menu`, `/help`, `/ping`, `/echo <teks>`, `/id`
- `/lot <balance> <risiko%> <entry> <sl>` — hitung lot XAUUSD
  (1 lot = 100 oz; contoh `/lot 1000 1 3577 3572` → 0.02 lot)

## Sumber data harga

Diatur lewat environment variable `DATA_PROVIDER`:

| Nilai | Sumber | Catatan |
|---|---|---|
| `auto` (default) | Twelve Data bila ada API key, selain itu biquote, fallback Binance PAXG | |
| `biquote` | XAUUSD dari biquote.io | Tanpa API key |
| `twelvedata` | XAU/USD dari Twelve Data | Butuh `TWELVEDATA_API_KEY` |
| `binance` | PAXGUSDT Binance | Proxy emas token, harga bisa beda dari spot broker |

Outlook selalu menyebut sumber datanya. Bila harga broker kamu konsisten
beda sekian poin dari sumber data, set `XAU_PRICE_OFFSET` (misal `2.5`
atau `-1.8`) supaya semua level digeser mengikuti broker.

> ⚠️ Ini alat bantu analisis teknikal, bukan sinyal pasti dan bukan saran
> keuangan. Selalu cek harga/spread/news di broker dan kelola risiko sendiri.

## Cara menjalankan

### 1. Buat bot di Telegram

1. Buka Telegram, cari **@BotFather**.
2. Kirim `/newbot`, ikuti instruksinya (nama bot + username berakhiran `bot`).
3. BotFather akan memberi **token**.

> ⚠️ Token itu rahasia. Jangan kirim token ke chat mana pun dan jangan tulis
> di kode. Kalau bocor, buat token baru lewat BotFather dengan `/revoke`.

### 2. Isi token

```bash
cp .env.example .env
# edit .env, isi TELEGRAM_BOT_TOKEN=...
```

### 3. Jalankan

```bash
python3 bot.py
```

Lalu buka bot kamu di Telegram, kirim `/start`, lalu `/outlook`.

Tes outlook tanpa Telegram:

```bash
python3 xau_outlook.py
```

## Outlook otomatis (opsional)

Isi di `.env`:

```bash
AUTO_OUTLOOK_CHAT_ID=123456789   # chat ID tujuan, lihat lewat perintah /id
AUTO_OUTLOOK_HOURS=4             # kirim outlook tiap 4 jam
```

## Deploy (Railway / Render / sejenisnya)

- `requirements.txt` sengaja kosong: bot hanya memakai Python standard
  library, file itu ada supaya platform mendeteksi project Python.
- Start command: `python3 bot.py` (sudah ada juga di `Procfile` sebagai
  proses `worker`). Bila platform tidak membaca Procfile, isi start
  command itu manual di pengaturan service.
- Environment variable: `TELEGRAM_BOT_TOKEN` = token dari BotFather
- Bot memakai long polling, tidak perlu membuka port. Di Render jalankan
  sebagai **Background Worker**, bukan Web Service.

## Deploy gratis serverless (Vercel, mode webhook)

Kalau hosting worker berbayar/penuh, bot juga bisa jalan sebagai webhook
serverless di Vercel (gratis untuk pemakaian pribadi):

1. Import repo ini di Vercel.
2. Isi environment variable:
   - `TELEGRAM_BOT_TOKEN` = token dari BotFather
   - `WEBHOOK_SECRET` = teks rahasia bebas buatanmu (mis. 32 karakter acak)
3. Deploy, lalu buka `https://<domain-vercel-kamu>/api/setup`, masukkan
   `WEBHOOK_SECRET` yang sama, submit. Webhook Telegram langsung aktif.
4. Tes di Telegram: `/start`, lalu `/outlook`.

Mode webhook dan polling tidak bisa jalan bersamaan untuk bot yang sama;
webhook yang terakhir diaktifkan yang dipakai Telegram. Outlook otomatis
berjadwal hanya ada di mode polling.

## Deploy gratis di Render (Free Web Service)

1. Di Render: **New → Web Service**, hubungkan repo ini.
2. Runtime Python, plan **Free**, build command
   `pip install -r requirements.txt`, start command `python3 bot_web.py`
   (atau pakai blueprint `render.yaml` yang sudah ada di repo).
3. Isi environment variable `TELEGRAM_BOT_TOKEN` dan `WEBHOOK_SECRET`.
4. Deploy, lalu buka `https://<nama-service>.onrender.com/api/setup`,
   masukkan `WEBHOOK_SECRET`, submit.
5. Tes di Telegram: `/start`, lalu `/outlook`.

Catatan: Free Web Service Render tidur setelah 15 menit tanpa traffic dan
bangun sekitar 1 menit saat ada request, jadi pesan pertama setelah tidur
bisa lambat. Biar tetap bangun, ping alamat `/` tiap 10 menit memakai
layanan cron gratis (mis. cron-job.org); satu service yang bangun terus
memakai sekitar 720–744 dari 750 jam gratis per bulan.

## Deploy gratis di Cloudflare Workers (tanpa kartu)

Versi JavaScript satu file ada di folder `cloudflare/` (`worker.js`),
dengan output SMC + SnD + ICT profesional dan filter RR minimal 1:2.
Panduan lengkapnya di `cloudflare/README.md`. Ringkasnya: buat Worker,
hubungkan repo ini lewat Settings → Builds (branch `main`, deploy command
`cd cloudflare && npx wrangler deploy`), isi secret `TELEGRAM_BOT_TOKEN`
dan `WEBHOOK_SECRET` di Settings → Variables and Secrets, lalu buka
`https://<worker>.workers.dev/setup` untuk mengaktifkan webhook.

## Tes

```bash
python3 -m unittest -v
```
