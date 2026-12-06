import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const CAFE_WORKERS_ENTRYPOINT = 'CafeBackend';
export const cafeWorkerVersionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const cafeWorkerEntryPath = 'apps/starter/worker/entry.mjs';
// Reviewed at Cafe commit 8c0e19c00d7df97ef05d662bfd9d4210e137ac4e.
const reviewedEntry = 'e1981dee3c438df6f027b3deb2cdc04de9f97c4dadae7ce626bad676d03e5e1d';
export const unverifiedCafeWorker = 'Versi privat Worker POS tidak dapat dibuktikan. Gunakan revisi --cafe-runtime-revision baru.';

export function assertCafeWorkerEntry(contents) {
  if (createHash('sha256').update(contents).digest('hex') !== reviewedEntry) {
    throw new Error('Entrypoint Cafe Workers harus memakai handler HTTP 404 dan binding CafeBackend yang sudah diverifikasi.');
  }
}

export async function readCafeWorkerUpload(path, worker) {
  try {
    const events = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const uploads = events.filter(event => event.type === 'deploy');
    const [upload] = uploads;
    if (uploads.length === 1 && upload.version === 1 &&
        upload.worker_name === worker && cafeWorkerVersionId.test(upload.version_id)) {
      return upload.version_id;
    }
  } catch {
    // Wrangler output is provenance for a single upload, not a source of log messages.
  }
  throw new Error(unverifiedCafeWorker);
}

export function cafeWorkerReceipt(accountId, release, env, environment = 'staging') {
  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME)
    ? env.XDG_STATE_HOME : join(homedir(), '.local', 'state');
  const account = accountId.toLowerCase();
  const directory = join(state, 'tampiloka', 'cafe-workers', account, environment);
  const path = join(directory, release + '.version');
  // Pre-PR #70 staging receipts were stored unsegmented. Reads may fall back
  // to that legacy path for staging only; writes always use the segmented path
  // above, and production must never fall back.
  const legacyPath = join(state, 'tampiloka', 'cafe-workers', account, release + '.version');
  return {
    async read() {
      const readReceipt = async (candidate) => {
        const saved = await readFile(candidate, 'utf8').catch(error => {
          if (error.code === 'ENOENT') return null;
          throw new Error(unverifiedCafeWorker);
        });
        if (saved === null) return null;
        if (!cafeWorkerVersionId.test(saved.trim())) throw new Error(unverifiedCafeWorker);
        return saved.trim();
      };
      const segmented = await readReceipt(path);
      if (segmented !== null) return segmented;
      if (environment !== 'staging') return null;
      return readReceipt(legacyPath);
    },
    async prepare() {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    },
    async record(version) {
      if (!cafeWorkerVersionId.test(version)) throw new Error(unverifiedCafeWorker);
      // A concurrent upload cannot replace proof for a different version.
      const pending = path + '.' + randomUUID();
      try {
        await writeFile(pending, version + '\n', { flag: 'wx', mode: 0o600, flush: true });
        await link(pending, path);
      } catch {
        throw new Error(unverifiedCafeWorker);
      } finally {
        await rm(pending, { force: true });
      }
    },
  };
}
