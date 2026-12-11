import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server.ts';

const result = (text: string) => ({ text, backend: 'test', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, words: [], timestampKind: 'none' as const, retries: 0 });

test('an empty transcript snapshot says whether the meeting has audio and whether more text can still come', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'segments-empty-audio-'));
  // Pieces added to the store directly are finished by the test; the transcriber, if it ever picks one up, waits until the end.
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const app = await startServer({ directory, port: 0, quick: null, heavy: null, recognizer: { async transcribe() { await gate; return result(''); }, close() {} } });
  try {
    const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0];
    const snapshot = async (id: string) => {
      const response = await fetch(`${app.url}/api/meetings/${id}/segments`, { headers: { Cookie: cookie } });
      assert.equal(response.status, 200);
      return await response.json() as { audio?: { pieces: number; coming: boolean; failed: boolean }; segments?: unknown[] };
    };
    const audio = async (id: string) => (await snapshot(id)).audio;
    const empty = app.store.createMeeting('Not recorded');
    assert.deepEqual(await audio(empty.id), { pieces: 0, coming: false, failed: false });
    const silent = app.store.createMeeting('Silent');
    const first = await app.store.addPcm(silent.id, 'mic:t', 0, 0, 16000, Buffer.alloc(64000));
    assert.equal((await audio(silent.id))?.coming, true, 'a queued or running piece may still bring text');
    app.store.completeChunk(first.id, result('') as never);
    assert.deepEqual(await audio(silent.id), { pieces: 1, coming: false, failed: false }, 'transcribed, no speech: silent');
    const second = await app.store.addPcm(silent.id, 'mic:t', 1, 30_000, 16000, Buffer.alloc(64000));
    app.store.db.prepare("UPDATE chunks SET status='failed' WHERE id=?").run(second.id);
    assert.deepEqual(await audio(silent.id), { pieces: 2, coming: false, failed: true });
    const spoken = app.store.createMeeting('Spoken');
    app.store.completeChunk((await app.store.addPcm(spoken.id, 'mic:t', 0, 0, 16000, Buffer.alloc(64000))).id, result('A line of speech.') as never);
    const lines = await snapshot(spoken.id);
    assert.equal(lines.segments?.length, 1);
    assert.equal(lines.audio, undefined, 'with lines, the field is left out (no extra work on every poll)');
  } finally { release(); await app.close(); await rm(directory, { recursive: true, force: true }); }
});
