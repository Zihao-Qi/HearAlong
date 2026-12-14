import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MeetingStore } from '../src/store.ts';

const result = { text: 'Fictional line.', backend: 'test', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, words: [], timestampKind: 'none' as const };

test('a speech switch waits for recorded blocks on their first try, queued or running, not for retries or imports', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'first-try-live-'));
  const store = new MeetingStore(directory);
  try {
    const meeting = store.createMeeting('Fictional choir rehearsal');
    assert.equal(store.firstTryLivePending(), false);
    const chunk = await store.addPcm(meeting.id, 'mic:fiction', 0, 0, 16000, Buffer.alloc(64000));
    assert.equal(store.firstTryLivePending(), true, 'queued, first try');
    store.startChunk(chunk.id);
    assert.equal(store.chunks(meeting.id)[0].attempts, 1);
    assert.equal(store.firstTryLivePending(), true, 'running its first try');
    store.failChunk(chunk.id, 'fictional failure', Date.now() + 60_000);
    assert.equal(store.firstTryLivePending(), false, 'a retry after a failure does not hold the switch');
    store.startChunk(chunk.id);
    assert.equal(store.firstTryLivePending(), false, 'nor does its second run');
    store.completeChunk(chunk.id, result);
    assert.equal(store.firstTryLivePending(), false);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});
