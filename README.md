# SAP-AUTO Web

Tahap pertama membaca hasil ekspor IW29 dari SAP-AUTO Portable. Reviewer mengunggah XLSX. Operator dapat melihat tanda terima dan kandidat. Kandidat hanya berisi hasil ekspor SAP. Status penyaluran BBM dikelola di aplikasi BBM yang sekarang.

## Jalankan

1. Gunakan Node.js 24 dan jalankan `npm ci`.
2. Salin `.env.example` ke `.env.local`. Isi URL dan publishable key Supabase. Simpan `SUPABASE_SECRET_KEY` hanya di server lokal atau sebagai variabel sensitif Vercel. Gunakan `IW29_SAP_SOURCE` yang sama untuk semua deployment pada dataset yang sama.
3. Terapkan migrasi `supabase/migrations` ke proyek Supabase yang sesuai. Migrasi membuat bucket privat berukuran maksimal 10 MiB dan tidak menyediakan hak baca atau tulis langsung kepada pengguna browser.
4. Buat akun pengguna melalui Supabase Authentication dengan email dan kata sandi. Pengelola database menautkan ID pengguna di `public.iw29_members` dengan peran `reviewer` atau `operator`. Gunakan akun yang sudah berizin melihat data SAP.
5. Jalankan `vercel dev` untuk frontend dan fungsi API. Jalankan `npm test` untuk fixture IW29 dan migrasi Postgres lokal. Jalankan `npm run build` untuk memeriksa build Vite.

## Alur impor

Pilih XLSX dari **Laporan lokal** di SAP-AUTO Portable. File diunggah langsung ke bucket privat melalui URL bertanda tangan. Server membaca XLSX dan Postgres menyimpan kandidat, revisi, serta tanda terima dalam satu transaksi. Jika proses terputus, gunakan **Periksa hasil** dari browser yang sama atau unggah ulang file asli. Tanda terima dideduplikasi berdasarkan sumber dan SHA-256. Nomor notifikasi valid dapat dibuka untuk melihat riwayat snapshot.

MVP menerima paling banyak 15.000 baris per file. Gunakan dua XLSX berperiode tumpang tindih yang disetujui untuk UAT, lalu bandingkan klasifikasi dan jumlah dengan hasil Sheets. Jangan menyimpan XLSX operasional atau kredensial di Git.

## Pendamping Windows

Reviewer memilih PC dan tanggal WITA di panel **Ekspor dari SAP**. PC mengklaim pekerjaan dari API Pendamping, mengekspor IW29 menjadi XLSX lokal, lalu mengirim file ke bucket IW29. Panel menampilkan status ekspor, koneksi terakhir PC, dan tanda terima. Sesi SAP ganda memerlukan keputusan reviewer peminta.

Di PC dengan paket Portable, gunakan PENDAMPING-WEB.cmd dengan pilihan --setup, --check, atau --run. Gunakan --recover dengan XLSX asli jika hasil SAP perlu direkonsiliasi. Deployment Preview yang diproteksi memerlukan akses otomasi Vercel di PC di samping kunci Pendamping. Keduanya tersimpan melalui DPAPI.

## Realisasi dan Laporan BBM

Laporan historis membaca salinan Google Sheets yang diaktifkan di Supabase setelah rekonsiliasi. Google Sheets tetap melayani realisasi yang sedang berjalan. Form dan laporan Pilot Supabase memakai transaksi yang ditetapkan khusus untuk pilot. Operator mencatat input manual. Reviewer juga bisa mencatat penyaluran dari kandidat IW29 dan melengkapi SAP_MENYUSUL. Simpan penyaluran di satu jalur.

Ringkasan, tren GM, perbandingan unit kerja dan unduhan CSV tersedia per bulan serta filter. Lihat docs/PANDUAN-BBM-SUPABASE.md di paket sumber Windows untuk prosedur salinan dan rekonsiliasi.
