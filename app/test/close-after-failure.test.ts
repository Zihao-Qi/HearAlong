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
import { Memory } from '../src/memory.ts';
import { NotesJobs, type NoteItem, type NotesRecord } from '../src/notes.ts';
import { Proposals } from '../src/proposals.ts';
import { MeetingStore } from '../src/store.ts';

// Shutdown goes on after a failed step, up to closing the database and freeing the folder. So a close() that fails must still
// have waited for its own work.
async function scratch(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'close-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
/** Work that ends a moment later, and says so. */
function later(ms = 50) {
  const work = { ended: false, controller: new AbortController(), done: sleep(ms).then(() => { work.ended = true; }) };
  return work;
}
const failed = () => { const done = Promise.reject(new Error('fictional full disk')); done.catch(() => {}); return { done, controller: new AbortController() }; };
type Closing = { close(): Promise<void> };

test('explorations, answers, notes and memory updates wait for their other work after one failed to end', async t => {
  const store = new MeetingStore(await scratch(t)); t.after(() => store.close());
  const options = { store, directory: await scratch(t), clock: Date.now, cooldowns: new Cooldowns(), glossaryFor: async () => null };
  const make: Record<string, () => Closing> = {
    explorations: () => new Explorations(options),
    actions: () => new ActionJobs({ ...options, runner: null, rootsFor: () => [] }),
    notes: () => new NotesJobs({ ...options, runner: null }),
    memory: () => new Proposals(store, new Memory(store), { ...options, runner: null, notesFor: async () => null, projectOf: () => 'p' }),
  };
  /** One job has failed; `work` is what else is still going on. */
  const check = async (kind: string, state: object, work: { ended: boolean }[]) => {
    const jobs = Object.assign(make[kind](), state);
    await assert.rejects(jobs.close(), /fictional full disk/, kind);
    assert.deepEqual(work.map(w => w.ended), work.map(() => true), kind);
  };
  const running = (other: object) => new Map<string, object>([['a', failed()], ['b', other]]);
  // Each starts its own work right before its check: work begun earlier could have ended by itself.
  const write = later();
  await check('explorations', { active: failed(), writes: new Map([['x', write.done]]) }, [write]);
  for (const [slotMs, writeMs] of [[120, 20], [20, 120]]) {
    const slot = later(slotMs), record = later(writeMs);
    await check('actions', { running: running(slot), writes: new Map([['x', record.done]]) }, [slot, record]);
  }
  const note = later();
  await check('notes', { running: running(note) }, [note]);
  const update = later(), brief = later();
  await check('memory', { running: running(update), briefBusy: new Map([['p', brief.done]]) }, [update, brief]);
});

for (const ask of ['run', 'busy'] as const) test(`a memory update whose failure cannot be saved either does not end the server, and ends at the next ${ask} question`, async t => {
  const warnings: string[] = [], unhandled: unknown[] = [];
  t.mock.method(console, 'warn', (message: string) => { warnings.push(message); });
  const store = new MeetingStore(await scratch(t)); t.after(() => store.close());
  const note: NoteItem = { section: 'decisions', text: 'Paint the fictional shed', cites: ['s1'], startMs: 0, quote: 'Paint the fictional shed', quoteIn: 'corrected', owner: null };
  const notes = { version: 1, meetingId: 'm', input: { inputHash: 'h' }, sources: { s1: { startMs: 0, endMs: 900, text: note.text, originalText: note.text, revision: 0 } },
    notes: { suggestedTitle: null, summary: [], decisions: [note], actions: [], openQuestions: [], otherMatters: [], needsReview: [], otherTalk: [] } } as unknown as NotesRecord;
  const proposals = new Proposals(store, new Memory(store), { directory: await scratch(t), clock: Date.now, notesFor: async () => notes, projectOf: () => 'p',
    runner: async () => {
      store.db.exec("CREATE TRIGGER full BEFORE UPDATE ON memory_runs BEGIN SELECT RAISE(ABORT, 'fictional full disk'); END");
      throw new Error('fictional model failure');
    } });
  const record = (error: unknown) => { unhandled.push(error); };
  process.on('unhandledRejection', record); t.after(() => { process.off('unhandledRejection', record); });
  await proposals.start('m');
  while (proposals.busy('m')) await sleep(5);
  await sleep(20); // Node reports an unhandled rejection after the current turn.
  assert.deepEqual(unhandled, []);
  assert.ok(warnings.includes('Memory update: fictional full disk'), warnings.join('\n'));
  const state = () => (store.db.prepare('SELECT state FROM memory_runs').get() as { state: string }).state;
  proposals[ask]('m');
  assert.equal(state(), 'running', 'nothing can be written yet');
  store.db.exec('DROP TRIGGER full');
  store.db.exec('BEGIN'); proposals[ask]('m'); store.db.exec('ROLLBACK'); // a deletion that fails after asking
  assert.equal(state(), 'running');
  proposals[ask]('m'); // the page asks `run`; a deletion asks `busy` first
  assert.equal(state(), 'failed', 'once the disk has room, it can be tried again, and its meeting deleted, without a restart');
  await proposals.close();
});

// An abort reason is a plain string, not an Error.
for (const thrown of [new Error('fictional read failure'), 'fictional read failure']) test(`an answer or a plan run that breaks outside its own error handling (${typeof thrown}) ends as failed, not as running`, async t => {
  t.mock.method(console, 'warn', () => {});
  const directory = await scratch(t), options = { directory, clock: Date.now, cooldowns: new Cooldowns() }, ended: string[] = [];
  const broken = <T extends object>(jobs: T): T => { Object.assign(jobs, { async run() { throw thrown; } }); return jobs; };
  const explorations = broken(new Explorations({ ...options, onEnd: job => { ended.push(job.state); } }));
  const plan = await explorations.submit('m1', { kind: 'plan', work: async () => 'unused' });
  const actions = broken(new ActionJobs({ ...options, store: null as never, runner: null, glossaryFor: async () => null, rootsFor: () => [] }));
  const job = { id: 'a1', meetingId: 'm1', action: 'explain', state: 'queued', createdAt: 1, error: null as string | null, context: { roots: [] } };
  Object.assign(actions, { jobs: new Map([[job.id, job]]), queue: [job.id] });
  (actions as unknown as { dispatch(): void }).dispatch();
  await sleep(20);
  assert.deepEqual([explorations.get(plan.id)!.state, explorations.get(plan.id)!.error, ended], ['failed', 'fictional read failure', ['failed']]);
  assert.deepEqual([job.state, job.error], ['failed', 'fictional read failure']);
  assert.deepEqual([explorations.busy('m1'), actions.busy('m1')], [false, false]);
  await explorations.close(); await actions.close();
});

test('transcription waits for the block under way after its recognizer failed to close', async t => {
  const store = new MeetingStore(await scratch(t)); t.after(() => store.close());
  const jobs = new JobManager(store, { async transcribe() { throw new Error('unused'); }, async close() { throw new Error('fictional close failure'); } });
  const block = later();
  Object.assign(jobs, { drained: block.done });
  await assert.rejects(jobs.close(), /fictional close failure/);
  assert.equal(block.ended, true);
});

for (const step of ['flush', 'list', 'close'] as const) test(`live capture waits for its saves and stops its echo workers when its ${step} step fails`, async t => {
  const store = new MeetingStore(await scratch(t)); t.after(() => store.close());
  const live = new LiveCapture(store, { echo: null }), save = later(), sweep = later(80);
  const fail = (at: string) => { if (at === step) throw new Error(`fictional ${at} failure`); };
  let closed = 0;
  Object.assign(live, { echo: { async flush() { fail('flush'); }, async close() { closed++; fail('close'); } }, sources: new Map([['mic:x', { chain: save.done }]]), sweeping: sweep.done });
  t.mock.method(store, 'heldSources', () => { fail('list'); return []; });
  await assert.rejects(live.close(), new RegExp(`fictional ${step} failure`));
  assert.deepEqual([closed, save.ended, sweep.ended], [1, true, true]);
});
