# Tampiloka Templates

Satu monorepo untuk membuat proyek klien dari template yang bisa dipakai ulang. Cafe, commerce, school, dan booking punya alur pelanggan, ruang kerja staf, preset, konfigurasi, dan tes sendiri. CLI memilih template serta kelengkapannya, lalu membuat proyek mandiri.

Demo template tersedia melalui tautan berikut.

| Template ID | Status CLI | Entri katalog demo |
| --- | --- | --- |
| `commerce` | `available` | Ada: [demo](https://ecommerce.tampiloka.site) |
| `cafe` | `available` | Ada: [demo](https://cafe.tampiloka.site) |
| `school` | `available` | Ada: [demo](https://school.tampiloka.site) |
| `booking` | `available` | Ada: [demo](https://booking.tampiloka.site) |
| `operations` | `planned` | Belum ada |
| `dashboard` | `planned` | Belum ada |

Status CLI berasal dari registry; entri katalog menunjukkan konfigurasi publikasi, bukan jaminan kesehatan demo yang sedang berjalan. Galeri publik ada di [tampiloka.site/templates](https://tampiloka.site/templates); sumber dan aturan publikasinya dijelaskan di [panduan katalog demo](docs/public-demo-catalog.md).

Demo memakai data contoh. Konfigurasi produksi punya database dan rahasia sendiri. Demo commerce menyimpan data pada server dalam sesi terpisah untuk tiap pengunjung; demo cafe mempertahankan runtime lokal browser yang sudah ada. Jangan memakai database demo untuk klien.

## Mulai

Gunakan Node.js 22.18 atau lebih baru. Node.js 24 dipakai dalam CI.

```sh
git clone https://github.com/soezyxstt/tampiloka-templates.git
cd tampiloka-templates
npm install --global pnpm@10.28.2
pnpm install --frozen-lockfile
pnpm tampiloka list
```

Jalankan salah satu demo keluarga dari root; tidak ada perintah galeri lokal di repo ini:

```sh
pnpm dev:commerce
pnpm dev:cafe
pnpm dev:school
pnpm dev:booking
```

Commerce berjalan di `http://127.0.0.1:5174` dengan API lokal pada port `8787`. Perintah dev menyiapkan SQLite lokal. Cafe demo berjalan di `http://127.0.0.1:4173`. School dan booking sama-sama memakai port 5176 secara default, jadi jalankan bergantian. Lihat README masing-masing untuk konfigurasi dan batasannya.

## Satu CLI

Saat berada di monorepo, gunakan `pnpm tampiloka`. Untuk perintah global dari folder mana pun:

```sh
npm install --global ./packages/cli
cd ..
tampiloka create kopi-senja
```

Wizard menanyakan template, preset, nama brand, WhatsApp, serta pilihan desain yang berlaku. CLI dapat dipakai tanpa pertanyaan:

```sh
tampiloka create kopi-senja --template cafe --preset full --theme editorial --name "Kopi Senja" --yes
tampiloka create rupa --template commerce --preset atelier --level store --name "Rupa" --yes
tampiloka create katalog-brand --template commerce --level whatsapp --whatsapp 628123456789 --yes
tampiloka create toko-ramai --template commerce --preset market --level advanced --card framed --button solid --yes
tampiloka presets commerce
tampiloka doctor --dir ./rupa
```

`--out /path/ke/clients` memilih folder induk. `--dry-run` menampilkan pilihan tanpa menulis file. `--json` menghasilkan data untuk skrip. CLI menolak nama/path yang tidak aman, template yang belum dibuat, opsi yang salah, dan folder yang sudah ada. Jika pembuatan gagal, CLI menghapus folder sementara miliknya.

Untuk memasang CLI pada mesin tanpa checkout monorepo:

```sh
pnpm cli:pack
npm install --global ./tampiloka-cli-1.0.0.tgz
```

Arsip membawa sumber cafe, commerce, school, booking, registry, dan paket bersama yang dibutuhkan. Paket ini belum diasumsikan terbit di npm.

## Tingkat fitur commerce

| Fitur | `catalog` | `whatsapp` | `store` | `advanced` |
| --- | :---: | :---: | :---: | :---: |
| Produk, pencarian, filter, detail, varian | Ya | Ya | Ya | Ya |
| Keranjang dan daftar favorit |  | Ya | Ya | Ya |
| Daftar belanja ke WhatsApp |  | Ya |  |  |
| Checkout dan riwayat pesanan |  |  | Ya | Ya |
| Transfer manual dan COD |  |  | Ya | Ya |
| Produk, stok, pelanggan, dan laporan staf |  |  | Ya | Ya |
| Kupon |  |  |  | Ya |
| Gateway Midtrans |  |  |  | Ya, perlu kunci provider |
| Retur dan ulasan pembeli |  |  |  | Ya |

Server memeriksa level fitur. Menyembunyikan tombol saja tidak cukup. Harga, ongkir, kupon, stok, dan perubahan status pesanan berasal dari server. Demo memakai simulasi pembayaran yang jelas; toko nyata memakai konfigurasi dan kredensial provider sendiri.

`advanced` adalah toko milik satu bisnis. Fitur multi-penjual seperti komisi seller, pencairan escrow, sengketa antarpihak, dan logistik marketplace belum menjadi bagian template. Rincian alur, endpoint, status, dan batas pembayaran ada di [panduan commerce](templates/commerce/docs/api.md).

## Desain terpisah dari fitur

| Pilihan | Nilai |
| --- | --- |
| Preset / layout commerce | `editorial`, `market`, `atelier`, `compact` |
| Warna contoh | `sand`, `ink`, `forest` |
| Kartu produk | `open`, `framed`, `soft` |
| Tombol utama | `solid`, `outline` |
| Tema cafe | `boxy`, `rounded`, `editorial`, `playful`, `airy` |

Preset menyediakan titik awal. `--layout`, `--theme`, `--card`, dan `--button` dapat mengubah pilihan secara terpisah. Warna contoh bukan aturan dari design kit. Klien tetap punya warna, font, logo, foto, dan nada bahasanya sendiri. `website-design-kit` mengarahkan susunan konten, alur baca, perilaku responsif, komponen, dan ulasan visual.

Empat layout commerce punya susunan yang berbeda: editorial membuka dengan foto dan koleksi; market menonjolkan kategori serta grid padat; atelier memakai galeri pilihan; compact memakai baris belanja cepat. Ruang kerja staf tetap memakai letak aksi dan alur tugas yang tetap.

## Struktur

| Folder | Fungsi |
| --- | --- |
| `packages/cli` | `tampiloka create`, daftar preset, dan doctor |
| `packages/registry` | Template, status, preset, level, dan manifest |
| `packages/ui-core` | Tombol, field, dialog Radix, dan motion bersama |
| `packages/theme-engine` | Pilihan komposisi dan token brand terpisah |
| `packages/shared-utils` | Format rupiah, slug, dan bantuan tampilan |
| `packages/config` | Aturan TypeScript bersama |
| `templates/cafe` | Source cafe lengkap beserta semua tes dan demo lama |
| `templates/commerce` | Storefront, staf, Worker, Turso, dan tes commerce |
| `templates/school` | Situs pendidikan, pendaftaran, dan ruang belajar |
| `templates/booking` | Pemesanan layanan dan ruang staf |
| `templates/dashboard` | Rencana; belum ditawarkan CLI |
| `design-kit` | Panduan pemakaian serta rujukan design kit utama |

## Proyek klien

CLI menyalin source template dan paket bersama yang memang dibutuhkan. Dependensi `workspace:*` berubah menjadi `file:./packages/...` pada commerce, sehingga proyek klien tetap berjalan sendiri. Cafe mempertahankan generator serta npm lockfile yang sudah teruji. CLI tidak menyalin `node_modules`, `.git`, data lokal, rahasia, atau hasil build.

Proyek klien tidak menerima pembaruan induk secara otomatis. Catat versi asal di `tampiloka.project.json`, lalu terapkan perbaikan yang dibutuhkan lewat commit yang bisa ditinjau. Cara ini menjaga perubahan khusus klien dari perubahan serentak yang tidak diuji.

## Pengujian

```sh
pnpm test:cli
pnpm test:registry
pnpm --filter @tampiloka/template-commerce test
pnpm --filter @tampiloka/template-cafe test
pnpm typecheck
pnpm build:commerce
pnpm build:cafe
```

`pnpm build` juga membangun aplikasi Next.js cafe. Tes browser commerce berjalan dengan `pnpm --filter @tampiloka/template-commerce test:e2e`; tes browser cafe tersedia di `templates/cafe/tests`. Jalankan alur pelanggan sampai staf, bukan hanya build.

## Deploy

`tampiloka new-cafe` membuat proyek Cafe/POS dan landing bermerek sendiri.
`tampiloka deploy` menerbitkan Worker staging, memasang domain yang dipilih,
menghubungkan backend Cafe HTTPS yang sudah berjalan, dan memverifikasi
registrasi Core. Lihat [panduan CLI](packages/cli/README.md#publikasikan-ke-cloudflare-staging).

Cloudflare Workers menjalankan Commerce, School, dan Booking. Tiap demo memakai satu database Turso libSQL. Proyek klien memakai database milik klien dan `DEMO_MODE=false`. Jalankan migrasi dengan URL dan token khusus database di lingkungan server. Development lokal dan tes memakai SQLite. Lihat [panduan pemindahan data dan rilis](docs/turso-cutover.md).

Cafe tetap memakai proyek Pages dan domain demo yang sudah ada. Konfigurasi build setelah migrasi harus menunjuk `templates/cafe` atau menjalankan `pnpm build:cafe` dari root. Hasilnya berada di `templates/cafe/dist-demos`.

## Menambah template

1. Buat aplikasi mandiri di `templates/<id>` dan tambahkan `template.json`.
2. Definisikan preset, konfigurasi, alur utama, dan tesnya.
3. Tambahkan entri registry dengan status `planned` selama belum bisa dipakai.
4. Dukung generator, build, typecheck, dan uji alur pelanggan/staf.
5. Ubah status menjadi `available` setelah proyek hasil CLI juga bisa berjalan.

Jangan memindahkan aturan bisnis cafe ke paket global untuk dipakai commerce. Bagikan komponen dan fungsi yang benar-benar sama; simpan transaksi serta aturan tiap sistem di templatenya.

### Deployment otomatis demo

Perubahan sumber demo di `main` memicu `.github/workflows/release-demos.yml` untuk menguji, membangun, lalu menerbitkan Cafe Pages serta Worker commerce, school, dan booking. Setiap rilis mencatat identitas build dan bukti pengujian alur pelanggan/staf di alamat publik. Galeri dimiliki repository marketing; katalog diterbitkan terpisah melalui `.github/workflows/publish-catalog.yml` setelah [bukti rilis](docs/catalog-release-evidence.md) cocok. Workflow rilis juga dapat dijalankan manual dari `main`.

Workflow rilis membutuhkan repository secrets `CLOUDFLARE_ACCOUNT_ID` dan `CLOUDFLARE_API_TOKEN` yang berwenang menerbitkan Worker dan project Pages terkait. Simpan tiga token database dalam `TURSO_BOOKING_AUTH_TOKEN`, `TURSO_COMMERCE_AUTH_TOKEN`, dan `TURSO_SCHOOL_AUTH_TOKEN`. Rilis memeriksa skema Turso dan riwayat migrasi sebelum mengganti Worker. Kegagalan bukti rilis mempertahankan entri katalog keluarga tersebut dari rilis sebelumnya. Saat mengadopsi workflow ini, nonaktifkan deployment Git otomatis Cafe dari repository lama agar tidak menimpa build yang sudah diverifikasi.

## School & Learning Center

`school` supports exam preparation, language courses, skills training, and institutions, from profile to Full enrollment/operations.

```sh
pnpm tampiloka create prima-academy --template school --preset exam-prep --level full --layout course-discovery --theme cobalt --yes
pnpm dev:school
pnpm test:school
```

Read [school setup and limits](templates/school/README.md). The standalone generator is available; public catalog metadata contains school demo URLs and hosted previews. Check the deployed release separately.
## Appointment booking

`booking` now has a server-backed implementation. Generate medical, aesthetic, detailing, or consulting projects independently from their Catalog / WhatsApp / Booking / Full level, layout and palette. Run `pnpm dev:booking` for the isolated public demonstration. See [`templates/booking/README.md`](templates/booking/README.md) for setup, architecture, verification and merchant-specific payment limitations. Public catalog readiness remains separate from template availability.

### Database dan penyimpanan objek

`create` menerima pilihan independen `--database turso|d1|postgresql` dan
`--object-storage uploadthing|s3`. Bawaan Cafe adalah PostgreSQL, sedangkan
Commerce, Booking, dan School memakai D1; penyimpanan objek bawaan adalah S3
(termasuk layanan kompatibel seperti R2). Contoh:

```sh
tampiloka create toko --template commerce --database turso --object-storage s3 --yes
```

Pilihan disimpan di `config/storage.json`. Isi variabel server dan rahasia sesuai
panduan proyek yang dihasilkan, siapkan resource milik klien, lalu jalankan migrasi
untuk provider yang dipilih. `tampiloka doctor --dir toko` memeriksa konfigurasi dan
keberadaan variabel pada environment proses; secret yang hanya tersimpan di platform
deploy tidak dapat diverifikasi olehnya. Jangan memasukkan kredensial ke repositori.

S3 menerima endpoint kompatibel, termasuk Neon dan Cloudflare R2. Gunakan bucket
privat; UploadThing memerlukan izin override ACL agar upload dapat disimpan privat.
Untuk Cafe, D1 memakai snapshot atomik dengan batas 1.500.000 byte per outlet dan
memerlukan runtime Node dengan `node:sqlite`. Pemilihan storage tidak membuka gate
autentikasi atau pembayaran live Cafe; lihat [batas runtime Cafe](templates/cafe/docs/runtime.md).

Verifikasi storage dilakukan dengan tes Node berurutan: generator/konfigurasi,
registry/catalog, adapter, backend Worker, PostgreSQL lokal melalui PGlite, dan
lifecycle SQLite/D1 Cafe. Typecheck keempat keluarga dan lint desain juga lulus.
Build penuh, browser suite, transport provider hosted dan deployment tidak dijalankan
dalam pekerjaan ini untuk membatasi penggunaan resource. Tes lokal tidak menggantikan
verifikasi layanan dan deployment milik klien.

Operations (`templates/operations`) is planned; its implementation is present, while standalone and runtime verification remain pending. See [Operations](templates/operations/README.md).
