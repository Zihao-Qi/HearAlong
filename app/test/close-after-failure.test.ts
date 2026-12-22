import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ActionJobs } from '../src/actions.ts';
import { Cooldowns } from '../src/quota.ts';
import { Explorations } from '../src/explorations.ts';
import { JobManager } from '../src/jobs.ts';
import { LiveCapture } from '../src/live.ts';
import { MeetingStore } from '../src/store.ts';

// Shutdown goes on after a failed step, up to closing the database and freeing the folder. So a close() that fails must still
// have waited for its own work.
async function scratch(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'close-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
/** Work that ends a moment later, and says so. */
function later() {
  const work = { ended: false, done: sleep(50).then(() => { work.ended = true; }) };
  return work;
}
const failed = () => { const done = Promise.reject(new Error('fictional full disk')); done.catch(() => {}); return { done, controller: new AbortController() }; };

test('explorations and actions wait for their record writes after a run failed to end', async t => {
  const directory = await scratch(t), options = { directory, clock: Date.now, cooldowns: new Cooldowns() };
  const explorations = new Explorations(options), first = later();
  Object.assign(explorations, { active: failed(), writes: new Map([['x', first.done]]) });
  await assert.rejects(explorations.close(), /fictional full disk/);
  assert.equal(first.ended, true);
  const actions = new ActionJobs({ ...options, store: null as never, runner: null, glossaryFor: async () => null, rootsFor: () => [] }), slot = later(), write = later();
  Object.assign(actions, { running: new Map<string, unknown>([['a', failed()], ['b', { done: slot.done, controller: new AbortController() }]]), writes: new Map([['x', write.done]]) });
  await assert.rejects(actions.close(), /fictional full disk/);
  assert.deepEqual([slot.ended, write.ended], [true, true]);
});

test('transcription waits for the block under way after its recognizer failed to close', async t => {
  const store = new MeetingStore(await scratch(t)); t.after(() => store.close());
  const jobs = new JobManager(store, { async transcribe() { throw new Error('unused'); }, async close() { throw new Error('fictional close failure'); } });
  const block = later();
  Object.assign(jobs, { drained: block.done });
  await assert.rejects(jobs.close(), /fictional close failure/);
  assert.equal(block.ended, true);
});

test('live capture stops its echo workers when the held audio cannot be listed', async t => {
  const store = new MeetingStore(await scratch(t)); t.after(() => store.close());
  const live = new LiveCapture(store, { echo: null });
  let closed = 0;
  Object.assign(live, { echo: { async flush() {}, async close() { closed++; } } });
  t.mock.method(store, 'heldSources', () => { throw new Error('fictional read failure'); });
  await assert.rejects(live.close(), /fictional read failure/);
  assert.equal(closed, 1);
});
