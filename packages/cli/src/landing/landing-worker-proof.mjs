import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const landingWorkerId = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
export const unverifiedLandingWorker = 'Kepemilikan Worker landing awal tidak dapat dibuktikan.';

export function landingWorkerProof(account, worker, owner, env) {
  const root = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME)
    ? env.XDG_STATE_HOME : join(homedir(), '.local', 'state');
  const scope = createHash('sha256').update(JSON.stringify([account.toLowerCase(), worker, owner])).digest('hex');
  const directory = join(root, 'tampiloka', 'landing-workers');

  async function read(key, format) {
    const value = await readFile(join(directory, scope + key), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw new Error(unverifiedLandingWorker);
    });
    if (value === null) return null;
    if (!format.test(value.trim())) throw new Error(unverifiedLandingWorker);
    return value.trim();
  }

  async function record(key, value, format) {
    const path = join(directory, scope + key);
    const pending = path + '.' + randomUUID();
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(pending, value + '\n', { flag: 'wx', mode: 0o600, flush: true });
      await link(pending, path).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
      return await read(key, format);
    } catch {
      throw new Error(unverifiedLandingWorker);
    } finally {
      await rm(pending, { force: true });
    }
  }

  const tagFormat = /^tl-landing-[a-f0-9]{32}$/;
  return {
    async tag({ reserve = false } = {}) {
      const tag = await read('.tag', tagFormat);
      if (tag || !reserve) return tag;
      return await record('.tag', 'tl-landing-' + randomBytes(16).toString('hex'), tagFormat);
    },
    async workerId() {
      return await read('.id', landingWorkerId);
    },
    async pin(id) {
      if (!landingWorkerId.test(id) || await record('.id', id, landingWorkerId) !== id) {
        throw new Error(unverifiedLandingWorker);
      }
    },
  };
}
