import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, rm, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ultraDirectory } from '../apple-speech.ts';

// Parakeet Ultra by Moondream (NVIDIA Parakeet TDT v3), Core ML conversion by FluidInference, CC BY 4.0.
// AnySpeechRecognizer supplies its own frontend. No second encoder or unused preprocessor.
const base = 'https://huggingface.co/FluidInference/parakeet-ultra-coreml/resolve/95eaa59a39d4394f047a4dc5cce480388a60d1b6/';
export const ultraFiles = [
  ['Decoder.mlmodelc/analytics/coremldata.bin', 243, 'fe92b6cfaa012abd5248c0bc877832f19807015abffc60d87b8ccc8ccb48b3b5'],
  ['Decoder.mlmodelc/coremldata.bin', 560, '3b06e66768f0df7e21795f50e2b29300e33eeb1a2579dc42c695279c2d308497'],
  ['Decoder.mlmodelc/model.mil', 13110, '956f600207f88396017ca5c96cfa3acd5bfee60835a5b44b762e033a8fb28955'],
  ['Decoder.mlmodelc/weights/weight.bin', 23604992, '02a0d219f281b9665bc10c8768649403b2eebbbf4b44c627041d948e0de11bb4'],
  ['Encoder.mlmodelc/analytics/coremldata.bin', 243, 'd87101d824d6723cf95304da33755c3c60e762663b9ef2b0c4bd0aa166a09a0d'],
  ['Encoder.mlmodelc/coremldata.bin', 514, '397a84a4062f563cbc5f56077c674f09a61d85be5090f61d2f1932afb92ac0fe'],
  ['Encoder.mlmodelc/model.mil', 1002653, 'f5d601568a4171d99a314c0fe3f6bc67715da2623732a3fb566e050ea83e5848'],
  ['Encoder.mlmodelc/weights/weight.bin', 594211328, '315ba01f33cadbf601d43ac7f5c86208b7aa75fdaa34705c9869d5abe3521c9b'],
  ['JointDecisionv3.mlmodelc/analytics/coremldata.bin', 243, '68d38ca646aebafa7a9329e2efda50f5767c49e89fdb5f77f212072bb66f97c4'],
  ['JointDecisionv3.mlmodelc/coremldata.bin', 592, '5e3af5a4ce686f6c237cadbd9284e10d333bc0e1546633cd0e430e6194044bc4'],
  ['JointDecisionv3.mlmodelc/model.mil', 11777, '791b3c3cf3eb2079c84623fc880f6bba008d1366e5f8b03e9a8ed8bd4d7194a0'],
  ['JointDecisionv3.mlmodelc/weights/weight.bin', 12642764, '3f310b85b82341c53ec383025ab094a4e462ee1c592e1ad7c6bfe39cff66ca25'],
  ['parakeet_vocab.json', 151122, '7ec60e05f1b24480736ec0eed40900f4626bce1fa9a60fd700ec7e2a59198735'],
] as const;
export const ultraBytes = ultraFiles.reduce((sum, [, size]) => sum + size, 0);

/** A bundle becomes selectable only after the complete pinned manifest has been verified. */
export async function verifyUltra(directory: string) {
  const root = ultraDirectory(directory);
  try {
    if (!(await lstat(root)).isDirectory()) return false;
    for (const [name, size, sha] of ultraFiles) {
      const path = join(root, name), info = await lstat(path);
      if (!info.isFile() || info.size !== size) return false;
      const hash = createHash('sha256');
      for await (const part of createReadStream(path)) hash.update(part);
      if (hash.digest('hex') !== sha) return false;
    }
    return true;
  } catch { return false; }
}

/** Only an explicit Download & use starts a transfer. Never modify an existing directory in place. */
export async function installUltra(directory: string, signal: AbortSignal, fetchFile = fetch) {
  const root = ultraDirectory(directory), parent = dirname(root);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (await lstat(root).catch(() => null)) {
    if (await verifyUltra(directory)) return;
    throw new Error(`The Ultra model is incomplete or damaged. Move ${root} aside and retry.`);
  }
  const space = await statfs(parent);
  if (space.bavail * space.bsize < ultraBytes + 100_000_000) throw new Error('Free at least 732 MB to download Ultra.');
  const stage = await mkdtemp(join(parent, '.ultra-'));
  try {
    for (const [name, size, sha] of ultraFiles) {
      signal.throwIfAborted();
      const path = join(stage, name);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const file = await open(path, 'wx', 0o600);
      try {
        const response = await fetchFile(base + name, { signal });
        if (response.status !== 200 || !response.body) {
          await response.body?.cancel(); throw new Error(`Ultra download returned HTTP ${response.status}.`);
        }
        const hash = createHash('sha256');
        let bytes = 0;
        for await (const part of response.body) {
          signal.throwIfAborted();
          bytes += part.length;
          if (bytes > size) throw new Error('Unexpected Ultra file size.');
          hash.update(part);
          await file.writeFile(part);
        }
        if (bytes !== size || hash.digest('hex') !== sha) throw new Error(`Ultra file verification failed: ${name}.`);
      } finally { await file.close(); }
    }
    signal.throwIfAborted();
    await rename(stage, root);
  } finally { await rm(stage, { recursive: true, force: true }); }
}
