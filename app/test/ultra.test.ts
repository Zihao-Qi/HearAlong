import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installUltra, ultraBytes, ultraFiles, verifyUltra } from '../src/setup/ultra.ts';

test('compact Ultra uses only the standard encoder, decoder, joint and vocabulary', () => {
  assert.equal(ultraBytes, 631_640_141);
  assert.deepEqual([...new Set(ultraFiles.map(([path]) => path.split('/')[0]))],
    ['Decoder.mlmodelc', 'Encoder.mlmodelc', 'JointDecisionv3.mlmodelc', 'parakeet_vocab.json']);
});

test('a corrupt, truncated or cancelled Ultra transfer leaves no installed or staging files', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ha-ultra-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const size of [1, ultraFiles[0][1], ultraFiles[0][1] + 1]) {
    await assert.rejects(installUltra(directory, new AbortController().signal, async url => {
      assert.match(String(url), /^https:\/\/huggingface\.co\/FluidInference\/parakeet-ultra-coreml\/resolve\/[a-f0-9]{40}\//);
      return new Response(Buffer.alloc(size));
    }), /verification failed|file size/);
    assert.equal(await verifyUltra(directory), false);
    assert.deepEqual(await readdir(join(directory, 'models')), []);
  }
  await assert.rejects(installUltra(directory, AbortSignal.abort(), async () => assert.fail('unexpected fetch')), /abort/i);
  assert.deepEqual(await readdir(join(directory, 'models')), []);
});
