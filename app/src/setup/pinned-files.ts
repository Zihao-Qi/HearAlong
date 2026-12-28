import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, rm, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** A model made of several files, each named with its size and SHA-256 at one fixed revision. */
export type PinnedModel = { name: string; /** Left out of the names on this Mac. */ folder?: string; base: string; stage: string; /** A damaged copy is replaced by a whole one, not left for the user to move aside. */ replace?: boolean; files: readonly (readonly [path: string, size: number, sha256: string])[] };
const local = (model: PinnedModel, name: string) => name.startsWith(model.folder ?? '\0') ? name.slice(model.folder!.length) : name;
/** Every file has its size; what is in them was verified when they were put in place. */
export function pinnedWhole(model: PinnedModel, root: string) {
  try { return model.files.every(([name, size]) => statSync(join(root, local(model, name))).size === size); } catch { return false; }
}
export const pinnedBytes = (model: PinnedModel) => model.files.reduce((sum, [, size]) => sum + size, 0);

/** Every file of the manifest is there, whole and unchanged. */
export async function verifyPinned(model: PinnedModel, root: string) {
  try {
    if (!(await lstat(root)).isDirectory()) return false;
    for (const [name, size, sha] of model.files) {
      const path = join(root, local(model, name)), info = await lstat(path);
      if (!info.isFile() || info.size !== size) return false;
      const hash = createHash('sha256');
      for await (const part of createReadStream(path)) hash.update(part);
      if (hash.digest('hex') !== sha) return false;
    }
    return true;
  } catch { return false; }
}

/** Downloads beside `root` and moves it into place once every file is verified. Never modifies an existing directory in place. */
export async function installPinned(model: PinnedModel, root: string, signal: AbortSignal, fetchFile: (url: string, init?: RequestInit) => Promise<Response> = fetch, progress?: (bytes: number) => void) {
  const parent = dirname(root), total = pinnedBytes(model);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (await lstat(root).catch(() => null)) {
    if (await verifyPinned(model, root)) return;
    if (!model.replace) throw new Error(`The ${model.name} model is incomplete or damaged. Move ${root} aside and retry.`);
  }
  const space = await statfs(parent);
  if (space.bavail * space.bsize < total + 100_000_000) throw new Error(`Free at least ${Math.ceil((total + 100_000_000) / 1_000_000)} MB to download ${model.name}.`);
  const stage = await mkdtemp(join(parent, model.stage));
  try {
    let done = 0;
    for (const [name, size, sha] of model.files) {
      signal.throwIfAborted();
      const path = join(stage, local(model, name));
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const file = await open(path, 'wx', 0o600);
      try {
        const response = await fetchFile(model.base + name, { signal });
        if (response.status !== 200 || !response.body) {
          await response.body?.cancel(); throw new Error(`${model.name} download returned HTTP ${response.status}.`);
        }
        const hash = createHash('sha256');
        let bytes = 0;
        for await (const part of response.body) {
          signal.throwIfAborted();
          bytes += part.length;
          if (bytes > size) throw new Error(`Unexpected ${model.name} file size.`);
          hash.update(part);
          await file.writeFile(part);
          progress?.(done + bytes);
        }
        if (bytes !== size || hash.digest('hex') !== sha) throw new Error(`${model.name} file verification failed: ${name}.`);
      } finally { await file.close(); }
      done += size;
    }
    signal.throwIfAborted();
    if (model.replace) await rm(root, { recursive: true, force: true });
    await rename(stage, root);
  } finally { await rm(stage, { recursive: true, force: true }); }
}
