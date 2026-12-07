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

Di folder hasil ekstrak paket Portable, jalankan `.\PENDAMPING-WEB.cmd --setup` dari PowerShell. Mulai paket `2026.12.06-web.3`, penyiapan juga dapat dibuka dengan klik dua kali `PENDAMPING-WEB.cmd`. Jalankan `.\PENDAMPING-WEB.cmd --check` untuk memeriksa koneksi dan `.\PENDAMPING-WEB.cmd --run` untuk mulai menerima pekerjaan. Gunakan `--recover` dengan XLSX asli jika hasil SAP perlu direkonsiliasi. Deployment Preview yang diproteksi memerlukan akses otomasi Vercel di PC di samping kunci Pendamping. Keduanya tersimpan melalui DPAPI.

## Realisasi dan Laporan BBM

Laporan historis membaca salinan Google Sheets yang diaktifkan di Supabase setelah rekonsiliasi. Google Sheets tetap melayani realisasi yang sedang berjalan. Form dan laporan Pilot Supabase memakai transaksi yang ditetapkan khusus untuk pilot. Operator mencatat input manual. Reviewer juga bisa mencatat penyaluran dari kandidat IW29 dan melengkapi SAP_MENYUSUL. Simpan penyaluran di satu jalur.

Ringkasan, tren GM, perbandingan unit kerja dan unduhan CSV tersedia per bulan serta filter. Lihat docs/PANDUAN-BBM-SUPABASE.md di paket sumber Windows untuk prosedur salinan dan rekonsiliasi.

## PWA Odometer

Buka **Odometer** atau halaman `/odometer/` pada deployment SAP-AUTO. Aplikasi HTTPS dapat dipasang dari menu browser ponsel. Driver yang sudah pernah masuk dan membuka penugasan dapat mengambil foto awal dan akhir saat offline. Foto menunggu di IndexedDB dan dikirim dalam urutan pengambilan saat aplikasi kembali terhubung dengan akun yang sama. Data situs yang dihapus dari browser ikut menghapus antrean lokal.

Migrasi `20261205172455_odometer.sql` menyediakan penugasan, perjalanan, riwayat verifikasi dan bucket foto PNG privat. Untuk uji pilot, daftarkan pengguna di Supabase Auth yang sama, lalu tambahkan baris `public.odo_members`. Gunakan nilai `source` yang sama dengan `IW29_SAP_SOURCE` dan nama pengemudi yang sama dengan master BBM. Untuk akun admin saja, isi `driver_name` dengan `NULL` dan `admin` dengan `true`. Akun dapat memegang kedua peran. Peran IW29 dan izin Odometer ditetapkan terpisah.

Kendaraan berasal dari master BBM pada snapshot aktif. Admin menugaskan kendaraan atau menyetujui pengajuan driver, membuka bukti foto dan memverifikasi angka. Di form Pilot Supabase, isi tanggal penyaluran WITA, pilih pengemudi dan kendaraan, lalu klik **Cari perjalanan terverifikasi** dan pilih perjalanan. Daftar mencakup perjalanan yang berlangsung pada tanggal tersebut, termasuk yang melewati tengah malam. **Ambil dari perjalanan** juga menerima ID dari PWA. Saat menyimpan, database memeriksa kembali kecocokan dan revisi. Pada **Rincian transaksi** Pilot Supabase, kolom **Odometer** menampilkan bacaan yang dipakai saat transaksi serta ID dan revisi terpilih.

Uji alur dengan `npm test` dan build dengan `npm run build`. Untuk menguji pemasangan dan buka ulang offline, jalankan hasil build di HTTPS atau localhost dan layani API Vercel pada origin yang sama. Gunakan akun driver dan admin serta foto uji yang berbeda untuk kedua tahap.

### Pembacaan odometer dengan Gemini

Terapkan migrasi Odometer AI. Tambahkan `ODO_GEMINI_API_KEY` sebagai variabel **Sensitive** di lingkungan **Preview** Vercel, lalu deploy ulang. `ODO_GEMINI_MODEL` opsional dan bawaan aplikasi adalah `gemini-3.5-flash-lite`. Gunakan proyek Gemini yang disetujui untuk menangani foto pilot. [Panduan input gambar Gemini](https://aistudio.google.com/docs/image-understanding)

Setelah dua foto tersimpan, buka **Panel Admin → Tinjau perjalanan → Baca foto dengan Gemini**. Server mengirim setiap foto PNG beserta potongan atau konteks terkait jika tersedia. Nama driver, plat, tujuan, dan ID perjalanan tetap di SAP-AUTO. Jika satu tahap gagal, tombol menjalankan ulang tahap yang gagal. Kolom tinjauan hanya terisi otomatis jika kedua usulan memiliki satuan jelas, bacaan akhir minimal sama dengan awal, dan selisihnya wajar untuk durasi perjalanan. Periksa foto dan simpan tinjauan untuk menerbitkan angka terverifikasi ke BBM.

### Pilot pembacaan LCD seven-segment

Atur `ODO_LCD_PILOT=1` untuk deployment **Preview** atau uji lokal dengan Vercel. Gunakan migrasi Odometer AI yang sama. Tombol **Baca foto odometer** mencoba pembaca LCD terlebih dahulu pada setiap foto yang punya potongan dan konteks panel. Jika digit belum terbaca atau potongan belum tersedia, server memakai Gemini saat kuncinya tersedia. Tinjauan manual tersedia ketika pembaca gagal.

Saat memotret, tampilkan label ODO dan satuan pada foto panel. Pilih area satu baris angka ODO total dan pastikan semua digit terlihat. Pembaca LCD mencoba mengoreksi kemiringan digit, kontras yang tidak rata, serta potongan yang masih memuat bingkai LCD. Pembaca mengusulkan digit saja, sehingga admin membuka bukti panel untuk memastikan ODO total dalam km. Setelah cocok, buka **Isi atau koreksi bacaan**, salin atau ketik digit awal dan akhir, lalu simpan hasil tinjauan.
