import { readFile, writeFile, readdir, mkdir, lstat, realpath, rename, rm, rmdir, copyFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, basename, resolve, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { parseJsonc } from './jsonc.mjs';
import { landingOptions, loadLanding, writeLanding } from './landing/config.mjs';

const VERSION = '1.0.0';
const HERE = dirname(fileURLToPath(import.meta.url));
const BOOL = new Set(['yes', 'json', 'dry-run', 'preflight', 'landing-only', 'init-database', 'provision-turso', 'native-pos', 'help', 'version', 'confirm-production', 'allow-weak-table-tokens']);
const VALUES = new Set(['template','preset','level','layout','theme','card','button','name','phone','whatsapp','color','features','out','dir','typography','modules','database','object-storage','email','address','logo','landing-theme','landing-accent','landing','outlets','domain','org','cafe-source','cafe-ref','cafe-runtime-revision','cafe-runtime','turso-generation','reuse-cafe-worker-version','evidence','env']);
const HELP = `Tampiloka ${VERSION}

Usage:
  tampiloka create <project-name> [options]  Buat proyek klien baru
  tampiloka new-cafe <project-name> [options] Buat proyek Cafe / POS
  tampiloka list [--json]                   Lihat template dan statusnya
  tampiloka presets [template] [--json]     Lihat preset dan level fitur
  tampiloka doctor [--dir <path>] [--json]  Periksa proyek yang sudah dibuat
  tampiloka deploy --org <id> [--dir <path>] [--domain <hostname>] [--yes] [--env staging|production] [--confirm-production]
                                            Deploy landing dan hubungkan backend Cafe environment terpilih (bawaan staging)
  --preflight     Periksa ID yang diperlukan backend Cafe tanpa perubahan provider
  --landing-only  Terbitkan landing Cafe tanpa registrasi layanan POS
  --env <id>      Environment deploy: staging (bawaan) atau production; hanya untuk deploy, adopt-turso, dan rollback
  --confirm-production  Wajib untuk setiap --env production, termasuk --dry-run dan --preflight
  --cafe-source <path> Checkout sumber untuk backend POS Cafe environment terpilih
  --cafe-runtime <id> Pilih containers (bawaan) atau workers (Turso dan R2)
  --cafe-ref <sha> Checkout Cafe yang tepat (bawaan HEAD)
  --cafe-runtime-revision <id> Ganti ketika konfigurasi rahasia rilis berubah
  --init-database  Inisialisasi skema dan katalog pada Turso environment terpilih yang kosong
  --provision-turso  Buat database Turso environment terpilih khusus outlet dan simpan tokennya di Infisical
  --turso-generation <outlet-id>:<id> Pilih generasi Turso tetap untuk provisioning Cafe Workers environment terpilih
  --reuse-cafe-worker-version <uuid> Wajibkan reuse Worker privat dan kredensial Turso yang sudah tersimpan
  --native-pos    Izinkan POS native Tampiloka untuk proyek Cafe ini
  --allow-weak-table-tokens  Darurat saja: jalankan POS walau token QR meja mudah ditebak
  tampiloka adopt-turso --org <id> [--dir <path>] --domain <hostname> --evidence <file> --yes [--env staging|production] [--confirm-production]
                                            Pulihkan receipt Turso environment terpilih dari bukti deploy sebelumnya
  tampiloka rollback --org <id> [--dir <path>] [--domain <hostname>] [--yes] [--env staging|production] [--confirm-production]
                                            Kembalikan versi landing environment terpilih sebelumnya (bawaan staging)

Pilihan create:
  --template <id>  cafe, commerce, school, atau booking
  --preset <id>    commerce: susunan; cafe: paket; booking: medical, aesthetic, detailing, consulting
  --level <id>     operations: inventory (stok saja), retail (stok + harga + kasir), full
                  commerce: catalog, whatsapp, store, advanced; booking: catalog, whatsapp, booking, full
  --modules catalog Cafe: menu publik hanya-baca tanpa database
  --features <ids> commerce: promotions,taxes,service-fees,customer-accounts,loyalty-points,membership-tiers; none atau all
  --layout <id>    commerce: editorial, market, atelier, compact; booking: appointment-first, editorial, service-market, minimal-professional
  --theme <id>     booking: sage, rose, slate, ochre; commerce: sand, ink, forest; cafe: boxy, rounded, editorial, playful, airy
  --card <id>      commerce: open, framed, soft
  --button <id>    commerce: solid, outline
  --typography <id> school: editorial, modern, humanist
  --database <id>  turso, d1, postgresql (cafe: postgresql; lainnya: turso)
  --object-storage <id>  uploadthing atau s3 (default: s3)
  --name <text>    Nama brand
  --whatsapp <text> WhatsApp bisnis, format 628... (--phone juga diterima)
  --color <hex>    Warna brand cafe, contoh '#234C39'
  --landing-theme <id> warm, minimal, editorial
  --landing-accent <hex> Warna aksi landing
  --logo <https-url> Logo bisnis
  --email <text>   Email kontak bisnis
  --address <text> Alamat bisnis
  --landing <path> JSON konten dengan headline, description, dan links
  --outlets <path> JSON daftar outlet
  --out <path>    Folder induk proyek; bawaan folder saat ini
  --yes           Gunakan nilai bawaan tanpa pertanyaan
  --dry-run       Tampilkan hasil pilihan tanpa menulis file
  --json          Hasil untuk skrip
  --help          Bantuan

Contoh:
  tampiloka create nova-clinic --template booking --preset medical --level full --theme sage --yes
  tampiloka create kopi-senja
  tampiloka create rupa --template commerce --preset atelier --level store --features promotions,taxes --yes
  tampiloka create katalog --template commerce --level whatsapp --phone 628123456789 --yes
  tampiloka create kedai --template cafe --preset full --theme editorial --yes

Tanpa --yes, terminal interaktif menanyakan template, preset, dan pilihan desain.
School: --preset exam-prep|language|skills|institution
  --level profile|whatsapp|enrollment|full
  --layout academic-editorial|course-discovery|contemporary-learning|institutional
  --theme cobalt|forest|neutral|burgundy
  --features progress-reports,additional-branches,notifications
Level fitur commerce, school dan booking terpisah dari desain. Dashboard masih
direncanakan. CLI tidak membuat proyek yang belum punya implementasi.
`;

export function parseArguments(argv) {
  const options = {}, positionals = [];
  for (let i=0;i<argv.length;i++) {
    const arg=argv[i];
    if(arg==='-h'){options.help=true;continue;}
    if(arg==='-v'){options.version=true;continue;}
    if(!arg.startsWith('--')) { if(arg.startsWith('-'))throw new Error(`Opsi tidak dikenal: ${arg}.`); positionals.push(arg); continue; }
    const [key,...inline]=arg.slice(2).split('=');
    if(!BOOL.has(key)&&!VALUES.has(key))throw new Error(`Opsi tidak dikenal: --${key}. Lihat --help.`);
    if(Object.hasOwn(options,key))throw new Error(`Opsi --${key} muncul dua kali.`);
    if(BOOL.has(key)){if(inline.length)throw new Error(`--${key} tidak menerima nilai.`);options[key]=true;continue;}
    const value=inline.length?inline.join('='):argv[++i];
    if(!value||value.startsWith('--'))throw new Error(`--${key} perlu nilai.`);
    options[key]=value;
  }
  const requested = positionals.shift() || 'help';
  const command = requested === 'new-cafe' ? 'create' : requested;
  if (requested === 'new-cafe') {
    if (options.template && options.template !== 'cafe') throw new Error('new-cafe hanya menerima template cafe.');
    options.template = 'cafe';
    if (!options.modules) options.preset ??= 'menu-order-cashier';
  }
  if(!['create','list','presets','doctor','deploy','adopt-turso','rollback','help'].includes(command))throw new Error(`Perintah tidak dikenal: ${command}.`);
  if(positionals.length>(['create','presets'].includes(command)?1:0))throw new Error('Terlalu banyak argumen. Lihat --help.');
  const deployKeys = ['dir','domain','org','yes','json','help','version','env','confirm-production'];
  const allowed = {
    create: new Set([...BOOL,...VALUES].filter(key=>!['dir','domain','org','preflight','landing-only','cafe-source','cafe-ref','cafe-runtime-revision','cafe-runtime','init-database','provision-turso','turso-generation','reuse-cafe-worker-version','native-pos','evidence','env','confirm-production','allow-weak-table-tokens'].includes(key))),
    doctor: new Set(['dir','json','help','version']),
    deploy: new Set([...deployKeys,'dry-run','landing-only','preflight','cafe-source','cafe-ref','cafe-runtime-revision','cafe-runtime','init-database','provision-turso','turso-generation','reuse-cafe-worker-version','native-pos','allow-weak-table-tokens']),
    'adopt-turso': new Set([...deployKeys, 'evidence']),
    rollback: new Set([...deployKeys,'landing-only']),
  }[command] ?? new Set(['template','json','help','version']);
  for(const key of Object.keys(options))if(!allowed.has(key))throw new Error(`--${key} tidak berlaku untuk ${command}.`);
  if(options.env!==undefined && options.env!=='staging' && options.env!=='production')throw new Error(`Environment tidak dikenal: ${options.env}. Gunakan staging atau production.`);
  if(options['confirm-production'] && options.env!=='production')throw new Error('--confirm-production hanya berlaku untuk --env production.');
  if(options.env==='production' && options['confirm-production']!==true)throw new Error('--env production memerlukan --confirm-production.');
  return {command,target:positionals[0],options};
}
async function exists(path) { try{await lstat(path);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;} }
export async function findSourceRoot() {
  const root=resolve(HERE,'../../..');
  if(await exists(join(root,'packages/registry/src/index.mjs')))return root;
  const payload=resolve(HERE,'../payload');
  if(await exists(join(payload,'packages/registry/src/index.mjs')))return payload;
  throw new Error('Sumber template tidak ditemukan. Instal ulang paket CLI lengkap atau jalankan dari repo tampiloka-templates.');
}
const json = async path => { const source = await readFile(path, 'utf8'); return path.endsWith('.jsonc') ? parseJsonc(source) : JSON.parse(source); };
const writeJson = async (path,value) => { await mkdir(dirname(path),{recursive:true}); await writeFile(path,`${JSON.stringify(value,null,2)}\n`); };
function emit(options,value,message) { stdout.write(options.json?`${JSON.stringify(value,null,2)}\n`:`${message}\n`); }
function assertChoice(value, allowed, label) { if(!allowed.includes(value))throw new Error(`${label} "${value}" tidak ada. Pilih: ${allowed.join(', ')}.`); }

async function interactive(options, registry) {
  const result={...options};
  if(options.yes||options.json||!stdin.isTTY||!stdout.isTTY)return result;
  const prompt=createInterface({input:stdin,output:stdout});
  const choose=async(label,values,fallback)=>{
    stdout.write(`\n${label}\n`);values.forEach(([id,description],i)=>stdout.write(`  ${i+1}. ${id.padEnd(18)} ${description}\n`));
    while(true){let answer=(await prompt.question(`Pilih [${fallback}]: `)).trim()||fallback;
      if(/^\d+$/.test(answer))answer=values[Number(answer)-1]?.[0]||answer;
      if(values.some(([id])=>id===answer))return answer;stdout.write('Pilihan belum cocok. Masukkan nomor atau nama.\n');}
  };
  try {
    if(!result.template)result.template=await choose('Template',registry.templates.filter(t=>t.status==='available').map(t=>[t.id,t.description]),'commerce');
    const template=registry.getTemplate(result.template,{availableOnly:true});
    if(!result.preset&&!(template.id==='cafe'&&result.modules))result.preset=await choose('Preset',Object.entries(template.presets).map(([id,item])=>[id,item.description]),template.defaultPreset);
    if(template.id==='commerce'){
      if(!result.level)result.level=await choose('Kelengkapan fitur',Object.entries(registry.commerceLevels).map(([id,item])=>[id,item.description]),'store');
      if(!result.layout)result.layout=await choose('Susunan halaman',[['editorial','Foto pembuka dan koleksi terbuka'],['market','Kategori dan grid padat'],['atelier','Galeri koleksi beragam'],['compact','Daftar belanja ringkas']],result.preset);
      if(!result.theme)result.theme=await choose('Warna contoh (bisa diganti sesuai brand)',[['sand','Netral hangat'],['ink','Hitam dan putih'],['forest','Hijau dan permukaan terang']],template.presets[result.preset].palette);
      if(!result.card)result.card=await choose('Kartu produk',[['open','Tanpa bingkai'],['framed','Garis tepi'],['soft','Permukaan lembut']],template.presets[result.preset].card);
      if(!result.button)result.button=await choose('Tombol utama',[['solid','Warna isi'],['outline','Garis tepi']],template.presets[result.preset].button);
      if(!result.features)result.features=(await prompt.question('Modul tambahan (pisahkan koma; Enter memakai bawaan level): ')).trim()||undefined;
    } else if(template.id==='operations'){
      if(!result.level)result.level=await choose('Tingkatan Operations',Object.entries(template.levels).map(([id,item])=>[id,item.description]),template.defaultLevel);
      if(!result.theme)result.theme=await choose('Tema Operations',[['sand','Netral hangat'],['forest','Hijau'],['ink','Monokrom']],'sand');
    } else if(template.id==='school'){
      if(!result.level)result.level=await choose('Level school',Object.entries(registry.schoolLevels).map(([id,v])=>[id,v.description]),'profile');
      if(!result.layout)result.layout=await choose('Layout school',registry.schoolLayouts.map(id=>[id,id]),template.presets[result.preset].layout);
      if(!result.theme)result.theme=await choose('Palet school',registry.schoolPalettes.map(id=>[id,id]),template.presets[result.preset].palette);
      if(!result.typography)result.typography=await choose('Tipografi school',registry.schoolTypography.map(id=>[id,id]),template.presets[result.preset].typography);
    } else if(template.id==='booking'){
      if(!result.level)result.level=await choose('Kelengkapan fitur booking',Object.entries(registry.bookingLevels).map(([id,item])=>[id,item.description]),template.defaultLevel);
      if(!result.layout)result.layout=await choose('Susunan halaman',registry.bookingLayouts.map(id=>[id,id]),template.presets[result.preset].layout);
      if(!result.theme)result.theme=await choose('Palet contoh',registry.bookingPalettes.map(id=>[id,id]),template.presets[result.preset].palette);
    } else if(!result.theme)result.theme=await choose('Tema cafe',[['boxy','Tegas'],['rounded','Sudut lembut'],['editorial','Tipografi editorial'],['playful','Garis dan bayangan kuat'],['airy','Ruang longgar']],'rounded');
    if(!result.database)result.database=await choose('Database',[['turso','Turso SQLite'],['d1','Cloudflare D1'],['postgresql','PostgreSQL']],template.id==='cafe'?'postgresql':'turso');
    if(!result['object-storage'])result['object-storage']=await choose('Penyimpanan objek',[['s3','S3-compatible'],['uploadthing','UploadThing']],'s3');
    if(!result.name)result.name=(await prompt.question('Nama brand (Enter memakai nama proyek): ')).trim()||undefined;
    if(template.id!=='operations'&&!result.phone&&!result.whatsapp)result.phone=(await prompt.question('WhatsApp bisnis 628... (boleh kosong): ')).trim()||undefined;
    return result;
  } finally {prompt.close();}
}

const EXCLUDE_DIRS=new Set(['node_modules','.git','.next','.local','.data','.wrangler','.turbo','dist','dist-demos','dist-worker','build','coverage','test-results','playwright-report','design-runs','payload']);
const ROOT_DIRS=new Set(['src','worker','migrations','migrations-postgresql','content','config','public','scripts','tests','docs']);
const ROOT_FILES=new Set(['package.json','components.json','tsconfig.json','tsconfig.node.json','vite.config.ts','vite.config.mts','wrangler.json','wrangler.jsonc','wrangler.toml','index.html','README.md','eslint.config.mjs','.gitignore','.env.example','.dev.vars.example']);
const COPY_CONCURRENCY = 24;
export async function copyTree(source,destination,{template=false}={}) {
  const dirs=[destination],files=[];
  async function walk(from,to,depth){
    for(const entry of await readdir(from,{withFileTypes:true})){
      if(entry.isSymbolicLink()||EXCLUDE_DIRS.has(entry.name))continue;
      if(/^wrangler\.demo\.(?:jsonc?|toml)$/.test(entry.name))continue;
      if(entry.name.startsWith('.')&&!['.gitignore','.env.example','.dev.vars.example'].includes(entry.name))continue;
      if(/\.(?:pem|key|p12|pfx|db|sqlite|sqlite3|log|tsbuildinfo)$/.test(entry.name)||/^(?:credentials|service[-_]account)/i.test(entry.name))continue;
      if(template&&depth===0&&!(entry.isDirectory()?ROOT_DIRS:ROOT_FILES).has(entry.name))continue;
      const input=join(from,entry.name),output=join(to,entry.name);
      if(entry.isDirectory()){dirs.push(output);await walk(input,output,depth+1);}
      else if(entry.isFile())files.push([input,output]);
    }
  }
  await walk(source,destination,0);
  for(let i=0;i<dirs.length;i+=COPY_CONCURRENCY){
    await Promise.all(dirs.slice(i,i+COPY_CONCURRENCY).map(dir=>mkdir(dir,{recursive:true})));
  }
  let cursor=0;
  const workers=Array.from({length:Math.min(COPY_CONCURRENCY,files.length)},async()=>{
    while(cursor<files.length){
      const [input,output]=files[cursor++];
      await copyFile(input,output,constants.COPYFILE_EXCL);
    }
  });
  await Promise.all(workers);
}
async function normalizeDependencies(root,pkg,packages,nested=false){
  for(const field of ['dependencies','devDependencies','optionalDependencies','peerDependencies'])for(const [name,version] of Object.entries(pkg[field]||{})){
    if(name.startsWith('@tampiloka/')){
      const id=name.slice('@tampiloka/'.length);
      if(!packages.includes(id))throw new Error(`Paket bersama ${id} belum masuk manifest template.`);
      pkg[field][name]=`file:${nested?'../':'./packages/'}${id}`;
    }else if(typeof version==='string'&&version.startsWith('workspace:'))throw new Error(`Dependensi workspace tak dikenal: ${name}.`);
  }
  await writeJson(join(root,'package.json'),pkg);
}
async function createCommerce(sourceRoot,temp,target,options,template) {
  const source=join(sourceRoot,template.directory),manifest=await json(join(source,'template.json'));
  await copyTree(source,temp,{template:true});
  const pkg=await json(join(temp,'package.json'));pkg.name=target;pkg.version='1.0.0';pkg.private=true;delete pkg.repository;
  pkg.packageManager='pnpm@10.28.2';
  pkg.pnpm={...pkg.pnpm,onlyBuiltDependencies:['esbuild','workerd']};
  pkg.scripts={...pkg.scripts};
  for(const id of ['deploy:demo'])delete pkg.scripts[id];
  const shared=manifest.sharedPackages||[];
  for(const id of shared){
    const dest=join(temp,'packages',id);await copyTree(join(sourceRoot,'packages',id),dest);
    const dependency=await json(join(dest,'package.json'));delete dependency.scripts;
    await normalizeDependencies(dest,dependency,shared,true);
  }
  await normalizeDependencies(temp,pkg,shared);
  const uiPath=join(temp,'packages/ui-core'),uiPackage=await json(join(uiPath,'package.json'));
  delete uiPackage.exports['./demo'];delete uiPackage.exports['./demo.css'];delete uiPackage.exports['./demo-tour'];delete uiPackage.exports['./demo-action-tour'];
  await writeJson(join(uiPath,'package.json'),uiPackage);
  for(const path of ['src/demo-shell.tsx','src/demo-tour.tsx','src/demo-action-tour.tsx','src/demo.css','src/assets','src/tampiloka-wordmark-dark.svg'])await rm(join(uiPath,path),{recursive:true,force:true});
  const mainPath=join(temp,'src/main.tsx'),appPath=join(temp,'src/App.tsx');
  const main=await readFile(mainPath,'utf8'),app=await readFile(appPath,'utf8');
  const clientMain=main.replace(/^import\s+['"]@tampiloka\/ui-core\/demo\.css['"];?\s*$/m,'');
  const clientApp=app
    .replace(/^import \{ DemoToolbar \} from ['"]\.\/components\/DemoToolbar['"];?\s*$/m,'')
    .replace(/^const DemoToolbar = lazy\([^\n]*['"]\.\/components\/DemoToolbar['"][^\n]*\);\s*$/m,'')
    .replace('{data.demo && <Suspense fallback={null}><DemoToolbar /></Suspense>}','')
    .replace('<DemoToolbar />','');
  if(clientMain===main||clientApp===app||clientApp.includes('DemoToolbar'))throw new Error('Failed to remove Commerce demo imports.');
  await writeFile(mainPath,clientMain);await writeFile(appPath,clientApp);await rm(join(temp,'src/components/DemoToolbar.tsx'));await rm(join(temp,'src/lib/demo-tour.ts'));
  const registry=await import(pathToFileURL(join(sourceRoot,'packages/registry/src/index.mjs')).href);
  const chosen=registry.commercePresets[options.preset];
  const config=await json(join(temp,'config/commerce.json'));
  config.brand={...config.brand,name:options.name||target,whatsapp:options.phone||'',email:'',address:'',description:'',tagline:''};
  config.level=options.level;config.preset=options.preset;
   config.modules=registry.commerceModulesFor(options.level,options.features);
  config.appearance={layout:options.layout||chosen.layout,palette:options.theme||chosen.palette,card:options.card||chosen.card,button:options.button||chosen.button};
  config.bank={name:'',accountNumber:'',accountHolder:''};
  await writeJson(join(temp,'config/commerce.json'),config);
  const wranglerFile=['wrangler.jsonc','wrangler.json'].find(file=>ROOT_FILES.has(file)&&file); // Prefer the source file that exists.
  let wranglerPath=join(temp,wranglerFile);
  if(!await exists(wranglerPath))wranglerPath=join(temp,'wrangler.json');
  if(await exists(wranglerPath)){
    const raw=await readFile(wranglerPath,'utf8');
    let wrangler;try{wrangler=JSON.parse(raw);}catch{throw new Error('wrangler config harus JSON tanpa komentar untuk generator.');}
    wrangler.name=target;delete wrangler.routes;delete wrangler.account_id;
    wrangler.vars={DEMO_MODE:'false'};
    await writeJson(wranglerPath,wrangler);
  }
  await writeFile(join(temp,'.dev.vars.example'),'# Salin ke .dev.vars untuk menjalankan mode klien lokal. Jangan commit rahasia.\nDEMO_MODE=false\n# STAFF_OWNER_PASSWORD=gunakan-password-panjang-dan-unik\n# MIDTRANS_SERVER_KEY=\n# MIDTRANS_ENVIRONMENT=sandbox\n# RESEND_API_KEY=\n# MEMBER_EMAIL_FROM=Halo Toko <member@domain-toko.com>\n');
  await writeFile(join(temp,'CLIENT_SETUP.md'),`# ${options.name||target}\n\nTemplate commerce Tampiloka. Level: ${options.level}. Preset: ${options.preset}.\n\n## Jalankan lokal\n\n1. \`pnpm install\`\n2. \`cp .dev.vars.example .dev.vars\`\n3. \`pnpm dev\`\n\nDemo lokal terpisah dari produksi. Data produk awal adalah contoh. Ganti konten, foto, nomor WhatsApp, bank, dan ongkir sebelum menerima pesanan nyata.\n\n## Deploy toko\n\nSiapkan database pilihan milik klien dan jalankan migrasi sesuai provider. Set DEMO_MODE=false pada deploy produksi. Simpan password staf dan kunci gateway dengan \`wrangler secret put\`. Jangan masukkan kunci ke config/commerce.json. Baca docs/api.md dan README.md untuk perintah deploy serta batas integrasi.\n\nPaket bersama ada di packages/ milik proyek ini. Proyek tidak bergantung pada checkout monorepo atau paket workspace tersembunyi.\n`);
  return config;
}

async function createBooking(sourceRoot,temp,target,options,template) {
  const source=join(sourceRoot,template.directory),manifest=await json(join(source,'template.json'));
  await copyTree(source,temp,{template:true});
  const pkg=await json(join(temp,'package.json'));
  pkg.name=target;pkg.version='1.0.0';pkg.private=true;pkg.packageManager='pnpm@10.28.2';
  pkg.pnpm={onlyBuiltDependencies:['esbuild','workerd']};
  pkg.scripts={...pkg.scripts,dev:'node scripts/dev.mjs',test:'node --test tests/client.test.mjs'};
  for(const key of ['build:demo','deploy:demo','dev:client','test:e2e'])delete pkg.scripts[key];
  delete pkg.devDependencies.playwright;
  for(const id of manifest.sharedPackages){
    const dest=join(temp,'packages',id);await copyTree(join(sourceRoot,'packages',id),dest);
    const dependency=await json(join(dest,'package.json'));delete dependency.scripts;
    await normalizeDependencies(dest,dependency,manifest.sharedPackages,true);
  }
  const uiPath=join(temp,'packages/ui-core'),uiPackage=await json(join(uiPath,'package.json'));
  delete uiPackage.exports['./demo'];delete uiPackage.exports['./demo.css'];
  await writeJson(join(uiPath,'package.json'),uiPackage);
  for(const path of ['src/demo-shell.tsx','src/demo-tour.tsx','src/demo-action-tour.tsx','src/demo.css','src/assets','src/tampiloka-wordmark-dark.svg'])await rm(join(uiPath,path),{recursive:true,force:true});
  const registry=await import(pathToFileURL(join(sourceRoot,'packages/registry/src/index.mjs')).href);
  const chosen=registry.bookingPresets[options.preset];
  const script=`import {presetContent} from ${JSON.stringify(pathToFileURL(join(source,'content/presets.ts')).href)};console.log(JSON.stringify(presetContent(${JSON.stringify(options.preset)})));`;
  const result=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',script],{encoding:'utf8',timeout:30_000,maxBuffer:16*1024*1024});
  if(result.error)throw new Error(`Gagal menyiapkan data booking: ${result.error.message}`);
  if(result.signal)throw new Error(`Penyiapan data booking dihentikan (${result.signal}).`);
  if(result.status!==0)throw new Error('Node 22.18 atau lebih baru diperlukan untuk menyiapkan data booking. '+result.stderr);
  const content=JSON.parse(result.stdout),config=content.config;
  Object.assign(config,{level:options.level,layout:options.layout||chosen.layout,palette:options.theme||chosen.palette});
  config.brand={...config.brand,name:options.name||target,whatsapp:options.phone||'',email:'',address:'',example:true};
  content.locations=content.locations.map(location=>({...location,address:''}));
  await writeJson(join(temp,'config/booking.json'),config);
  await writeJson(join(temp,'content/client.json'),content);
  await writeFile(join(temp,'content/presets.ts'),`import seed from './client.json' with {type:'json'};\nimport type {BusinessSettings,Service,Resource,Location,ServiceCategory,Preset} from '../src/domain/model.ts';\nexport interface PresetContent {config:BusinessSettings;services:Service[];resources:Resource[];locations:Location[];categories:ServiceCategory[]}\nexport function presetContent(preset:Preset):PresetContent { if(preset!==${JSON.stringify(options.preset)})throw new Error('This project is configured for one business preset.');return structuredClone(seed) as PresetContent;}\n`);
  const imageManifest=await json(join(temp,'public/images/manifest.json'));
  imageManifest.assets=imageManifest.assets.filter(asset=>asset.file.startsWith(options.preset+'.')||asset.file.startsWith(options.preset+'-'));
  for(const entry of await readdir(join(temp,'public/images')))if(entry!=='manifest.json'&&!entry.startsWith(options.preset+'.')&&!entry.startsWith(options.preset+'-'))await rm(join(temp,'public/images',entry),{force:true});
  await writeJson(join(temp,'public/images/manifest.json'),imageManifest);

  await rm(join(temp,'public/demo-previews'),{recursive:true,force:true});
  await writeFile(join(temp,'src/components/DemoToolbar.tsx'),'export function DemoToolbar(){return null;}\n');
  await rm(join(temp,'src/lib/demo-tour.ts'));
  await writeFile(join(temp,'worker/demo.ts'),"import {fail} from '../src/domain/validation.ts';\nexport async function demoAction(..._args:unknown[]):Promise<any>{return fail(403,'DEMO_DISABLED','Public demo controls are not part of this client project.');}\n");
  let main=await readFile(join(temp,'src/main.tsx'),'utf8');main=main.replace(/^import\s+['"]@tampiloka\/ui-core\/demo\.css['"];?\s*$/m,'');
  if(main.includes('@tampiloka/ui-core/demo'))throw new Error('Failed to remove demo CSS from the client entry point.');await writeFile(join(temp,'src/main.tsx'),main);
  let vite=await readFile(join(temp,'vite.config.ts'),'utf8');vite=vite.replace(/JSON\.stringify\(mode\s*===\s*['"]demo['"]\)/,'JSON.stringify(false)');
  if(!/__PUBLIC_DEMO__:\s*JSON\.stringify\(false\)/.test(vite))throw new Error('Failed to lock the generated build to client mode.');await writeFile(join(temp,'vite.config.ts'),vite);
  let dev=await readFile(join(temp,'scripts/dev.mjs'),'utf8');dev=dev.replace(/const demo\s*=\s*process\.argv\.includes\(['"]--demo['"]\);/,'const demo = false;');
  if(!/const demo\s*=\s*false;/.test(dev))throw new Error('Failed to lock the generated dev server to client mode.');await writeFile(join(temp,'scripts/dev.mjs'),dev);
  if(options.level!=='full'){
    delete pkg.dependencies.qrcode;delete pkg.dependencies.jsqr;delete pkg.devDependencies['@types/qrcode'];
    await writeFile(join(temp,'src/components/QRCode.tsx'),'export function TicketQR(_props:{payload:string}){return null;}\n');
    await writeFile(join(temp,'src/pages/TicketScanner.tsx'),'export function TicketScanner(){return null;}\n');
    const disabled="import {fail} from '../../src/domain/validation.ts';\nconst disabled=async(..._args:unknown[]):Promise<any>=>fail(403,'FEATURE_DISABLED','This project does not include online payments or ticket validation.');\n";
    await writeFile(join(temp,'worker/services/payments.ts'),disabled+'export const applyStatus=disabled,reconcilePayment=disabled,recordLocationPayment=disabled,refundPayment=disabled,simulatePayment=disabled,startPayment=disabled,webhook=disabled;\n');
    await writeFile(join(temp,'worker/services/tickets.ts'),disabled+'export const validateTicket=disabled;\n');
    await writeFile(join(temp,'worker/providers/payments.ts'),disabled+'export const paymentProviders={midtrans:(..._args:unknown[])=>({status:disabled})};\n');
  }
  if(['catalog','whatsapp'].includes(options.level)){
    await writeFile(join(temp,'worker/services/bookings.ts'),"import {fail} from '../../src/domain/validation.ts';\nconst disabled=async(..._args:unknown[]):Promise<any>=>fail(403,'FEATURE_DISABLED','This project does not create or expose online booking records.');\nexport const accessToken=disabled,bookingAction=disabled,createBooking=disabled,listBookings=disabled,rawBooking=disabled,restoreAccess=disabled;\nexport const bookingDetail=async(...args:unknown[]):Promise<import('../../src/domain/model.ts').Booking>=>disabled(...args);\n");
  }
  await normalizeDependencies(temp,pkg,manifest.sharedPackages);
  const wrangler=await json(join(temp,'wrangler.jsonc'));wrangler.name=target;delete wrangler.routes;delete wrangler.account_id;wrangler.vars={DEMO_MODE:'false'};await writeJson(join(temp,'wrangler.jsonc'),wrangler);
  await rm(join(temp,'tests'),{recursive:true,force:true});await mkdir(join(temp,'tests'));
  await writeFile(join(temp,'tests/client.test.mjs'),"import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';\nconst root=new URL('../',import.meta.url);test('client deployment excludes public demo mode and workspace dependencies',()=>{const c=JSON.parse(readFileSync(new URL('wrangler.jsonc',root)));assert.equal(c.vars.DEMO_MODE,'false');const p=JSON.parse(readFileSync(new URL('package.json',root)));assert.ok(!Object.values({...p.dependencies,...p.devDependencies}).some(v=>v.startsWith('workspace:')));});\n");
  await writeFile(join(temp,'.dev.vars.example'),'# Copy to .dev.vars. Set unique secrets; never commit this file.\nDEMO_MODE=false\n# STAFF_OWNER_PASSWORD=\n# STAFF_OPERATIONS_PASSWORD=\n# STAFF_VIEWER_PASSWORD=\n# TICKET_SECRET=\n# MIDTRANS_SERVER_KEY=\n# MIDTRANS_ENVIRONMENT=sandbox\n# NOTIFICATION_API_KEY=\n# NOTIFICATION_FROM=\n');
  await writeFile(join(temp,'CLIENT_SETUP.md'),`# ${options.name||target}\n\nPreset: ${options.preset}. Level: ${options.level}. Layout: ${config.layout}. Palette: ${config.palette}.\n\nRun \`pnpm install\`, copy \`.dev.vars.example\` to \`.dev.vars\`, configure a unique staff password, then \`pnpm dev\`. Local migrations run automatically. This is client mode, not a public demo. Never set DEMO_MODE=true.\n\nThis project owns its packages, content, assets, settings, and database. Change \`config/booking.json\` and \`content/client.json\` before initializing a new database. After initialization use the authenticated staff CMS. Example services and fictional professionals remain clearly marked until you replace and verify them.\n\nSee \`docs/client-setup.md\`, \`docs/deployment.md\`, and \`docs/limitations.md\`. Cloudflare deployment requires the selected client-owned database, object storage and server-side secrets. Online payments require provider credentials and real sandbox verification; this generator does not certify live payments.\n`);
  await writeFile(join(temp,'README.md'),`# ${options.name||target}\n\nClient-owned appointment website and staff workspace. Start with [CLIENT_SETUP.md](CLIENT_SETUP.md), then [deployment](docs/deployment.md).\n\nPreset: ${options.preset}. Level: ${options.level}. Public demo controls are excluded.\n\nRun: pnpm install, pnpm dev, pnpm typecheck, pnpm test, pnpm build.\n\nConfigure the client database, staff secrets, verified content and policy before launch. Full requires merchant-specific sandbox verification before accepting live payments.\n`);
  return config;
}

export async function createProject(target,initial,sourceRoot,registry) {
  if(!target||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(target)||target.length>63)throw new Error('Nama proyek harus 1-63 huruf kecil/angka dengan tanda hubung, contoh kopi-senja. Gunakan --out untuk memilih folder induk.');
  if(initial.phone&&initial.whatsapp)throw new Error('Gunakan --whatsapp atau --phone, bukan keduanya.');
  const options=await interactive({...initial,phone:initial.whatsapp||initial.phone},registry);
  const template=registry.getTemplate(options.template||'commerce',{availableOnly:true});
  options.database ||= template.id==='cafe'?'postgresql':'turso';
  options['object-storage'] ||= 's3';
  assertChoice(options.database,['turso','d1','postgresql'],'Database');
  assertChoice(options['object-storage'],['uploadthing','s3'],'Object storage');
  if(options.modules&&(template.id!=='cafe'||options.modules!=='catalog'))throw new Error('--modules hanya mendukung catalog untuk menu Cafe hanya-baca.');
  if(options.modules&&options.preset)throw new Error('Gunakan --preset atau --modules, bukan keduanya.');
  options.template=template.id;options.preset=options.modules?null:(options.preset||template.defaultPreset);
  if(options.preset)assertChoice(options.preset,Object.keys(template.presets),'Preset');
  if(options.name&&(options.name.length>80||/[\u0000-\u001f]/.test(options.name)))throw new Error('Nama brand maksimal 80 karakter tanpa karakter kontrol.');
  if(options.phone&&!/^62\d{8,13}$/.test(options.phone))throw new Error('WhatsApp gunakan format 628..., tanpa spasi atau tanda +.');
  if(template.id==='commerce'){
    if(options.typography)throw new Error('--typography hanya untuk school.');
    options.level=options.level||template.defaultLevel;
    assertChoice(options.level,Object.keys(registry.commerceLevels),'Level');
    registry.commerceModulesFor(options.level,options.features);
    if(options.layout)assertChoice(options.layout,Object.keys(registry.commercePresets),'Layout');
    if(options.theme)assertChoice(options.theme,['sand','ink','forest'],'Tema');
    if(options.card)assertChoice(options.card,['open','framed','soft'],'Kartu');
    if(options.button)assertChoice(options.button,['solid','outline'],'Tombol');
    if(options.color)throw new Error('--color hanya untuk cafe. Untuk commerce ubah token brand di config dan CSS proyek.');
  } else if(template.id==='operations'){const {validateOperations}=await import('./operations.mjs');validateOperations(options);
  } else if(template.id==='school'){const {validateSchool}=await import('./school.mjs');validateSchool(options,registry);
  } else if(template.id==='booking'){
    options.level=options.level||template.defaultLevel;assertChoice(options.level,Object.keys(registry.bookingLevels),'Level');
    if(options.layout)assertChoice(options.layout,registry.bookingLayouts,'Layout');
    if(options.theme)assertChoice(options.theme,registry.bookingPalettes,'Tema');
    for(const key of ['card','button','features','color'])if(options[key])throw new Error(`--${key} tidak berlaku untuk booking. Ubah token merek di proyek klien.`);
  } else {
    for(const key of ['level','layout','card','button','features','typography'])if(options[key])throw new Error(`--${key} hanya berlaku untuk commerce.`);
    if(options.theme)assertChoice(options.theme,['boxy','rounded','editorial','playful','airy'],'Tema');
    if(options.color&&!/^#[\da-f]{6}$/i.test(options.color))throw new Error('Warna brand harus #RRGGBB.');
  }
  const landing = await landingOptions(target, options);
  const parent=resolve(options.out||process.cwd()),destination=join(parent,target);
  if(await exists(destination))throw new Error(`Folder sudah ada: ${destination}. CLI tidak menimpa proyek.`);
  // Canonical parent prevents a symlink from turning a seemingly external path into the source template.
  let ancestor=parent;while(!await exists(ancestor))ancestor=dirname(ancestor);
  const canonical=join(await realpath(ancestor),relative(ancestor,parent),target),source=await realpath(sourceRoot);
  const normalizeCase=p=>process.platform==='win32'?p.toLowerCase():p;
  const normCanonical=normalizeCase(canonical),normSource=normalizeCase(source);
  if(normCanonical===normSource||normCanonical.startsWith(normalizeCase(join(source,'templates')+sep))||normCanonical.startsWith(normalizeCase(join(source,'packages')+sep)))throw new Error('Buat proyek klien di luar folder sumber templates/ dan packages/.');
  const result={command:'create',dryRun:Boolean(options['dry-run']),template:template.id,preset:options.preset,database:options.database,objectStorage:options['object-storage'],...(options.level?{level:options.level}:{}),...(template.id==='school'?{layout:options.layout,palette:options.theme,typography:options.typography,modules:registry.schoolModulesFor(options.level,options.features)}:{}),...(template.id==='commerce'?{modules:registry.commerceModulesFor(options.level,options.features)}:{}),...(options.modules?{modules:[options.modules]}:{}),directory:destination};
  if(options['dry-run']){emit(options,result,`Rencana proyek ${destination}\n${template.id} / ${options.modules?'modules: '+options.modules:options.preset}${options.level?` / ${options.level}`:''}\nTidak ada file yang ditulis.`);return result;}
  await mkdir(parent,{recursive:true});
  const temp=join(parent,`.tampiloka-${target}-${randomUUID()}`);
  let reservedDestination=false;
  try {
    if(template.id==='cafe'){
      const args=[join(sourceRoot,'templates/cafe/scripts/cafe.mjs'),'init',temp,'--name',options.name||target,'--slug',target,...(options.modules?['--modules',options.modules]:['--preset',options.preset]),'--yes','--json'];
      const outlet = landing.outlets[0];
      const cafeOptions = {
        theme: options.theme,
        phone: landing.whatsapp,
        color: options.color,
        logo: landing.logo,
        description: options.landing ? landing.description.slice(0, 240) : '',
        address: (outlet?.address || landing.address).slice(0, 240),
        outlet: outlet?.slug,
        'outlet-name': outlet?.name.slice(0, 80),
        timezone: outlet?.timezone,
      };
      for (const [key, value] of Object.entries(cafeOptions)) if (value) args.push(`--${key}`, value);
      const run=spawnSync(process.execPath,args,{encoding:'utf8',timeout:60_000,maxBuffer:16*1024*1024});
      if(run.error)throw run.error;
      if(run.signal)throw new Error(`Pembuatan cafe dihentikan (${run.signal}).`);
      if(run.status!==0)throw new Error(run.stderr.trim()||'Pembuatan cafe gagal.');
    }else if(template.id==='operations'){const {createOperations}=await import('./operations.mjs');await createOperations(sourceRoot,temp,target,options,template,copyTree,normalizeDependencies);}
    else if(template.id==='school'){const {createSchool}=await import('./school.mjs');await createSchool(sourceRoot,temp,target,options,template,registry,copyTree,normalizeDependencies);}
    else if(template.id==='booking')await createBooking(sourceRoot,temp,target,options,template);
    else await createCommerce(sourceRoot,temp,target,options,template);
    await configureStorage(temp,template.id,{...options,target});
    await writeLanding(temp, landing);
    await writeJson(join(temp,'tampiloka.project.json'),{schemaVersion:1,projectId:randomUUID(),slug:target,template:template.id,preset:options.preset,database:options.database,objectStorage:options['object-storage'],level:options.level||null,...(options.modules?{modules:[options.modules]}:{}),...(template.id==='school'?{layout:options.layout,palette:options.theme,typography:options.typography,modules:registry.schoolModulesFor(options.level,options.features)}:{}),...(template.id==='commerce'?{modules:registry.commerceModulesFor(options.level,options.features)}:{}),cliVersion:VERSION,createdAt:new Date().toISOString(),source:'soezyxstt/tampiloka-templates'});
    // Windows rename refuses an existing directory; POSIX needs a reservation.
    if(process.platform!=='win32'){await mkdir(destination);reservedDestination=true;}
    await rename(temp,destination);
    reservedDestination=false;
  }catch(error){
    await rm(temp,{recursive:true,force:true}).catch(()=>{});
    if(reservedDestination){
      try{await rmdir(destination);}catch(cleanupError){if(cleanupError.code!=='ENOENT')throw new Error(`${error.message} (gagal membersihkan folder tujuan ${destination}: ${cleanupError.message})`,{cause:error});}
    }
    throw error;
  }
  const shellDestination = "'" + destination.replaceAll("'", "'\"'\"'") + "'";
  emit(options,result,`Proyek siap: ${destination}\nTemplate: ${template.id} · Preset: ${options.preset}${options.level?` · Level: ${options.level}`:''}\n\nBerikutnya:\n  cd ${shellDestination}\n  ${template.id==='cafe'?`npm ci\n  npm run ${options.modules?'dev':'demo'}`:template.id==='school'?'pnpm install\n  pnpm demo':template.id==='operations'?'pnpm install\n  pnpm dev':'pnpm install\n  cp .dev.vars.example .dev.vars\n  pnpm dev'}\n\nPeriksa: tampiloka doctor --dir ${shellDestination}\nPanduan klien ada di ${template.id==='cafe'?'docs/client-setup.md':'CLIENT_SETUP.md'}.`);
  return result;
}

async function configureStorage(directory, family, options) {
  const database=options.database, objectStorage=options['object-storage'];
  await writeJson(join(directory,'config/storage.json'),{database,objectStorage});
  const envNames=database==='turso'?['TURSO_DATABASE_URL','TURSO_AUTH_TOKEN']:database==='postgresql'?['DATABASE_URL']:family==='cafe'?['CLOUDFLARE_ACCOUNT_ID','CLOUDFLARE_DATABASE_ID','CLOUDFLARE_API_TOKEN']:[];
  envNames.push(...(objectStorage==='s3'?['S3_ENDPOINT','S3_BUCKET','S3_ACCESS_KEY_ID','S3_SECRET_ACCESS_KEY','S3_REGION','S3_PUBLIC_URL']:['UPLOADTHING_TOKEN']));
  const envFile=join(directory,family==='cafe'?'.env.example':'.dev.vars.example');
  if(family==='cafe') {
    const path=join(directory,'.env');
    const existing=await exists(path)?await readFile(path,'utf8'):'';
    await writeFile(path,existing.replace(/\s*$/, '\n')+`DATABASE_PROVIDER=${database}\nOBJECT_STORAGE_PROVIDER=${objectStorage}\n`);
  }
  let original=await exists(envFile)?await readFile(envFile,'utf8'):'';
  for(const [name,value] of Object.entries({DATABASE_PROVIDER:database,OBJECT_STORAGE_PROVIDER:objectStorage})) {
    original=original.replace(new RegExp(`^[ \\t]*#?[ \\t]*${name}=.*(?:\\r?\\n|$)`, 'gm'),'');
    original+=`\n${name}=${value}\n`;
  }
  const add=envNames.map(name=>`# ${name}=`).filter(line=>!new RegExp(`^[ \\t]*#?[ \\t]*${line.slice(2).split('=')[0]}=`, 'm').test(original));
  await writeFile(envFile,original.replace(/\s*$/, '\n')+add.join('\n')+'\n');
  if(family!=='cafe') {
    const path=join(directory,'wrangler.jsonc');
    const config=await json(path);config.vars={...config.vars,DATABASE_PROVIDER:database,OBJECT_STORAGE_PROVIDER:objectStorage};
    if(database==='d1')config.d1_databases=[{binding:'DB',database_name:`${options.target}-db`,database_id:'00000000-0000-0000-0000-000000000000',migrations_dir:'migrations'}];
    else delete config.d1_databases;
    delete config.r2_buckets;
    await writeJson(path,config);
  }
  const setup=join(directory,family==='cafe'?'docs/client-setup.md':'CLIENT_SETUP.md');
  const existing=await exists(setup)?await readFile(setup,'utf8'):'';
  await writeFile(setup,existing+`\n\n## Storage providers\n\nDatabase: ${database}; object storage: ${objectStorage}. Configure the variables in ${family==='cafe'?'.env.example':'.dev.vars.example'} as server-side secrets. See the family migration and deployment documentation; apply the migration for the selected database before serving traffic. Do not commit credentials.\n`);
}
async function storageChecks(directory,family) {
  const path=join(directory,'config/storage.json');
  if(!await exists(path))return [{name:'Storage',status:'warn',detail:'Provider belum dikonfigurasi; proyek lama.'}];
  let config;try{config=await json(path);assertChoice(config.database,['turso','d1','postgresql'],'Database');assertChoice(config.objectStorage,['uploadthing','s3'],'Object storage');}catch(error){return [{name:'Storage',status:'fail',detail:error.message}];}
  const checks=[{name:'Storage providers',status:'pass',detail:`${config.database} / ${config.objectStorage}`}];
  if(family!=='cafe'){
    const w=await json(join(directory,'wrangler.jsonc'));
    const valid=w.vars?.DATABASE_PROVIDER===config.database&&w.vars?.OBJECT_STORAGE_PROVIDER===config.objectStorage;
    checks.push({name:'Storage runtime',status:valid?'pass':'fail',detail:'Provider vars di wrangler harus sesuai config/storage.json.'});
    if(config.database==='d1')checks.push({name:'D1 binding',status:w.d1_databases?.some(d=>d.binding==='DB'&&d.database_id&&d.database_id!=='00000000-0000-0000-0000-000000000000')?'pass':'warn',detail:'Isi binding DB dengan database milik klien.'});
    else if(w.d1_databases?.some(d=>d.binding==='DB'))checks.push({name:'D1 binding',status:'fail',detail:'Hapus binding DB untuk provider lain.'});
  }
  const names=config.database==='turso'?['TURSO_DATABASE_URL']:config.database==='postgresql'?['DATABASE_URL']:family==='cafe'?['CLOUDFLARE_ACCOUNT_ID','CLOUDFLARE_DATABASE_ID','CLOUDFLARE_API_TOKEN']:[];
  names.push(...(config.objectStorage==='s3'?['S3_ENDPOINT','S3_BUCKET','S3_ACCESS_KEY_ID','S3_SECRET_ACCESS_KEY']:['UPLOADTHING_TOKEN']));
  // Environment presence is checked without exposing secret values; deployed secrets cannot be inspected here.
  for(const name of names)checks.push({name,status:process.env[name]?'pass':'warn',detail:process.env[name]?'Tersedia di environment proses.':'Belum tersedia di environment proses; periksa secret deployment juga.'});
  return checks;
}
export async function cafeTableTokenCheck(directory,sourceRoot) {
  const {findWeakTableTokens,weakTableTokenStatus}=await import(pathToFileURL(join(sourceRoot,'templates/cafe/scripts/table-tokens.mjs')).href);
  let tables,menu;
  try{tables=(await json(join(directory,'content/tables.json'))).tables;}catch{return {name:'Token QR meja',status:'warn',detail:'content/tables.json tidak ada atau bukan JSON valid.'};}
  try{menu=await json(join(directory,'content/menu.json'));}catch{menu=undefined;}
  const weak=findWeakTableTokens(tables),status=weakTableTokenStatus(menu,weak);
  if(status==='pass')return {name:'Token QR meja',status,detail:'Semua token QR di content/tables.json, termasuk meja nonaktif, memenuhi aturan kekuatan. Pemeriksaan ini hanya membaca berkas, bukan token yang sudah ada di database.'};
  return {name:'Token QR meja',status,detail:`Token QR mudah ditebak untuk meja ${weak.join(', ')}. Production menolak token ini dan POS tidak akan berjalan. Ganti token di content/tables.json dan database, lalu cetak ulang QR meja tersebut. Lihat panduan rotasi token di README CLI.`};
}

export async function doctor(options,sourceRoot,registry) {
  const directory=resolve(options.dir||process.cwd()),checks=[];
  if(directory===resolve(sourceRoot)&&await exists(join(directory,'pnpm-workspace.yaml'))){
    for(const item of registry.templates.filter(t=>t.status==='available'))checks.push({name:item.id,status:await exists(join(directory,item.directory,'package.json'))?'pass':'fail',detail:item.directory});
    checks.push({name:'Lockfile',status:await exists(join(directory,'pnpm-lock.yaml'))?'pass':'warn',detail:'pnpm-lock.yaml'});
    checks.push({name:'CLI',status:'pass',detail:'Buat proyek dengan tampiloka create nama-proyek.'});
    const result={command:'doctor',ok:checks.every(c=>c.status!=='fail'),directory,template:'monorepo',checks};
    emit(options,result,checks.map(c=>`${c.status.toUpperCase().padEnd(4)} ${c.name}: ${c.detail}`).join('\n'));if(!result.ok)process.exitCode=1;return result;
  }
  if(!await exists(join(directory,'tampiloka.project.json')))throw new Error('tampiloka.project.json tidak ditemukan. Jalankan di proyek hasil tampiloka create atau beri --dir.');
  const project=await json(join(directory,'tampiloka.project.json')),template=registry.getTemplate(project.template,{availableOnly:true});
  if (project.projectId) {
    try {
      await loadLanding(directory);
      checks.push({name:'Landing klien',status:'pass',detail:'Konfigurasi brand dan outlet valid.'});
    } catch (error) {
      checks.push({name:'Landing klien',status:'fail',detail:error.message});
    }
  }
  checks.push(...await storageChecks(directory,template.id));
  if(template.id==='cafe'){
    const child=spawnSync(process.execPath,[join(directory,'scripts/cafe.mjs'),'doctor','--dir',directory,'--json'],{encoding:'utf8',timeout:30_000,maxBuffer:16*1024*1024});
    if(child.error)throw child.error;
    if(child.signal)throw new Error(`Pemeriksaan cafe dihentikan (${child.signal}).`);
    let result;try{result=JSON.parse(child.stdout);}catch{throw new Error(child.stderr||'Pemeriksaan cafe gagal.');}
    // Projects created before this check have an older scripts/cafe.mjs; check their table tokens here.
    if(!result.checks.some(c=>c.name==='Table QR tokens'))checks.push(await cafeTableTokenCheck(directory,sourceRoot));
    result.checks.push(...checks);result.ok=result.ok&&checks.every(c=>c.status!=='fail');
    emit(options,result,result.checks.map(c=>`${c.status.toUpperCase()} ${c.name}: ${c.detail}`).join('\n'));if(child.status||!result.ok)process.exitCode=child.status||1;return result;
  }
  if(template.id==='school'){const {doctorSchool}=await import('./school.mjs');const result=await doctorSchool(directory,registry);result.checks.push(...checks);result.ok=result.ok&&checks.every(c=>c.status!=='fail');emit(options,result,result.checks.map(c=>`${c.status.toUpperCase()} ${c.name}: ${c.detail}`).join('\n'));if(!result.ok)process.exitCode=1;return result;}
  if(template.id==='operations'){const {doctorOperations}=await import('./operations.mjs');const result=await doctorOperations(directory);emit(options,result,result.checks.map(c=>`${c.status.toUpperCase()} ${c.name}: ${c.detail}`).join('\n'));if(!result.ok)process.exitCode=1;return result;}
  if(template.id==='booking'){
    const config=await json(join(directory,'config/booking.json')),pkg=await json(join(directory,'package.json')),wrangler=await json(join(directory,'wrangler.jsonc'));
    try{assertChoice(config.level,Object.keys(registry.bookingLevels),'Level');assertChoice(config.preset,Object.keys(registry.bookingPresets),'Preset');assertChoice(config.layout,registry.bookingLayouts,'Layout');assertChoice(config.palette,registry.bookingPalettes,'Palette');new Intl.DateTimeFormat('en',{timeZone:config.timezone});checks.push({name:'Konfigurasi booking',status:'pass',detail:`${config.preset} / ${config.level} / ${config.layout} / ${config.palette}`});}catch(e){checks.push({name:'Konfigurasi booking',status:'fail',detail:e.message});}
    const dependencies={...pkg.dependencies,...pkg.devDependencies};checks.push({name:'Proyek mandiri',status:Object.values(dependencies).some(v=>v.startsWith('workspace:'))?'fail':'pass',detail:'Paket bersama berada dalam proyek klien.'});
    for(const [name,value]of Object.entries(dependencies))if(value.startsWith('file:'))checks.push({name,status:await exists(join(directory,value.slice(5),'package.json'))?'pass':'fail',detail:value});
    checks.push({name:'Mode klien',status:wrangler.vars?.DEMO_MODE==='false'?'pass':'fail',detail:'DEMO_MODE harus false; tidak ada pemilih demo publik.'});

    checks.push({name:'Konten contoh',status:config.brand.example?'warn':'pass',detail:'Ganti layanan, profil fiktif, gambar, kontak, dan kebijakan sebelum peluncuran.'});
    if(config.level!=='catalog')checks.push({name:'WhatsApp',status:config.brand.whatsapp?'pass':'warn',detail:'Isi nomor bisnis sebelum membuka tautan WhatsApp.'});
    if(config.level==='full')checks.push({name:'Pembayaran dan tiket',status:'warn',detail:'Pasang TICKET_SECRET dan kunci Midtrans. Verifikasi sandbox, callback, dan pengembalian dana sebelum produksi.'});
    checks.push({name:'Akses staf',status:'warn',detail:'Pasang kata sandi unik melalui secret server. Doctor tidak membaca atau menampilkan rahasia.'});
    const result={command:'doctor',ok:checks.every(c=>c.status!=='fail'),directory,template:'booking',checks};emit(options,result,checks.map(c=>`${c.status.toUpperCase()} ${c.name}: ${c.detail}`).join('\n'));if(!result.ok)process.exitCode=1;return result;
  }
  const config=await json(join(directory,'config/commerce.json')),pkg=await json(join(directory,'package.json'));
  try{assertChoice(config.level,Object.keys(registry.commerceLevels),'Level');assertChoice(config.preset,Object.keys(registry.commercePresets),'Preset');if(config.modules){for(const id of Object.keys(config.modules)){if(!registry.commerceFeatureIds.includes(id)||typeof config.modules[id]!=='boolean')throw new Error('Modul tidak dikenal: '+id);}if(config.modules.loyaltyPoints&&!config.modules.customerAccounts)throw new Error('Poin membutuhkan akun pelanggan.');if(config.modules.membershipTiers&&!config.modules.loyaltyPoints)throw new Error('Membership membutuhkan poin.');if(['catalog','whatsapp'].includes(config.level)&&Object.values(config.modules).some(Boolean))throw new Error('Modul checkout tidak tersedia pada level ini.');}checks.push({name:'Konfigurasi',status:'pass',detail:`${config.level} / ${config.preset}`});}catch(error){checks.push({name:'Konfigurasi',status:'fail',detail:error.message});}
  const unresolved=Object.values({...pkg.dependencies,...pkg.devDependencies}).some(v=>typeof v==='string'&&v.startsWith('workspace:'));
  checks.push({name:'Proyek mandiri',status:unresolved?'fail':'pass',detail:unresolved?'Ada dependensi workspace yang belum disalin.':'Tidak bergantung pada workspace induk.'});
  for(const [name,value]of Object.entries({...pkg.dependencies,...pkg.devDependencies}))if(typeof value==='string'&&value.startsWith('file:'))checks.push({name, status:await exists(join(directory,value.slice(5),'package.json'))?'pass':'fail',detail:value});
  if(['catalog','whatsapp'].includes(config.level))checks.push({name:'Kontak WhatsApp',status:config.brand.whatsapp?'pass':'warn',detail:config.brand.whatsapp||'Isi brand.whatsapp sebelum melayani pelanggan.'});
  if(['store','advanced'].includes(config.level))checks.push({name:'Bank transfer',status:config.bank.accountNumber?'pass':'warn',detail:config.bank.accountNumber?'Periksa nama dan nomor rekening sebelum menerima pembayaran.':'Isi bank atau gunakan COD; transfer belum siap.'});
  if(config.modules?.customerAccounts)checks.push({name:'Email member',status:'warn',detail:'Pasang RESEND_API_KEY dan MEMBER_EMAIL_FROM dari domain pengirim terverifikasi sebelum menggunakan akun member produksi.'});
  if(config.modules?.taxes && !(config.pricing?.taxBps>0))checks.push({name:'Tarif pajak',status:'warn',detail:'Modul pajak aktif, tetapi tarif masih nol. Periksa kewajiban pajak merchant.'});
  checks.push({name:'Produksi',status:'warn',detail:'Verifikasi database pilihan, DEMO_MODE=false, password staf, data produk, pengiriman, dan kunci gateway sebelum menerima transaksi nyata.'});
  const ok=checks.every(check=>check.status!=='fail'),result={command:'doctor',ok,directory,template:template.id,checks};
  emit(options,result,checks.map(c=>`${c.status.toUpperCase().padEnd(4)} ${c.name}: ${c.detail}`).join('\n'));if(!ok)process.exitCode=1;return result;
}

export async function main(argv) {
  const {command,target,options}=parseArguments(argv);
  if(options.version){stdout.write(`${VERSION}\n`);return;}
  if(options.help||command==='help'){stdout.write(HELP);return;}
  if (command === 'adopt-turso') {
    const { deployLanding } = await import('./landing/deploy.mjs');
    const result = await deployLanding({ ...options, adoptTurso: true }, options.json ? { report: () => {} } : undefined);
    emit(options, result, `Receipt Turso ${result.environment} tersimpan untuk ${result.tursoDatabaseName} · outlet ${result.outletId}`);
    return result;
  }
  if (command === 'deploy' || command === 'rollback') {
    const { deployLanding } = await import('./landing/deploy.mjs');
    const result = await deployLanding({ ...options, rollback: command === 'rollback' }, options.json ? { report: () => {} } : undefined);
    const message = result.preflight
      ? `Rencana Core ${result.origin} · layanan ${result.serviceId} · outlet ${result.outletId ?? '—'}`
      : result.dryRun
      ? `Rencana ${result.environment} ${result.origin} · ${result.worker} · build ${result.build}${result.tursoDatabaseName ? ` · Turso ${result.tursoDatabaseName}` : ''}`
      : `Landing ${result.environment} terverifikasi: ${result.origin} · versi ${result.versionId}${result.cafeBackend === 'connected' ? ' · koneksi backend POS terverifikasi' : result.cafeBackend ? ` · POS ${result.cafeRuntime === 'workers' ? 'Workers' : 'Containers'} terverifikasi` : ''}`;
    emit(options, result, message);
    return result;
  }
  const sourceRoot=await findSourceRoot(),registry=await import(pathToFileURL(join(sourceRoot,'packages/registry/src/index.mjs')).href);
  if(command==='list'){emit(options,registry.templates,registry.templates.map(t=>`${t.id.padEnd(12)} ${t.status==='available'?'Siap dicoba':'Direncanakan'}\n  ${t.description}`).join('\n'));return;}
  if(command==='presets'){
    const template=registry.getTemplate(target||options.template||'commerce',{availableOnly:true});
    const value={template:template.id,presets:template.presets,levels:template.levels||{},...(template.id==='commerce'?{features:registry.commerceFeatureLabels}:{})};
    emit(options,value,Object.entries(value.presets).map(([id,p])=>`${id.padEnd(22)} ${p.description}`).join('\n')+(template.levels?'\n\nLevel fitur:\n'+Object.entries(template.levels).map(([id,p])=>`${id.padEnd(22)} ${p.description}`).join('\n'):''));return;
  }
  if(command==='create')return createProject(target,options,sourceRoot,registry);
  return doctor(options,sourceRoot,registry);
}
