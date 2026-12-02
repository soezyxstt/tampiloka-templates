# Tampiloka CLI

Dari checkout monorepo, jalankan `pnpm tampiloka create nama-proyek` atau `npm install --global ./packages/cli`. Bin `tampiloka` memakai sumber monorepo saat terpasang dari folder lokal. Untuk paket mandiri, jalankan `pnpm cli:pack` lalu `npm install --global ./tampiloka-cli-1.0.0.tgz`.

`prepack` menyalin sumber template yang dapat dipakai dan paket bersama ke dalam arsip. Arsip tidak memerlukan checkout monorepo di mesin tujuan. Tidak ada paket npm publik yang diasumsikan sudah terbit.

```sh
tampiloka create kopi-senja
tampiloka create menu --template cafe --modules catalog --yes
tampiloka create rupa --template commerce --preset atelier --level store --yes
tampiloka list
tampiloka presets commerce
tampiloka doctor --dir ./rupa
```

Proyek yang dibuat mandiri: cafe memakai alur generator yang sudah ada; commerce, school, dan booking mendapat salinan paket bersama dengan dependensi `file:`. CLI tidak menyalin rahasia, database lokal, `node_modules`, atau hasil build. Folder yang sudah ada tidak pernah ditimpa.

Cafe `--modules catalog` membuat menu hanya-baca dari `content/menu.json` tanpa database demo; jalankan `npm run dev`. Preset `--preset catalog` tetap menyediakan permintaan pelayan dan memakai demo transaksi. Ganti dan periksa konten contoh sebelum publikasi. Opsi `--modules` tidak dapat digabung dengan `--preset`.

Operations masih `planned`. `tampiloka list` menampilkannya sebagai direncanakan; `presets operations` dan `create --template operations` tetap ditolak sampai standalone dan alur inti diverifikasi. Kontrak yang disiapkan mencakup preset food/retail/supplies, mode inventory/retail/full, serta tema sand/forest/ink. Implementasi generator dan doctor sudah ada untuk verifikasi internal, tetapi family belum disertakan dalam payload paket publik. Lihat [panduan Operations](../../templates/operations/README.md).

## Tingkatan CLI Operations

Generator menyediakan tingkatan berikut, terpisah dari preset usaha dan tema:

- `inventory` — **Stok saja** (default): persediaan multilokasi, pengiriman, penerimaan dan opname; harga dan transaksi kasir dinonaktifkan.
- `retail` — **Stok + harga + kasir**: fitur stok, pengaturan harga, transaksi penjualan dan pembayaran; promosi dan profil pajak tambahan dinonaktifkan.
- `full` — opsi lengkap yang tetap didukung: stok, harga, kasir, promosi dan profil pajak.

Saat Operations tersedia, wizard akan meminta tingkatan dan tema. Untuk otomatisasi, gunakan `--template operations --level inventory` atau `--template operations --level retail`; tanpa `--level` memakai `inventory`. ID level lama tetap berlaku.

Operations masih `planned`; `create` publik tetap ditolak sampai verifikasi standalone dan rilis selesai. Pilihan ini diuji melalui fixture generator internal, bukan bukti ketersediaan CLI publik. Demo tetap memakai mode lengkap secara default agar semua fitur dapat ditinjau.

## Proyek Cafe dan landing klien

```sh
tampiloka new-cafe kedai-senja --name 'Kedai Senja' --theme editorial \
  --color '#8C3B24' --logo https://cdn.example.test/kedai.png \
  --whatsapp 628123456789 --email halo@example.test --outlets outlets.json --yes
```

`new-cafe` memilih preset `menu-order-cashier`. Gunakan `--preset` untuk
paket lain atau `--modules catalog` untuk menu baca-saja. Argumen proyek menjadi
slug dan folder. `outlets.json` berisi daftar objek `slug`, `name`, `timezone`
(zona IANA, bawaan `Asia/Jakarta`), dan `address`. Outlet pertama menjadi outlet
POS. CLI mengirim semua outlet yang terdaftar ke Core. Untuk mengubah judul,
deskripsi, tautan, tema, warna, dan gaya landing, edit `landing/site.json`
dan `landing/style.css`. `--landing` bisa membaca JSON awal untuk `headline`,
`description`, dan `links` (daftar objek `label` dan `url` HTTPS).

## Publikasikan ke Cloudflare staging

Jalankan perintah ini melalui `infisical run` dengan konfigurasi Tampiloka
staging yang sudah diverifikasi. Tetapkan `TAMPILOKA_IDENTITY_URL`,
`CLIENT_LANDING_PROVISIONING_KEY`, dan `TAMPILOKA_IDENTITY_ADMIN_TOKEN`
di environment runtime. Token harus aktif dan berasal dari owner/admin organisasi
dengan email terverifikasi. Untuk deployment, sediakan `CLOUDFLARE_ACCOUNT_ID`,
`CLOUDFLARE_API_TOKEN`, `TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID`, dan
`TAMPILOKA_STAGING_DOMAIN_SUFFIX`. Scope token Cloudflare pada akun dan zona
staging dengan izin baca zona/DNS serta pengelolaan Worker. Akun memerlukan
subdomain `workers.dev` untuk smoke versi sebelum memasang domain kustom.

```sh
tampiloka deploy --dir ./kedai-senja --org org_contoh \
  --domain kedai-senja.clients-staging.example.test --preflight --json
```

Preflight membaca ID publik proyek, outlet dan layanan dari Core tanpa mengubah
Cloudflare atau Identity. Untuk Cafe, buat dan build app Node dari
[tampiloka-cafe](https://github.com/soezyxstt/tampiloka-cafe) dengan
`pnpm new-cafe --slug kedai-senja --config /path/kedai-senja/config/cafe.json`.
Gunakan konfigurasi backend dari hasil preflight, database staging yang sudah
dimigrasi, dan origin HTTPS untuk menjalankan server POS. Set
`TAMPILOKA_CAFE_STAGING_ORIGIN` ke origin backend tersebut dan
`TAMPILOKA_STAGING_PORTAL_ORIGIN` ke origin portal. CLI memeriksa backend
yang telah dijalankan itu sebelum mengubah routing Cloudflare.

```sh
tampiloka deploy --dir ./kedai-senja --org org_contoh \
  --domain kedai-senja.clients-staging.example.test --yes
```

Terminal interaktif menawarkan pilihan hostname dan meminta pengetikan hostname
yang dipilih. CI memerlukan `--domain` dan `--yes`. `--dry-run` menghasilkan
hash build yang deterministik tanpa menghubungi provider. Worker menayangkan
landing, meneruskan rute POS ke backend Cafe yang telah diperiksa, dan
menggunakan origin portal yang tepat untuk akses browser. CLI memeriksa TLS,
hash build, fingerprint konfigurasi Cafe, OAuth, dan snapshot staf yang
diautentikasi untuk outlet yang dimaksud sebelum melaporkan sukses. `--landing-only` memilih publikasi profil untuk proyek tanpa backend
POS. Gunakan proyek terpisah untuk jalur itu. Tipe layanan, organisasi dan origin
yang terdaftar bersifat tetap bagi satu ID proyek.

Jalankan ulang perintah yang sama jika ada respons provider yang hilang. CLI
memeriksa state Cloudflare/Core dan mengenali versi dari hash build. Jika
registrasi Core mungkin sudah tersimpan, CLI mempertahankan rute dan melanjutkan
verifikasi pada pengulangan. Setelah update berhasil, `tampiloka rollback`
dengan opsi akun, organisasi, dan domain yang sama mengaktifkan versi Worker
staging sebelumnya dan memeriksa kembali origin portal, snapshot staf untuk outlet yang tepat,
dan fingerprint konfigurasi yang tersimpan pada versi Worker tujuan.
Cloudflare tidak memberikan bukti siapa yang membuat suatu attachment domain
saat operasi upsert, sehingga kegagalan deploy mempertahankan rute staging.
Database, outlet, registrasi
Identity dan build pada hosting backend memiliki lifecycle masing-masing.
Serialkan deployment satu proyek pada satu runner. Jika proses dihentikan
mendadak, hapus direktori kosong `.tampiloka-deploy.lock` hanya setelah
memastikan proses sebelumnya sudah berhenti.

### Deploy POS baru di Cloudflare Containers

Siapkan checkout `tampiloka-cafe` yang memuat endpoint kesiapan POS dan jalankan
`corepack pnpm install --frozen-lockfile` di checkout itu. Jalur ini membutuhkan
Node 22.18+, Git, Docker berjalan, Wrangler 4.154.0 dari lockfile Cafe, dan akun
Cloudflare staging yang mendukung Containers, Durable Objects, Workers, dan
registri image. Siapkan database staging terpisah di Infisical Tampiloka dengan
`TAMPILOKA_INTROSPECTION_API_KEY` serta `TURSO_DATABASE_URL` dan
`TURSO_AUTH_TOKEN` untuk Turso, atau `DATABASE_URL` untuk PostgreSQL yang
sudah dimigrasi dan memiliki catatan kepemilikan di bawah. Siapkan
`CAFE_MEDIA_SECRET` minimal 32 byte. Untuk S3 privat, atur `S3_ENDPOINT` (HTTPS),
`S3_BUCKET`, `S3_ACCESS_KEY_ID` dan `S3_SECRET_ACCESS_KEY`. Untuk UploadThing
privat, atur `UPLOADTHING_TOKEN` dan izinkan penggantian ACL per unggahan.
Tetapkan juga `TAMPILOKA_STAGING_PORTAL_ORIGIN`. Gunakan token
Cloudflare yang berwenang menerbitkan Worker, Container, dan image pada akun itu.

```sh
tampiloka new-cafe kedai-senja --database turso --outlets outlets.json --yes
tampiloka deploy --dir ./kedai-senja --org org_contoh \
  --domain kedai-senja.clients-staging.example.test --yes \
  --cafe-source ../tampiloka-cafe --cafe-ref <sha-commit-cafe> --init-database
```

`--cafe-source` memilih build dan deploy backend dari Git. `--cafe-ref`
memilih SHA penuh, dengan HEAD checkout sebagai bawaan. CLI mengarsipkan commit
itu, menambahkan konfigurasi, menu, meja, dan aset publik klien, serta membangun
image Node dari digest dan lockfile yang dipatok. Periksa isi katalog klien sebelum
menjalankan `--init-database`. Flag itu membuat skema dan katalog dalam satu
transaksi pada database Turso staging yang kosong, termasuk ruang, meja, token
QR, dan binding kepemilikan. Pada setiap start, backend memeriksa ID proyek,
organisasi, layanan, outlet Core, tenant dan outlet database, serta versi skema.
Deploy ulang mempertahankan data untuk binding dan versi skema yang sama.
Gunakan katalog, meja, dan token QR milik klien sebelum inisialisasi. Setelah
verifikasi kesiapan dan izin outlet, operator dapat mengaktifkan pesanan melalui
database staging yang sudah terikat. Ubah `outlets.accepting_orders` hanya untuk
ID tenant dan outlet database yang tercatat pada baris `tampiloka_cafe_owner`.

Buka **Buka kasir di Portal Tampiloka** dari landing, masuk dengan Identity, lalu
pilih bisnis, layanan Cafe, dan outlet utama saat Portal menampilkan pilihan.
Untuk bisnis dengan beberapa outlet, gunakan versi Portal yang mendukung
pemilihan outlet. Staf memerlukan penugasan yang tepat di Core. Satu backend
terikat pada satu outlet. Jalur ini memakai kasir di Portal dan backend
transaksional Cafe.

**Migrasi database.** Database berisi data yang belum memiliki catatan
kepemilikan ditolak meski slug cocok. Cadangkan dan uji pemulihan data asal.
Untuk Turso lama, siapkan database khusus yang kosong melalui
`--init-database`, lalu impor data yang sudah diverifikasi dengan
mempertahankan catatan kepemilikan tujuan dan ID tenant/outlet yang tepat.
Untuk PostgreSQL, operator database harus membuktikan kepemilikan database
khusus dan memigrasikan skema Cafe di `public` sebelum adopsi offline.
Jalankan image yang telah diverifikasi dengan `DATABASE_PROVIDER=postgresql`
dan `--schema-version` untuk mencetak fingerprint PostgreSQL tanpa koneksi.
Saat pemeliharaan, berikan binding Core dan koneksi database melalui
runtime Infisical dan jalankan image dengan `--adopt-postgres`. Perintah ini
membandingkan skema PostgreSQL aktual dengan skema Cafe pada image dan
memeriksa ID tenant/outlet sebelum menulis catatan kepemilikan dalam satu
transaksi. Catatan lama dengan fingerprint SQLite hanya dapat dinaikkan lewat
langkah eksplisit ini jika seluruh binding dan skema PostgreSQL cocok.
`--check-postgres` memeriksa database yang sudah terikat, tanpa mengubah data
atau menjalankan server.

Jika fingerprint skema PostgreSQL berubah, cadangkan database lalu uji
migrasi dan pemulihan secara terpisah. Gunakan database tujuan yang sudah
diverifikasi untuk versi skema baru. Simpan database asal selama masa
rollback. Startup menolak marker yang berbeda, termasuk saat nama outlet
dan slug cocok.

Backend Container memakai Worker internal per rilis dengan service binding ke
landing. CLI menjalankan build dan deploy backend sebelum menerbitkan landing,
kemudian memeriksa identitas rilis yang dibangun ke dalam aplikasi Next dan
binding Identity pada URL verifikasi sebelum mengaktifkan domain. Rollback
memverifikasi identitas rilis yang tercatat pada versi tujuan. Token dan nilai database hanya dikirim melalui environment
dan stdin runtime. Setelah rotasi secret, gunakan nilai baru untuk
`--cafe-runtime-revision` sehingga konfigurasi rilis sebelumnya tetap dapat
dipakai untuk rollback. Jika deploy backend terputus setelah Worker dibuat tetapi
Container belum tersedia, gunakan revisi baru untuk mencoba lagi tanpa mengganti
backend yang masih aktif. Rilis backend sebelumnya tetap ada untuk rollback
Worker. Kelola retensi image dan aplikasi Container di akun staging setelah rilis
lama keluar dari jendela rollback.

Tambahkan `--native-pos` pada deploy proyek Cafe untuk mengizinkan kasir di
aplikasi native Tampiloka. Sertakan flag pada setiap deploy yang memerlukan
akses native. Worker hanya membuka GET dan POST snapshot staf untuk origin
Capacitor dan Tauri yang terdaftar di Core. Aplikasi mengirim access token
workspace serta ID outlet dan layanan tanpa cookie. Backend Cafe tetap
memverifikasi token dan penugasan staf untuk outlet yang terikat pada proyek.
Portal web tetap memakai URL dan konfigurasi asalnya.

Untuk proyek dengan server Node yang sudah berjalan, gunakan
`TAMPILOKA_CAFE_STAGING_ORIGIN` tanpa `--cafe-source`.
