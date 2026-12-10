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

Reviewer dapat memilih **Batalkan antrean** pada baris **Antrean ekspor**, termasuk untuk permintaan reviewer lain. Tombol tersedia saat permintaan menunggu PC, berstatus **Perlu diperiksa**, atau setelah dua menit tanpa aktivitas dari pekerjaan dan PC yang menjalankannya. Untuk pekerjaan yang sudah diambil PC, periksa bahwa proses ekspor SAP telah berhenti sebelum mengonfirmasi. Baris tetap tercatat di riwayat dan antrean dapat menerima permintaan baru. Jika tanda terima impor sudah tersimpan, baris berstatus **Impor selesai**.

## Realisasi dan Laporan BBM

**Dashboard** dan **Laporan BBM** membaca transaksi Supabase dari impor SAP dan pencatatan langsung. Operator memilih **Input penyaluran manual** dari tab **Kandidat SAP** di IW29. Admin Sarana BBM memakai **Proses notifikasi** untuk penugasan, penyaluran, odometer, dan pelengkapan SAP.

Di **IW29 → Kandidat SAP**, Admin Sarana BBM membuka **Pipeline** untuk memantau tahap operasional. Jumlah pada filter dihitung berdasarkan seluruh hasil pencarian dalam cakupan SAP yang dipilih. Notifikasi aktif dapat muncul di **Perlu tindakan** saat masih ada bacaan atau data SAP yang perlu dilengkapi. **Daftar SAP** menampilkan pandangan kandidat biasa. Terapkan migrasi `20261207062935_iw29_pipeline.sql` sebelum menjalankan versi yang memuat Pipeline.

Ringkasan, tren GM, perbandingan unit kerja dan unduhan CSV tersedia per bulan serta filter.

### Tarif Pertamax dan Dexlite

Admin Data membuka **Administrasi → Tarif BBM**, lalu memasukkan jenis BBM, tanggal mulai berlaku (WITA), harga Rp/liter, dan rujukan resmi. Untuk kenaikan atau penurunan di tengah bulan, gunakan **Tambah tarif** pada tanggal efektif yang baru. Gunakan **Koreksi** hanya untuk memperbaiki data pada tanggal efektif yang sudah tercatat.

Impor SAP dan penyaluran baru memakai tarif efektif terakhir pada tanggal transaksi. Tarif historis menghitung ulang realisasi SAP otomatis pada rentang terkait. Tarif penyaluran yang sudah dicatat manual mengikuti nilai yang disimpan saat penyaluran. Perubahan tarif memiliki audit pelaku, waktu, nilai lama dan baru, dan jumlah realisasi otomatis yang dihitung ulang.

## Administrasi data

Terapkan migrasi `20261207153612_admin_data_preview.sql` dan `20261207154800_admin_data_archive.sql` pada Supabase Preview. Pengelola database memberi akses kepada akun Supabase Auth yang ditunjuk untuk dataset yang sama dengan `IW29_SAP_SOURCE`:

```sql
insert into public.admin_data_members (source, user_id)
values ('<nilai IW29_SAP_SOURCE>', '<UUID akun Supabase Auth>')
on conflict do nothing;
```

Setelah masuk, buka **Administrasi**, pilih **Batch IW29** atau **Trip Odometer**, lalu tekan **Lihat dampak** pada salah satu baris. Filter batch memakai tanggal pilihan SAP. Filter trip memakai tanggal mulai WITA atau tanggal penugasan jika pengambilan awal belum berlangsung.

Cocokkan ID batch atau trip dengan catatan pengujian. Klik **Arsipkan data demo**, isi alasannya, dan konfirmasikan asal data. Data terkait permintaan atau transaksi BBM, trip yang masih menunggu atau berjalan, dan unggahan yang belum selesai diblokir. Angka file foto berasal dari catatan unggah di Supabase. Periksa antrean yang masih ada di perangkat melalui PWA.

Buka **Arsip** dan klik **Pulihkan** untuk mengembalikan data ke daftar aktif. Arsip menyimpan alasan, waktu, dan pelaksana setiap aksi. XLSX dan foto berada di Storage privat. Tanda terima ekspor batch tetap dapat dibuka dari riwayat job. Untuk XLSX identik yang sudah diarsipkan, gunakan **Pulihkan** pada batch yang sesuai. Jika data pengganti memakai kunci versi yang sama, pemulihan ditolak dan arsip tetap tersedia.

### Impor ulang dan rekonsiliasi

Dari **Administrasi → Impor ulang → Buka Ekspor SAP**, Reviewer meminta ekspor IW29 lewat Pendamping Windows atau mengunggah XLSX asli. Gunakan tanda terima untuk memeriksa jumlah kandidat, revisi, dan baris identik.

Terapkan migrasi `20261210121000_bbm_retire_operational_sheets.sql` sebelum menerbitkan versi ini. Migrasi menghentikan pencocokan operasional dengan arsip Google Sheets. Katalog acuan yang sudah tersimpan di Supabase tetap tersedia untuk penyaluran dan tarif historis. Google Sheets disiapkan terpisah untuk pencadangan satu arah dari Supabase. Pemulihan penuh juga memerlukan dump Postgres dan salinan objek Storage.

## Pengguna dan akses

Terapkan migrasi `20261207162106_account_administration.sql`. Pengelola database dapat menunjuk Admin Akun pertama dari akun email yang sudah terverifikasi:

```sql
insert into public.account_admin_members (user_id)
select id from auth.users
where lower(email) = lower('<email Admin Akun>') and email_confirmed_at is not null
on conflict (user_id) do nothing;
```

Buka **Pengguna & Akses** untuk mengundang pengguna, mencari akun, dan mengatur peran. Setelah undangan terkirim, pilih akun pada daftar dan tentukan aksesnya. Untuk Odometer, pilih pengemudi dari master BBM atau beri peran Admin Sarana BBM, lalu aktifkan aksesnya. Peran IW29 dan Admin Akun berlaku pada proyek Supabase. Peran Admin Data dan Odometer mengikuti `IW29_SAP_SOURCE`. Perubahan peran tercatat di `account_access_events`.

Pengguna dapat membuka **Lupa kata sandi** dari login SAP-AUTO atau Odometer dan menggunakan **Ganti kata sandi** dari menu akun setelah masuk. Admin Akun dapat meminta tautan reset dikirim ke email akun terverifikasi. Pengguna menetapkan kata sandi melalui tautan Supabase Auth.

Tambahkan URL `https://<domain-aplikasi>/?auth=finish` pada **Authentication → URL Configuration → Redirect URLs** untuk setiap lingkungan. Untuk branch Preview Administrasi, gunakan `https://sap-auto-git-preview-admin-data-sap-24ee.vercel.app/?auth=finish`. Fungsi server menggunakan URL branch Vercel untuk Preview dan domain proyek untuk produksi. Tetapkan `SAP_AUTO_ACCOUNT_ORIGIN` jika undangan dan reset yang dikirim admin perlu memakai domain lain yang sudah diizinkan.

Konfigurasi SMTP khusus di Supabase untuk pengiriman ke pengguna di luar tim proyek. Uji undangan dan pemulihan dengan kotak surat yang dikuasai pengelola. [Redirect URLs](https://supabase.com/docs/guides/auth/redirect-urls) · [SMTP Supabase Auth](https://supabase.com/docs/guides/auth/auth-smtp)

Undangan dan reset kata sandi berbagi kuota email proyek. Jika muncul HTTP 429 karena kuota email, tunggu sampai kuota tersedia. Untuk pengiriman rutin, aktifkan SMTP khusus dan sesuaikan batas email pada pengaturan Auth. [Batas pengiriman Supabase Auth](https://supabase.com/docs/guides/auth/rate-limits)

## PWA Odometer

Buka **Odometer** atau halaman `/odometer/` pada deployment SAP-AUTO. Aplikasi HTTPS dapat dipasang dari menu browser ponsel. Driver yang sudah pernah masuk dan membuka penugasan dapat mengambil foto awal dan akhir saat offline. Foto menunggu di IndexedDB dan dikirim dalam urutan pengambilan saat aplikasi kembali terhubung dengan akun yang sama. Data situs yang dihapus dari browser ikut menghapus antrean lokal.

Terapkan migrasi `20261207043218_bbm_pool_workflow.sql` setelah migrasi Odometer sebelumnya dan sebelum menjalankan versi web ini. Daftarkan akun di Supabase Auth dan buat baris aktif di `public.odo_members` dengan `source` yang sama dengan `IW29_SAP_SOURCE`. `admin=true` memberi akses Admin Sarana BBM untuk pemrosesan IW29, penugasan, pencatatan pengganti, dan dashboard trip. Untuk admin yang juga menjadi driver, isi `driver_name`. Hak ekspor IW29 tetap diatur oleh `iw29_members`.

Dari **IW29 → Proses notifikasi**, pilih **Permintaan kendaraan pool** atau **Permintaan BBM saja**. Untuk pool, admin memilih driver, kendaraan aktif dari master BBM, dan tujuan. Trip langsung tersedia saat PWA memuat penugasan meski status SAP belum `APPR`. Untuk BBM saja, simpan jenis permintaan dan catat penyaluran. Penyaluran dicatat setelah BBM benar-benar disalurkan dan dapat dilakukan saat trip masih berjalan.

Driver mengambil foto awal sebelum berangkat dan foto akhir setelah kembali ke pool. Untuk trip pool, konfirmasi foto mengantrekan pengiriman otomatis. Jika HP driver bermasalah, admin membuka detail notifikasi dan memilih **Catat odometer sebagai admin** pada tahap yang diperlukan. Foto akhir menandai trip selesai. Setelah angka disahkan, Supabase menyimpan odometer awal, akhir, serta jarak. Dashboard Odometer menyediakan pencarian dan tautan ke notifikasi. Rincian realisasi menampilkan bacaan trip yang terhubung dan revisinya.

Uji alur dengan `npm test` dan build dengan `npm run build`. Untuk menguji pemasangan dan buka ulang offline, jalankan hasil build di HTTPS atau localhost dan layani API Vercel pada origin yang sama. Gunakan akun driver dan admin serta foto uji yang berbeda untuk kedua tahap.

### Pembacaan odometer dengan Gemini

Terapkan migrasi Odometer AI. Tambahkan `ODO_GEMINI_API_KEY` sebagai variabel **Sensitive** di lingkungan **Preview** Vercel, lalu deploy ulang. `ODO_GEMINI_MODEL` opsional dan bawaan aplikasi adalah `gemini-3.5-flash-lite`. Gunakan proyek Gemini yang disetujui untuk menangani foto pilot. [Panduan input gambar Gemini](https://aistudio.google.com/docs/image-understanding)

Setelah dua foto trip pool tersimpan, buka detail notifikasi di Realisasi BBM lalu pilih **Baca foto odometer**. Server mengirim setiap foto PNG beserta potongan atau konteks terkait jika tersedia. Nama driver, plat, tujuan, dan ID perjalanan tetap di SAP-AUTO. Jika satu tahap gagal, tombol menjalankan ulang tahap yang gagal. Kolom tinjauan hanya terisi otomatis jika kedua usulan memiliki satuan jelas, bacaan akhir minimal sama dengan awal, dan selisihnya wajar untuk durasi perjalanan. Periksa foto dan simpan tinjauan untuk menerbitkan angka terverifikasi ke BBM.

### Pilot pembacaan LCD seven-segment

Atur `ODO_LCD_PILOT=1` untuk deployment **Preview** atau uji lokal dengan Vercel. Gunakan migrasi Odometer AI yang sama. Tombol **Baca foto odometer** mencoba pembaca LCD terlebih dahulu pada setiap foto yang punya potongan dan konteks panel. Jika digit belum terbaca atau potongan belum tersedia, server memakai Gemini saat kuncinya tersedia. Tinjauan manual tersedia ketika pembaca gagal.

Saat memotret, tampilkan label ODO dan satuan pada foto panel. Pilih area satu baris angka ODO total dan pastikan semua digit terlihat. Pembaca LCD mencoba mengoreksi kemiringan digit, kontras yang tidak rata, serta potongan yang masih memuat bingkai LCD. Pembaca mengusulkan digit saja, sehingga admin membuka bukti panel untuk memastikan ODO total dalam km. Setelah cocok, buka **Isi atau koreksi bacaan**, salin atau ketik digit awal dan akhir, lalu simpan hasil tinjauan.
