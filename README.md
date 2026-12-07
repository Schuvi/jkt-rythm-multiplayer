# JEKETI RHYTHM Multiplayer Web Wrapper

Web wrapper (reverse proxy + real-time WebSocket server) untuk memainkan **JEKETI RHYTHM** (`https://jeketi-rhythm.web.id/`) secara **multiplayer lintas platform (Desktop, Android, & iOS)** tanpa perlu menginstal ekstensi atau mengubah performa gameplay.

## Fitur Utama

- **Desktop & Mobile Ready**: Mendukung mode desktop langsung maupun mode *iframe auto-scaling* mobile bawaan JEKETI RHYTHM, cukup buka 1 URL.
- **Zero Gameplay Interference**:
  - Live scoreboard HUD menggunakan `pointer-events: none` + CSS containment (`contain: layout style paint`), otomatis menyusut di layar HP landscape agar tidak menutupi lane/note.
  - Pengiriman skor berjalan terpisah di luar loop `requestAnimationFrame` (`setInterval` 250ms + *dirty-checking*).
  - Isolasi keyboard *capture-phase* aktif hanya saat modal lobby terbuka (overhead ~0ms saat bermain).
- **Synchronized Start (2-Phase Barrier + NTP-lite Clock Sync)**:
  - Semua pemain melakukan preload chart & audio terlebih dahulu (`loadChartFor` + `loadSongAudio`), lalu memulai hitungan mundur `3-2-1` serentak berdasarkan *server clock*.
  - Audio otomatis di-unlock (`unlockMusic` + `ensureAudio`) langsung dari tap/klik tombol lobby untuk kompatibilitas iOS Safari & Chrome Mobile.
- **Fairness & Mode Mabar**:
  - **Fair Mode (No Cards)**: Meng-override `Shop.beginRun` sementara menjadi `mult: 1` tanpa mengubah koleksi kartu asli di `localStorage`.
  - **No-Fail Mode**: Pemain tetap bisa bermain sampai lagu habis saat battle.
  - **Anti-Pause & Anti-Auto-Reload**: Menahan pause tidak sengaja selama match dan menunda auto-reload `updater.js` selama berada di room.
- **Perlindungan Leaderboard Resmi**:
  - Skor multiplayer **tidak pernah dikirim** ke Supabase leaderboard resmi milik `@bnuratmaja` (`#lb-submit` disembunyikan dan `Leaderboard.onResults` di-intercept selama match), serta tidak menimpa *high score* singleplayer lokal.

## Menjalankan Secara Lokal

Prasyarat: **Node.js 18+** (disarankan Node 20/22+).

```bash
npm install
npm start
```

Buka di browser desktop:
```text
http://localhost:3000/
```

### Main Bareng dari HP (Android / iOS)

1. **Satu Wi-Fi (LAN)**: Buka `http://<IP-LAN-PC>:3000/` di browser HP.
   - *Catatan*: Beberapa browser mobile (khususnya iOS Safari) membutuhkan **HTTPS** untuk fitur penuh (clipboard/fullscreen/audio optimal).
2. **Internet / HTTPS (Direkomendasikan untuk Mobile & Mabar Beda Jaringan)**:
   - Gunakan Cloudflare Tunnel (`cloudflared tunnel --url http://localhost:3000`), ngrok (`ngrok http 3000`), atau deploy ke Railway / Render / Fly.io / VPS dengan HTTPS (`wss://` otomatis aktif saat dibuka lewat `https://`).

## Konfigurasi Environment Variable

| Variabel | Default | Keterangan |
|---|---|---|
| `PORT` | `3000` | Port HTTP & WebSocket server |
| `HOST` | `0.0.0.0` | Bind interface |
| `UPSTREAM_ORIGIN` | `https://jeketi-rhythm.web.id` | Origin game upstream |

## Catatan Etika

Wrapper ini mem-proxy aset game dari `jeketi-rhythm.web.id` secara real-time tanpa memodifikasi atau mem-pollute backend Supabase/analytics kreator asli (`@bnuratmaja`). Jika kamu berencana merilis server wrapper ini ke publik secara luas, sebaiknya meminta izin terlebih dahulu kepada kreator aslinya.
