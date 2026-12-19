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

### Token QR meja

Token QR adalah satu-satunya bukti bahwa tamu berada di meja itu. Production
(`tampiloka-cafe`) menolak token yang lebih pendek dari 22 karakter URL-safe
atau berisi kurang dari 10 karakter berbeda. Bila ada token lemah, seeding
katalog gagal dan endpoint kesiapan tidak pernah siap, sehingga seluruh POS
klien tidak berjalan.

`new-cafe` dan `create --template cafe` menulis token acak baru untuk setiap
meja di `content/tables.json` (`crypto.randomBytes(16).toString('base64url')`,
22 karakter). Token contoh di template tidak pernah disalin, jadi setiap klien
memiliki token sendiri. `tampiloka doctor` dan `npm run catalog:validate`
memeriksa aturan yang sama untuk semua meja di berkas, termasuk meja nonaktif,
dan hanya menyebut ID meja, tidak pernah nilai token. Token lemah gagal bila
menu sudah berisi konten klien (`sample: false`) dan hanya menjadi peringatan
selama menu masih contoh. Pemeriksaan ini hanya membaca berkas; token yang
sudah tersimpan di database tidak terlihat oleh doctor.

`tampiloka deploy --cafe-source` memeriksa `content/tables.json` sebelum
perubahan provider apa pun dan berhenti bila ada token lemah.

Rotasi token untuk klien yang sudah ada:

1. Jalankan `tampiloka doctor --dir <proyek>` untuk melihat ID meja yang lemah.
2. Ganti token lemah di `content/tables.json` dengan
   `npm run cafe -- rotate-table-tokens` (coba `--dry-run` dulu). Token yang
   sudah kuat tidak diubah, jadi QR yang sudah dicetak untuk meja itu tetap
   berlaku. Proyek lama tanpa perintah itu dapat menjalankan skrip berikut dari
   folder proyek; skrip ini hanya mencetak ID meja:

   ```sh
   node -e "const fs=require('fs'),c=require('crypto');const p='content/tables.json',d=JSON.parse(fs.readFileSync(p,'utf8'));const weak=t=>typeof t!=='string'||t.length<22||/^[A-Za-z0-9_-]+$/.test(t)===false||new Set(t).size<10;const ids=[];for(const t of d.tables)if(weak(t.qrToken)){let n;do n=c.randomBytes(16).toString('base64url');while(weak(n));t.qrToken=n;ids.push(t.id);}fs.writeFileSync(p,JSON.stringify(d,null,2)+'\\n');console.log('Diganti: '+(ids.join(', ')||'tidak ada'))"
   ```

3. Database yang sudah diinisialisasi menyimpan token sendiri; berkas JSON
   hanya dipakai saat inisialisasi. Untuk Turso, salin token dari berkas ke
   database dengan kredensial dari runtime Infisical klien itu (production
   memakai `--env prod`):

   ```sh
   infisical run --env staging --path <folder-klien> -- npm run cafe -- sync-table-tokens-to-db --dry-run
   infisical run --env staging --path <folder-klien> -- npm run cafe -- sync-table-tokens-to-db
   ```

   Perintah ini membaca `TURSO_DATABASE_URL` dan `TURSO_AUTH_TOKEN` dari
   environment, mencari outlet dari slug di `config/cafe.json`, lalu menjalankan
   `UPDATE tables SET qr_token = ? WHERE id = ? AND outlet_id = ?` dengan
   parameter terikat dalam satu transaksi, hanya untuk meja yang tokennya
   berbeda. Keluaran hanya berisi ID meja; token dan kredensial tidak pernah
   dicetak. Proyek lama dapat menyalin `scripts/sync-table-tokens.mjs` dan
   `scripts/table-tokens.mjs` dari template ini ke folder `scripts/` lalu
   menjalankan `node scripts/sync-table-tokens.mjs --dry-run`. Untuk
   PostgreSQL, jalankan query yang sama dengan parameter terikat (`$1`, `$2`,
   `$3`) melalui klien database biasa; jangan menempelkan token ke log atau
   tiket.
4. Cetak ulang QR meja yang tokennya berubah. QR lama berhenti berlaku.
5. Jalankan `tampiloka doctor` lagi, lalu deploy ulang.

Override darurat: `tampiloka deploy ... --allow-weak-table-tokens`. Flag ini
mengatur `TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS=1` pada variabel POS (Workers dan
Containers) dan pada langkah inisialisasi database, sehingga production hanya
mencatat peringatan dan tetap berjalan dengan token lemah. CLI tidak pernah
mengaturnya tanpa flag. Variabel lingkungan
`TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS` saja tidak cukup: bila variabel itu ada
tanpa flag, deploy ditolak agar override tidak aktif tanpa sengaja. Override
mengubah ID rilis, jadi deploy ulang tanpa flag benar-benar menerbitkan rilis
baru yang menegakkan aturan lagi. Flag juga boleh dipakai saat token di berkas
sudah kuat tetapi token di database belum disinkronkan. Pakai hanya untuk
memulihkan POS yang mati sementara token sedang dirotasi, lalu deploy ulang
tanpa flag.

## Publikasikan ke Cloudflare staging

Jalankan perintah ini melalui `infisical run` dengan konfigurasi Tampiloka
staging yang sudah diverifikasi. Tetapkan `TAMPILOKA_IDENTITY_URL=https://auth-staging.tampiloka.site`
dan sediakan `CLIENT_LANDING_PROVISIONING_KEY` melalui Infisical. Core staging
harus sudah mendaftarkan klien publik `tampiloka-deploy-cli`.

CLI membuka browser default pada perangkat yang sama. Masuk dengan akun
owner/admin organisasi tujuan yang memiliki email terverifikasi, lalu setujui
permintaan akses. CLI menerima callback lewat port loopback sementara dan
menukar kode dengan PKCE S256. Access token berlaku paling lama 15 menit dan
tetap di memori proses. Jika token hampir habis saat deployment masih berjalan,
CLI membuka browser lagi. `--dry-run` tidak memerlukan login. Pemanggil
otomasi yang sudah memiliki access token OAuth berdurasi singkat dapat
meneruskannya sebagai `TAMPILOKA_IDENTITY_ADMIN_TOKEN` hanya untuk proses CLI.

Untuk deployment, sediakan `CLOUDFLARE_ACCOUNT_ID`,
`CLOUDFLARE_API_TOKEN`, `TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID`, dan
`TAMPILOKA_STAGING_DOMAIN_SUFFIX`. Scope token Cloudflare pada akun dan zona
staging. Gunakan Workers Scripts Write pada akun staging untuk inventaris dan
pembuatan Worker, unggahan dan pembacaan versi, deployment, subdomain Worker,
serta custom domain.
Pada zona tujuan, gunakan Zone Read, DNS Read, dan Workers Routes Write untuk
membaca route dan memasang domain kustom. Akun memerlukan subdomain
`workers.dev` untuk smoke versi sebelum memasang domain kustom.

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

Pada deploy pertama, CLI memeriksa inventaris dan rute, lalu memakai
[Create Worker](https://developers.cloudflare.com/api/resources/workers/subresources/beta/subresources/workers/methods/create/)
dengan `workers.dev` dan URL preview nonaktif.
[Cloudflare menolak nama yang sudah dipakai](https://developers.cloudflare.com/workers/platform/infrastructure-as-code/#cloudflare-rest-api).
CLI menyimpan bukti reservasi dalam `$XDG_STATE_HOME/tampiloka/landing-workers`
(bawaan `~/.local/state/tampiloka/landing-workers`). Gunakan state lokal yang
sama saat mengulang deploy pertama. CLI mengunggah modul sementara yang hanya
mengembalikan HTTP 404 ke ID Worker yang dicatat, lalu membaca kembali modul,
anotasi, dan daftar binding kosong sebelum mengaktifkannya melalui API deployment.
CLI memastikan Worker tetap privat sebelum mengunggah versi landing, kemudian
memakai URL preview untuk memverifikasi versi sebelum mengaktifkannya dan
memasang domain. Rollback hanya memilih rilis landing.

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

### Deploy production (`--env production --confirm-production`)

`--env` hanya menerima `staging` (bawaan) atau `production`; hanya berlaku
untuk `deploy`, `adopt-turso`, dan `rollback`. Nilai `prod` bukan ID CLI —
itu hanya slug Infisical untuk production. Setiap pemanggilan
`--env production`, termasuk `--dry-run` dan `--preflight`, wajib memakai
`--confirm-production`; live deploy production juga wajib
`--domain <hostname>` dan `--yes` eksplisit (tanpa prompt interaktif).
`--confirm-production` tanpa `--env production` ditolak.

Variabel production (nama saja; nilai hanya lewat runtime Infisical):
`TAMPILOKA_PRODUCTION_DOMAIN_SUFFIX`, `TAMPILOKA_PRODUCTION_PORTAL_ORIGIN`,
`TAMPILOKA_PRODUCTION_CLOUDFLARE_ZONE_ID`, dan
`TAMPILOKA_CAFE_PRODUCTION_ORIGIN` untuk backend Cafe terhubung.
`TAMPILOKA_IDENTITY_URL` tetap satu variabel bersama, tetapi nilainya harus
persis `https://auth.tampiloka.site` untuk production (staging persis
`https://auth-staging.tampiloka.site`); issuer lain ditolak sebelum provider
mana pun dihubungi. Jalankan CLI dengan `infisical run --env prod ...` agar
slug Infisical cocok dengan `--env production` (staging memakai
`--env staging`); receipt Turso mengikat scope ini dan gagal tertutup bila
tidak cocok. Nama sumber daya production terpisah secara struktural:
Worker landing `tl-prd-*`, Worker POS `tl-pos-prd-*`, database Turso
`tl-prd-*` (staging: `tl-stg-*`/`tl-pos-stg-*`).

Prasyarat production: klien publik `tampiloka-deploy-cli` terdaftar di
Identity production, sign-in web production mengembalikan redirect OAuth
tertanda, portal production terdaftar sebagai origin klien Cafe,
`CLIENT_LANDING_PROVISIONING_KEY` production tersedia, serta zona dan token
Cloudflare production aktif dengan scope per zona yang direkomendasikan.
Perubahan perilaku yang disengaja: URL Identity staging nonstandar tidak
lagi diterima.
Adopting `--env` causes a one-time staging Cafe Worker release-hash rotation (same Turso DB & credentials reused; legacy staging receipts remain readable for rollback).

### Deploy POS staging di Cloudflare Workers

Gunakan `--cafe-runtime workers` dengan `--cafe-source` dan SHA commit Cafe yang
memuat `apps/starter/wrangler.pos.jsonc` dan entrypoint privat `CafeBackend`.
Pilih `database: "turso"` dan
`objectStorage: "s3"` dengan bucket R2 privat. CLI memasang dependensi dari
lockfile Cafe, memverifikasi kepemilikan database sebelum upload, dan
menerbitkan backend yang hanya melayani lewat service binding `CafeBackend`.
CLI memeriksa `workers.dev`, preview URL, custom domain, dan Workers Routes
pada zona tujuan. Token memerlukan izin baca Workers Routes pada zona tujuan.
CLI memverifikasi entrypoint dalam arsip Git sebelum upload. Handler HTTP
bawaan mengembalikan 404 untuk setiap permintaan langsung, termasuk melalui
Workers Route di zona lain. Permintaan aset langsung juga melewati handler itu.

CLI menyimpan ID versi yang dikembalikan Wrangler di
`$XDG_STATE_HOME/tampiloka/cafe-workers` (bawaan `~/.local/state/tampiloka/cafe-workers`).
Gunakan state lokal yang sama untuk deploy ulang dan rollback. CLI
mengharuskan satu versi aktif yang cocok dengan catatan tersebut dan memiliki
handler yang diharapkan. Jika catatan hilang, upload terputus tanpa menghasilkan
ID, atau versi aktif berubah, deploy dengan `--cafe-runtime-revision` baru.

Untuk mengulang satu generasi Turso yang sudah disiapkan, sertakan
`--reuse-cafe-worker-version <uuid>` bersama `--turso-generation`. CLI
mengharuskan ID itu cocok dengan catatan upload dan versi privat yang aktif.
Database dan kredensial Turso harus sudah tercatat untuk generasi tersebut.

Jalur ini ditujukan untuk Cloudflare Workers Free. Verifikasi staging dibatasi
pada satu pesanan kasir. Gunakan hasil uji workerd lokal untuk membandingkan
jumlah subrequest dengan batas 50. Ukur CPU terhadap batas 10 ms pada runtime
Cloudflare sebelum memperluas cakupan.

```sh
tampiloka deploy --dir ./kedai-senja --org org_contoh \
  --domain kedai-senja.clients-staging.example.test --yes \
  --cafe-source ../tampiloka-cafe --cafe-ref <sha-commit-cafe> \
  --cafe-runtime workers --provision-turso --native-pos --dry-run --json
```

`--provision-turso` menggunakan alur dan konfigurasi staging di bawah. Untuk
database yang disiapkan terpisah, gunakan `--init-database` saat database
masih kosong. Setiap rilis tetap memerlukan konfigurasi Identity, Portal,
dan secret media seperti di bawah. Jalankan pemeriksaan rencana dengan
`--dry-run` sebelum menjalankan deploy. Katalog yang disajikan di browser
bersifat baca-saja dan staf mengoperasikan kasir di Portal.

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

Pada jalur Containers, `--cafe-source` memilih build dan deploy backend dari Git. `--cafe-ref`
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

#### Buat database Turso saat deploy staging

`--provision-turso` menambahkan pembuatan database dan token ke jalur
`deploy --cafe-source` untuk proyek dengan `database: "turso"`. Opsi ini
mengaktifkan initializer Cafe yang sama. Tetapkan `sample: false` setelah
memeriksa katalog. Deploy tanpa opsi ini tetap menerima URL dan token database
yang sudah disiapkan. Jalur PostgreSQL tetap memakai migrasi dan adopsi di bawah.

Tentukan organisasi dan grup libSQL staging yang sudah ada dengan
`TAMPILOKA_TURSO_ORG` dan `TAMPILOKA_TURSO_GROUP`. Admin atau owner organisasi
menerbitkan token Platform API terbatas ke grup itu dengan scope `read`,
`db:create`, dan `db:mint-token`. Simpan token Platform API sebagai
`TAMPILOKA_TURSO_PLATFORM_TOKEN` di Infisical Tampiloka staging. Token SQL yang
dibuat CLI khusus satu database dan memiliki akses baca-tulis untuk migrasi
dan POS. Hanya token SQL yang dikirim ke Container Cafe.

Konfirmasikan instance HTTPS, UUID proyek, dan folder outlet staging dari
pengaturan proyek Tampiloka. Tetapkan `TAMPILOKA_INFISICAL_DOMAIN`,
`TAMPILOKA_INFISICAL_PROJECT_ID`, dan `TAMPILOKA_INFISICAL_CAFE_PATH`.
Gunakan Bash dan Infisical CLI 0.45.15 atau versi yang mendukung
`secrets-manager secrets create --file /dev/stdin`. Sediakan access token
machine identity **khusus Tampiloka** lewat environment
`TAMPILOKA_INFISICAL_ACCESS_TOKEN`. Identity tersebut memerlukan baca nilai dan
create shared secrets serta delete pada key lock di folder itu. Gunakan folder
khusus satu binding proyek/outlet. Kredensial konvensional
`TURSO_DATABASE_URL` dan `TURSO_AUTH_TOKEN` di folder tersebut menandakan jalur
database yang sudah disiapkan.

Contoh dry run dari checkout monorepo dengan proyek Cafe yang sudah dibuat.
Ganti nilai contoh dengan target staging yang telah dikonfirmasi.

```sh
TAMPILOKA_IDENTITY_URL=https://auth-staging.tampiloka.site \
TAMPILOKA_STAGING_PORTAL_ORIGIN=https://app-staging.tampiloka.site \
TAMPILOKA_STAGING_DOMAIN_SUFFIX=clients-staging.example.test \
TAMPILOKA_TURSO_ORG=tampiloka TAMPILOKA_TURSO_GROUP=staging \
  tampiloka deploy --dir ./kedai-senja --org org_contoh \
    --domain kedai-senja.clients-staging.example.test --yes \
    --cafe-source ../tampiloka-cafe --provision-turso --dry-run --json
```

Dry run hanya membaca konfigurasi lokal dan menampilkan nama database
deterministik. Untuk uji staging sebenarnya setelah target dan izin
dikonfirmasi, jalankan dengan variabel runtime deploy yang diperlukan di
folder yang sama.

```sh
(
  set +x
  unset DEBUG GODEBUG INFISICAL_DEBUG INFISICAL_LOG_LEVEL LOG_LEVEL LOG_FORMAT LOG_DESTINATION
  unset NODE_DEBUG NODE_DEBUG_NATIVE NODE_OPTIONS
  INFISICAL_TOKEN="$TAMPILOKA_INFISICAL_ACCESS_TOKEN" infisical run \
    --silent --log-level=error --log-destination=stderr \
    --domain "$TAMPILOKA_INFISICAL_DOMAIN" --projectId "$TAMPILOKA_INFISICAL_PROJECT_ID" \
    --env staging --path "$TAMPILOKA_INFISICAL_CAFE_PATH" \
    --include-imports=false --secret-overriding=false --expand=false -- \
    env -u DEBUG -u NODE_DEBUG -u NODE_DEBUG_NATIVE -u NODE_OPTIONS \
    tampiloka deploy --dir ./kedai-senja --org org_contoh \
      --domain kedai-senja.clients-staging.example.test --yes \
      --cafe-source ../tampiloka-cafe --provision-turso
)
```

CLI mengikat nama dan ID database Turso pada scope Identity dan Infisical.
Receipt tersimpan di `TAMPILOKA_TURSO_DATABASE_RECEIPT`. Pasangan URL dan token
SQL disimpan sebagai satu nilai `TAMPILOKA_TURSO_DATABASE_CREDENTIALS` agar
keduanya ditulis bersama. CLI memakai kembali pasangan yang valid dan
meneruskannya ke Container lewat pipe. Simpan kedua key tersebut untuk deploy
ulang.

Untuk provisioning Cafe Workers staging dengan nama database yang berbeda,
tambahkan `--cafe-runtime workers --turso-generation <outlet-id>:<id>` ke
perintah `deploy --provision-turso`. Ambil ID outlet Core dari
`deploy --preflight`. ID generasi berisi 1–32 huruf kecil, angka, atau tanda
hubung dan diawali huruf atau angka. Gunakan opsi dan scope Infisical yang
sama untuk dry run, deploy, dan setiap percobaan ulang. Dry run menampilkan
generasi, ID outlet, dan nama database yang akan dipakai.

CLI membuat database generasi ini bila nama tujuan belum ada dan folder
outlet belum memiliki receipt atau kredensial database. Percobaan ulang
memakai receipt dan kredensial yang cocok dari folder dan lock yang sama.
Untuk layanan atau Worker aktif, rilis Workers serta receipt dan
kredensial database harus sudah cocok. Jika nama tujuan sudah ada tanpa
receipt atau hasil pembuatan belum dapat dipastikan, hentikan dan periksa
operasi yang sama sebelum mencoba lagi. Gunakan ID generasi yang sama pada
percobaan ulang.

Jika runner berhenti mendadak atau hasil write provider belum pasti, periksa `TAMPILOKA_TURSO_PROVISION_LOCK` pada
folder staging yang sama. Nilai Base64URL memuat ID operasi, waktu mulai UTC,
nama runner, PID, dan nama database. Konfirmasikan bahwa runner sudah berhenti
dan hasil write provider sudah diketahui, lalu hapus hanya key lock itu melalui Infisical CLI dan ulangi
perintah. Jangan hapus receipt atau kredensial untuk membuka lock. Lock lokal
`.tampiloka-deploy.lock` mengikuti prosedur di atas.

Jika deploy staging terisolasi membuat database lalu berhenti sebelum menulis
receipt, cocokkan catatan HTTP 404 persis sebelum deploy dengan catatan HTTP 200
persis sesudahnya untuk database yang sama. Catat UUID dan hostname dari
respons sesudah deploy. Pastikan kedua pemeriksaan menunjukkan folder outlet
tanpa key provisioning maupun kredensial SQL dan pastikan tidak ada runner
atau penulis lain yang dapat membuat database atau meminta token. Tinjau log
dan urutan operasi pada revisi CLI yang dijalankan untuk memastikan kegagalan
terjadi sebelum penyimpanan receipt dan sebelum permintaan token pertama.
Simpan catatan asli bersama berkas bukti operator. Jika asal database atau
status penerbitan token belum pasti, hentikan pemulihan receipt.

Buat berkas JSON privat seperti contoh berikut. Nilai `isolatedPreReceiptFailure`
adalah konfirmasi operator atas rangkaian bukti tersebut. Isi scope Identity
dengan hasil preflight Core dan scope Infisical dengan folder staging yang
dipakai saat deploy. Daftar `provisioningKeys` mencakup lock, receipt,
kredensial terkelola, serta `TURSO_DATABASE_URL` dan `TURSO_AUTH_TOKEN`.
Berkas bukti hanya memuat metadata.

```json
{
  "version": 1,
  "isolatedPreReceiptFailure": true,
  "before": { "http": 404, "provisioningKeys": [] },
  "after": { "http": 200, "provisioningKeys": [] },
  "binding": {
    "environment": "staging",
    "origin": "https://kedai-senja.clients-staging.example.test",
    "issuer": "https://auth-staging.tampiloka.site",
    "organizationId": "org_contoh",
    "projectId": "<ID proyek dari preflight>",
    "serviceId": "<ID layanan dari preflight>",
    "outletSlug": "utama",
    "outletId": "<ID outlet dari preflight>",
    "infisicalDomain": "https://app.infisical.com",
    "infisicalProjectId": "<UUID proyek Infisical>",
    "infisicalPath": "/clients/kedai-senja/utama/secrets"
  },
  "database": {
    "organization": "tampiloka",
    "group": "staging",
    "name": "<nama database dari rencana deploy>",
    "id": "<UUID database dari respons Turso setelah deploy>",
    "hostname": "<hostname DNS dari respons Turso setelah deploy>"
  }
}
```

Dalam runtime Infisical staging yang sama, gunakan perintah berikut dengan
akun owner atau admin organisasi yang sama. Nonaktifkan pelacakan shell
seperti pada contoh deploy di atas.

```sh
tampiloka adopt-turso --dir ./kedai-senja --org org_contoh \
  --domain kedai-senja.clients-staging.example.test --evidence /path/to/turso-evidence.json --yes
```

CLI memeriksa binding Core dan mengambil lease Infisical. Di bawah lease, CLI
mencocokkan UUID, nama, grup, hostname, dan status akses Turso terkini dengan
target dan bukti, lalu membuat receipt standar di folder yang masih kosong
dari state provisioning. Operasi ini hanya menyimpan receipt. Setelah sukses,
ulang perintah deploy semula dengan `--provision-turso`. Deploy memeriksa
kembali identitas database dari receipt sebelum menerbitkan dan menyimpan
token SQL. Jika receipt sudah tersimpan dan operasi terakhir hanya membaca
status, ulangi perintah deploy yang sama.

Setelah permintaan penerbitan token dikirim, respons gagal (termasuk HTTP
502, 503, atau 504) atau respons sukses tanpa JWT yang valid membuat CLI
menahan lock. Jalankan ulang hanya setelah operator memeriksa riwayat Turso
untuk ID database di receipt dan memastikan status kredensial SQL. Token
yang responsnya hilang sebelum disimpan tidak dapat diambil kembali.
Jika penerbitan belum dapat dipastikan, selesaikan pengelolaan kredensial
pada database itu sebelum melepas lock. Rotasi dapat membatalkan token
yang masih dipakai, sehingga perlu konfirmasi pengguna database terlebih
dahulu. Periksa metadata operasi tanpa menyalin nilai token ke log atau berkas.

Pengujian lokal memakai respons Turso dan Infisical sintetis. Jalankan
`node --test packages/cli/tests/turso-provisioning.test.mjs packages/cli/tests/cafe-container.test.mjs`
dari root monorepo.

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

**Migrasi skema berversi.** Revisi Cafe yang memiliki
`packages/cafe-core/src/db/migrations/` membawa daftar migrasi berurutan yang
hanya menambah. Setelah baseline, setiap langkah berupa data terstruktur
(`addColumn`, `createTable`, `createIndex`), bukan teks SQL.
Database mencatat langkah yang sudah diterapkan di tabel
`_tampiloka_migrations`. Untuk Turso, inisialisasi Workers dan startup
container lebih dulu memeriksa dalam transaksi baca. Transaksi tulis hanya
dibuka untuk database baru, adopsi, atau langkah tertunda. Langkah tertunda
diterapkan bersama pembaruan `schema_version` pada catatan kepemilikan, lalu
struktur tabel dan indeks dibandingkan dengan database referensi di memori
dari `sqliteSchema()` sebelum commit. Database lama tanpa ledger yang masih
memakai fingerprint baseline diadopsi tanpa perubahan skema. Fingerprint
lama yang dikenal registry (`LEGACY_UPGRADES`) lebih dulu dinaikkan ke
baseline dengan indeks yang dibekukan. Ledger yang lebih baru dari build
diterima selama langkah tambahannya tercatat aditif, sehingga rollback dan
upload yang gagal setelah migrasi tetap aman, dan `schema_version` tidak
pernah diturunkan. CLI menolak langkah dengan jenis lain, fingerprint lama
yang tidak dikenal, dan langkah yang tidak lolos validasi. CLI membaca registry
sekali sebagai salinan JSON, memvalidasi ulang setiap langkah dari salinan itu
(jenis operasi, nama identifier, daftar tipe yang diizinkan, default literal
dengan `timestamptz` wajib ISO-8601 lengkap dengan offset, `NOT NULL` wajib
punya default, nama tabel dan indeks tidak boleh dipakai ulang, indeks unik
hanya pada tabel baru di langkah yang sama), lalu membuat SQL-nya sendiri dan
memberikan generator itu ke runner. Baseline beku dan `LEGACY_UPGRADES`
dicocokkan dengan hash. Ini pemeriksaan kedua untuk menangkap kesalahan, bukan
batas keamanan, karena runner migrasi juga berasal dari build tersebut. Pesan kegagalan buatan Tampiloka ditampilkan setelah
`Cafe POS startup failed:` tanpa kredensial. Untuk PostgreSQL,
`--adopt-postgres` menerapkan langkah tertunda pada database yang sudah
memiliki ledger, lalu tetap membandingkan hasilnya dengan skema Cafe sebelum
commit. Database PostgreSQL yang lebih baru dari build ditolak. Revisi Cafe
tanpa direktori tersebut tetap memakai pemeriksaan fingerprint lama. Panduan
menambah migrasi ada di `packages/cafe-core/docs/migrations.md` pada repo
Cafe.

Jika fingerprint skema PostgreSQL berubah, cadangkan database lalu uji
migrasi dan pemulihan secara terpisah. Gunakan database tujuan yang sudah
diverifikasi untuk versi skema baru. Simpan database asal selama masa
rollback. Startup menolak marker yang berbeda, termasuk saat nama outlet
dan slug cocok.

Kedua jalur terkelola memakai Worker internal per rilis dengan service binding ke
landing. CLI menjalankan build dan deploy backend sebelum menerbitkan landing,
kemudian memeriksa identitas rilis yang ditanam saat build dan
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
