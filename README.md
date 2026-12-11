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

## RKAP BBM

Menu **RKAP BBM** mendukung pagu bulanan per unit dan jenis BBM. Perencana dapat mengunduh template kosong, menyalin versi terbit, mengisi draf di web, atau mengunggah XLSX untuk pratinjau. Penyetuju dapat mengembalikan draf atau menerbitkannya. Pembaca dapat membuka versi terbit dan arsip.

Terapkan migrasi [RKAP BBM](supabase/migrations/20261209154914_rkap_bbm.sql) pada Supabase lingkungan uji sebelum membuka menu di Preview. Migrasi memasang master awal 15 unit RKAP 2027 untuk sumber `iw29` dan bucket privat `rkap-private`. Jika Preview memakai nilai `IW29_SAP_SOURCE` lain, daftarkan master dan pemetaan yang telah diperiksa untuk lingkup tersebut. Jenis BBM tahap awal adalah Pertamax dan Dexlite. Dua kode master tanpa cost center adalah `PENUGASAN_SI` dan `BU_NON_SEMEN`.

Pengelola database menetapkan satu peran RKAP per akun dan lingkup. Gunakan ID akun Supabase Auth yang memang ditunjuk sebagai perencana atau penyetuju.

```sql
insert into public.rkap_members(source,user_id,role)
values
  ('<IW29_SAP_SOURCE>', '<UUID akun Perencana>', 'planner'),
  ('<IW29_SAP_SOURCE>', '<UUID akun Keuangan>', 'approver')
on conflict (source,user_id) do update set role=excluded.role;
```

Gunakan `reader` untuk akun yang hanya membaca versi terbit dan arsip. Pertahankan kode unit sebagai teks agar nol awal tetap terbaca. Isi 0 untuk pagu nihil dan isi tarif pada setiap baris. Perencana menyimpan hasil pratinjau ke draf sebelum mengajukannya. Sebelum menerbitkan RKAP 2027, cocokkan hasil dengan 419.707,54 liter, Rp7.773.613.165 sebelum admin, dan Rp8.317.766.086 termasuk admin 7%.

### Laporan dan tutup bulan

Terapkan [migrasi laporan RKAP](supabase/migrations/20261209160320_rkap_bbm_kpi.sql) setelah migrasi master. Akun RKAP dapat membuka **Laporan BBM → RKAP dan realisasi** atau masuk melalui menu **RKAP BBM**. Laporan memakai realisasi Pilot Supabase. Pilih bulan, departemen, jenis BBM, dan versi. Filter pengecualian mempersempit rincian transaksi. Ringkasan dan tren memakai seluruh transaksi dalam cakupan departemen dan jenis BBM terpilih. Unduhan KPI memuat ringkasan bulan, departemen, tren dan YTD. Unduhan transaksi mengikuti filter rincian aktif.

- Pemetaan membaca `rkap_unit_aliases` berdasarkan tanggal penyaluran. Alias departemen dan unit yang berlaku didahulukan, lalu alias departemen dengan kolom `actual_unit` kosong. Beberapa padanan berbeda dengan prioritas yang sama muncul sebagai pengecualian. Pengelola data memeriksa alias belum terpetakan dan mengatur `valid_from` serta `valid_until` yang eksklusif sebelum penutupan resmi.
- Rupiah KPI memakai biaya sebelum admin. Pagu termasuk admin ditampilkan sebagai informasi. Bulan terbuka bersifat sementara. YTD mengikuti rangkaian bulan yang sudah ditutup mulai Januari pada sumber terpilih.
- Penyetuju memilih **Siapkan tutup bulan** setelah bulan berakhir di WITA. Cocokkan jumlah transaksi, liter dan rupiah dengan laporan BBM dari sumber yang sama, pastikan bulan lengkap, lalu isi alasan. Transaksi `SAP_MENYUSUL` disertakan saat penutupan jika penyetuju menyetujuinya secara eksplisit.
- Penutupan menyimpan rincian dan hasil pemetaan per transaksi, waktu cutoff, sumber, versi pagu, dan alasan. Mode versi **Otomatis per bulan** memakai pagu pada waktu penutupan untuk bulan tertutup dan pagu aktif untuk bulan terbuka. Pilih versi pembanding secara eksplisit untuk membandingkan realisasi tertutup dengan pagu lain. Koreksi melalui **Siapkan revisi tutup bulan**. Revisi lama bisa dipilih dari daftar penutupan.

### Alokasi dan KPI kendaraan

Terapkan [migrasi kendaraan RKAP](supabase/migrations/20261209162246_rkap_bbm_vehicles.sql) setelah migrasi laporan. Perencana memakai **RKAP BBM → Riwayat nopol kendaraan** untuk memilih identitas dari Administrasi Master Data BBM atau katalog lama yang tersimpan di Supabase dan menetapkan nopol berdasarkan masa berlaku. Saat pelat berubah, gunakan **Ganti nopol** pada kendaraan yang sama. Tanggal akhir berlaku secara eksklusif. Sistem menolak satu nopol atau kendaraan dengan interval yang bertabrakan. Nopol sementara, kosong, ganda, atau belum dipetakan tetap tampil sebagai pengecualian dalam laporan.

- Perencana membuka draf dan memilih **Alokasi pagu per kendaraan**. Isi liter untuk bulan, departemen, dan jenis BBM yang dipilih. Total alokasi dibatasi pagu induk. Rupiah alokasi memakai tarif dari pagu induk. Jika pagu akan dikurangi lewat web atau Excel, sesuaikan alokasi kendaraan terlebih dahulu. Salinan versi membawa alokasi kendaraan yang masih memiliki nopol berlaku pada bulan pagu di draf baru.
- **Usulan dari histori realisasi** memakai porsi liter dari satu bulan tutup yang dipilih pada sumber yang sama. Porsi kendaraan yang belum terpetakan atau masa berlaku nopolnya habis untuk bulan pagu tetap menjadi sisa. Perencana dapat meninjau, mengubah, lalu menyimpan usulan ke draf.
- Buka **Laporan BBM → RKAP dan realisasi → Per kendaraan** untuk melihat serapan liter dan rupiah, transaksi, ekspor CSV, serta rekonsiliasi pagu departemen. Kendaraan pool mengikuti departemen transaksi. Kendaraan tanpa alokasi tetap muncul jika ada realisasi.
- Penutupan menyimpan padanan kendaraan yang berlaku pada tanggal transaksi. Penutupan lama yang dibuat sebelum tahap kendaraan menampilkan nopol asli dengan status penutupan sebelum pemetaan. Penyetuju dapat membuat revisi penutupan untuk merekam padanan kendaraan pada periode itu.

### Prognosa BBM dan uji balik

Terapkan [migrasi prognosa](supabase/migrations/20261209164247_rkap_bbm_forecast.sql) setelah migrasi kendaraan. Buka **Laporan BBM → RKAP dan realisasi → Prognosa**. Pilih tahun lewat filter periode, satu departemen, dan satu jenis BBM. **Batas data** memakai bulan yang sudah berakhir di WITA. Laporan mengambil revisi penutupan terbaru sampai batas itu. Angka rupiah memakai biaya sebelum admin.

- **Departemen.** Perencana mengisi hari operasi aktual untuk bulan tutup dan hari operasi yang direncanakan untuk bulan selanjutnya. Estimasi liter memakai total liter historis dibagi total hari operasi, dikalikan rencana hari operasi.
- **Kendaraan.** Pilih satu kendaraan terdaftar. Perencana mengisi rencana kilometer untuk departemen dan jenis BBM tersebut. Estimasi memakai liter per kilometer dari transaksi yang terhubung satu banding satu dengan perjalanan berstatus `VERIFIED` pada revisi odometer yang sesuai. Kalibrasi memerlukan seluruh liter kendaraan pada kelompok dan bulan referensi memiliki pasangan. Liter dengan pemetaan yang tidak pasti ditampilkan sebagai pengecualian. Penutupan baru menyimpan pasangan terverifikasi. Penutupan sebelum migrasi ini memerlukan revisi penutupan untuk menyimpan bukti odometer.
- **Tarif rencana.** Perencana dapat menetapkan tarif per bulan. Jika kosong, tarif efektif memakai total biaya dibagi total liter pada bulan pelatihan. Isi aktivitas 0 untuk rencana nihil. Sel kosong menandakan rencana aktivitas belum tersedia.
- **Kalibrasi dan uji balik.** Model memakai tiga bulan layak terbaru dari 12 bulan terakhir. Setiap bulan uji memakai tiga bulan lebih awal, lalu membandingkan prediksi dengan realisasi dengan memakai aktivitas aktual bulan uji sebagai pengali. Laporan menampilkan maksimal tiga bulan uji terbaru berikut galat dan bias liter serta rupiah. Estimasi berbasis model memerlukan minimal satu bulan uji yang layak.
- **Angka setahun.** Total terdiri atas realisasi tutup bulan sampai batas data dan estimasi sesudahnya. Bulan yang belum lengkap tetap terlihat. Total tahunan tampil setelah semua angka bulanan tersedia. Unduh CSV untuk membawa rincian dan dasar perhitungan bulanan ke laporan.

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
