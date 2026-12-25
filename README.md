# Puzzle foto sendiri

Jigsaw dari foto lu sendiri, 12 sampai 150 keping. Bisa dimainin sendiri, atau bareng satu temen lewat link: 2 orang main, sisanya nonton langsung dan bisa ikut kalau ada kursi kosong. Ga perlu akun.

Main sendiri jalan tanpa server. Fotonya ga keluar dari browser.
Main bareng pakai Supabase. Fotonya dikirim ke sana dan bisa dilihat siapa pun yang punya link room.

## Jalanin di komputer sendiri

Butuh Node 20 ke atas.

```
npm install
npm run dev
```

Buka http://127.0.0.1:5173. Main bareng langsung bisa dicoba pakai backend lokal (tanpa Supabase). Buka link room-nya di jendela lain, atau di profil browser lain. Room ilang begitu server dimatiin.

Buat nyoba dari HP di wifi yang sama: `npm run dev -- --host 0.0.0.0`, terus buka `http://<ip-komputer>:5173`.

Tes: `npm test` buat database, `npm run test:browser` buat permainannya (butuh Chrome atau Edge, dan internet).

## Sambungin ke Supabase

1. Bikin project di [supabase.com](https://supabase.com).
2. Buka **SQL Editor**, bikin query baru, tempel seluruh isi `supabase/schema.sql`, terus **Run**. Aman dijalanin ulang. Kalau muncul peringatan soal perintah yang ngehapus, itu dari `drop policy` di bagian foto, jadi lanjutin aja.
3. Buka **Realtime > Settings**. Pastiin **Enable Realtime service** dan **Allow public access to channels** dua-duanya nyala. Bawaannya emang nyala.
4. Buka **Settings > API Keys**, salin **publishable key** (`sb_publishable_...`). Alamat project-nya ada di tombol **Connect**.
5. Isi `config.js`:

   ```js
   window.PUZZLE_CONFIG = {
     supabaseUrl: 'https://id-project.supabase.co',
     supabaseKey: 'sb_publishable_...'
   };
   ```

6. Coba dulu: `npm run dev:supabase`, bikin room, terus buka link-nya di browser lain.

Cuma publishable key (atau anon key yang lama) yang boleh ada di `config.js`, soalnya file itu kebaca semua orang. Secret key dan service_role key ditolak sama situsnya. Kalau sempat kepasang di situs yang udah online, bikin ulang key-nya di Supabase.

## Taruh di internet

Ini situs statis, jadi bisa di hosting statis mana aja (Cloudflare Pages, Netlify, GitHub Pages, dan sejenisnya). Yang perlu di-upload cuma `index.html`, `net.js`, dan `config.js`. Folder `dev` dan `supabase` ga usah.

Repo ini udah disiapin buat Vercel: `vercel.json` nyajiin filenya apa adanya tanpa build, dan `.vercelignore` nahan file yang ga perlu tayang.

Pakai https. Tanpa itu tombol salin link kadang harus dibantu salin manual.

## Batasannya

- Siapa pun yang punya link bisa nonton, dan bisa main kalau ada kursi kosong. Jangan sebar link-nya kalau fotonya pribadi.
- Kursi yang diem lebih dari 30 detik (tab ketutup, internet putus) bisa dipake orang lain.
- Room ilang setelah 7 hari ga dimainin. Hapusnya pas ada orang bikin room baru. Paling banyak 200 room sekaligus, dan 200 foto baru per 24 jam.
- Foto yang diganti langsung dihapus sama browser yang ganti, tapi bisa masih kebuka sekitar sejam dari cache Supabase.
- **Yang ga kehapus otomatis:** foto dari room yang kedaluwarsa, dan foto yang gagal kehapus karena internet putus. Bersihin sendiri sesekali. Jalanin ini di SQL Editor buat lihat daftarnya, terus hapus filenya di **Storage > puzzle-photos**. Jangan dihapus lewat SQL, nanti filenya ketinggalan.

  ```sql
  select name, created_at from storage.objects
  where bucket_id = 'puzzle-photos' and name not in (select photo from puzzle.rooms)
    and created_at < now() - interval '1 day'
  order by created_at;
  ```

- Paket gratis Supabase: project bisa di-pause kalau seminggu sepi, penyimpanan 1 GB, 100 pesan Realtime per detik. Gerakan keping otomatis dikirim lebih jarang kalau yang nonton banyak.
