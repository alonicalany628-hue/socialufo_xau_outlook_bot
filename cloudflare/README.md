# Socialufo XAU Outlook Bot — Cloudflare Worker

Versi Cloudflare Worker (JavaScript, satu file `worker.js`, tanpa library)
dari bot outlook XAUUSD SMC + Supply & Demand + ICT. Gratis dan **tanpa
kartu kredit**. Bot jalan mode webhook: hanya aktif saat Telegram mengirim
pesan, jadi tidak ada server yang harus nyala terus.

Fitur sama seperti versi Python: `/start` `/menu` `/help` `/ping` `/echo`
`/id`, `/outlook` (alias `/xau`, `/gold`) dengan bias HTF/LTF, struktur
BOS/CHoCH, likuiditas (EQH/EQL, PDH/PDL, sweep), displacement, FVG, order
block/zona SnD, premium/discount, killzone ICT, dan trade plan lengkap
entry/zona entry, SL, TP1/TP2/TP3 beserta RR tiap TP. Filter ketat:
**TP2 wajib RR minimal 1:2**, kalau tidak ada target likuiditas sejauh itu
statusnya **NO TRADE**. Ada juga `/lot <balance> <risiko%> <entry> <sl>`,
`/scalping` `/intraday` `/swing` untuk outlook per gaya trading, dan bot
hanya merespons perintahnya sendiri di grup Social UFO (anti-spam).

## Alert otomatis entry/TP/SL

Setiap plan valid dari `/outlook` (atau `/scalping` `/intraday` `/swing`)
otomatis dipantau. Bot mengecek harga tiap menit lewat Cron Trigger dan
mengirim alert ke grup **sekali per kejadian**:

- ✅ entry limit terisi
- 🎯 TP1 / TP2 / TP3 / Runner kena (beserta RR terealisasi dan target
  tersisa; gap menembus beberapa TP digabung jadi satu alert)
- 🛑 SL kena (atau SL/BE bila TP1 sudah kena sebelumnya)
- ❌ plan batal sebelum entry (harga gap melewati entry + SL sekaligus)
- ⌛ plan kedaluwarsa (scalping 4 jam, intraday 24 jam, swing 7 hari)

Outlook baru mengganti plan lama untuk gaya yang sama. `/alerts` menampilkan
plan yang sedang dipantau, `/stopalerts` menghentikan pemantauan. Saat
market tutup/weekend (data basi) alert tidak dipicu, dan plan dari outlook
saat market tutup tidak disimpan — kirim `/outlook` lagi setelah market
buka dan zona direvalidasi.

## Jurnal backtest otomatis (`/journal`)

Selama masa uji coba, setiap plan yang selesai otomatis tercatat ke jurnal
backtest di Durable Object yang sama (maks 500 record terakhir, persisten
melewati redeploy, tepat sekali per plan): selesai di TP final, SL, SL/BE
sesudah TP1, batal sebelum entry, kedaluwarsa, atau diganti outlook baru
sebelum selesai. Record-nya berisi gaya, arah, entry/SL/TP1–TP3/runner,
grade, terisi atau tidak, hasil akhir, target tertinggi yang kena, RR
terealisasi, durasi, dan tanda gap.

Ketik `/journal` di grup untuk ringkasannya: per gaya (scalping/intraday/
swing) dan keseluruhan — jumlah plan, yang terisi, winrate (plan terisi
yang mencapai minimal TP1), hitungan TP1/TP2/TP3/Runner, SL, batal,
kedaluwarsa, total R, rata-rata RR per plan terisi, terbaik/terburuk, dan
5 hasil terakhir.

Asumsi RR terealisasi (sederhana dan jujur, bukan hasil eksekusi broker —
spread/slippage tidak dihitung): selesai di TP = RR target tertinggi yang
kena; SL sebelum TP1 = -1R; SL/BE sesudah TP1 = 0R; batal/kedaluwarsa
sebelum entry atau diganti outlook baru = 0R; kedaluwarsa saat posisi
terbuka = RR target tertinggi yang sudah kena. `/stopalerts` menghentikan
pemantauan tanpa mencatat plan yang masih berjalan ke jurnal.

Plan disimpan di Durable Object SQLite (`PLAN_TRACKER`) dan cron diatur di
`wrangler.toml`. Keduanya termasuk **plan gratis Cloudflare, tanpa kartu,
tanpa setting tambahan** — asal deploy-nya lewat Wrangler atau Workers
Builds dari repo ini, karena paste kode di dashboard saja tidak memasang
cron/binding. Bila binding tidak ada, outlook tetap jalan normal dan bot
menulis di footer bahwa alert belum bisa diaktifkan.

## Cara deploy (dari HP/browser, tanpa install apa pun)

1. Buat akun gratis di [dash.cloudflare.com](https://dash.cloudflare.com)
   (cukup email, tidak diminta kartu).
2. Di dashboard, buka **Workers & Pages** → **Create** → **Worker**.
   Beri nama, misalnya `socialufo-xau-outlook-bot`, lalu **Deploy**
   (template bawaan tidak masalah, nanti ditimpa).
3. Buka Worker itu → **Edit code**. Hapus semua isi editor, paste seluruh
   isi file `worker.js`, lalu **Deploy**.
4. Kembali ke halaman Worker → **Settings** → **Variables and Secrets** →
   **Add** dua secret berikut (pilih tipe **Secret**):
   - `TELEGRAM_BOT_TOKEN` — token bot dari @BotFather.
   - `WEBHOOK_SECRET` — teks rahasia bebas buatanmu (acak, panjang).
     Simpan baik-baik, dipakai di langkah berikutnya.
   Setelah menambah secret, deploy ulang bila diminta dashboard.
5. Buka alamat Worker kamu ditambah `/setup`, contoh:
   `https://socialufo-xau-outlook-bot.<subdomain-kamu>.workers.dev/setup`
   Masukkan `WEBHOOK_SECRET` yang sama, tap **Aktifkan Webhook**.
   Kalau muncul "Webhook aktif!", selesai.
6. Buka bot kamu di Telegram, kirim `/start`, lalu `/outlook`.

> Untuk alert otomatis, deploy lewat **Workers Builds** (hubungkan repo ini
> di Settings → Builds, deploy command `cd cloudflare && npx wrangler
> deploy`) atau CLI Wrangler di bawah, supaya Cron Trigger dan binding
> Durable Object dari `wrangler.toml` ikut terpasang. Tidak ada setting
> tambahan yang perlu diisi manual.

> Catatan: webhook dan mode polling (versi Python `bot.py`) tidak bisa jalan
> bersamaan untuk bot yang sama. Mengaktifkan webhook di sini otomatis
> mengambil alih dari hosting sebelumnya. Jangan pernah kirim token/secret
> ke chat; isi hanya di dashboard Cloudflare dan halaman `/setup`.

## Secret opsional

- `TWELVEDATA_API_KEY` — bila diisi, data candle diambil dari Twelve Data
  XAU/USD. Tanpa ini bot memakai biquote XAUUSD (tanpa API key), dengan
  Binance PAXGUSDT (proxy emas token, harga bisa beda dari spot) sebagai
  fallback terakhir. Sumber data selalu disebut di outlook.
- `XAU_PRICE_OFFSET` — geser semua level harga supaya cocok dengan broker,
  contoh `1.50` atau `-2.25`.
- `DATA_PROVIDER` — `auto` (default), `biquote`, `twelvedata`, atau `binance`.

## Batas gratis Cloudflare Workers (jujur-jujuran)

- **100.000 request/hari** — jauh lebih dari cukup untuk bot pribadi.
  Cron alert jalan 1.440 kali/hari dan hanya fetch harga bila ada plan
  aktif, jadi pemakaiannya kecil.
- **CPU 10 ms per request** di plan gratis. Waktu menunggu fetch data tidak
  dihitung sebagai CPU, dan analisis outlook di file ini terukur jauh di
  bawah 10 ms (lihat timing di `test_worker.mjs`), jadi aman. Bila suatu
  saat limit terlampaui, request itu gagal (error 1102) tapi tidak ada
  tagihan — plan gratis tidak pernah menagih.
- Durable Object SQLite termasuk plan gratis (kuota request/storage harian
  jauh di atas kebutuhan satu grup). State plan persisten melewati
  redeploy, jadi alert tidak terkirim dua kali.
- Outlook dibuat saat kamu ketik `/outlook` atau tap tombolnya; yang
  otomatis terjadwal hanya pengecekan alert entry/TP/SL tiap menit.
- Data candle di-cache 45 detik per isolate Worker, jadi outlook beruntun
  dalam waktu singkat bisa memakai data yang sama persis. Harga alert
  di-cache 20 detik.

## Alternatif deploy pakai CLI

Kalau punya Node.js: `npx wrangler deploy` dari folder ini (ada
`wrangler.toml`), lalu `npx wrangler secret put TELEGRAM_BOT_TOKEN` dan
`npx wrangler secret put WEBHOOK_SECRET`, kemudian buka `/setup` seperti di
atas.

## Test lokal

```bash
node test_worker.mjs
```

Test memakai mock fetch/env (tanpa token asli) dan mencetak timing analisis.
