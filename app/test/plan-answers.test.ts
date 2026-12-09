// Plan answers as suggestions (right-pane redesign §6.4): which answers are suggested, and how the waiting ones follow the plans.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MeetingStore } from '../src/store.ts';
import { Memory, type Item } from '../src/memory.ts';
import { Proposals } from '../src/proposals.ts';
import { planAnswerPlans } from '../src/plans/answers.ts';
import type { CheckedPlan } from '../src/plans/validate.ts';
import type { BulletLink, Tag } from '../src/links.ts';

const record = { version: 1, notes: { summary: [], decisions: [], actions: [{ text: 'Task', cites: ['s2'] }], openQuestions: [{ text: 'Q one', cites: ['s1'] }, { text: 'Q two', cites: ['s3'] }], otherMatters: [], needsReview: [], otherTalk: [], suggestedTitle: null } } as never;
const plan = (id: string, from: { section: string; index: number }[], answer: Partial<NonNullable<CheckedPlan['answer']>> | null = {}) => ({
  id, origin: { run: 'run-1', version: 1 }, originPins: { notesVersion: 1 }, fromItems: from.map((f, i) => ({ ref: `N${i + 1}`, section: f.section, text: '', index: f.index })),
  answer: answer && { text: 'The alcove.', complete: true, open: null, basis: ['k1'], check: 'checked', ...answer },
}) as unknown as CheckedPlan;
const item = (id: string, type: Item['type'], status: Item['status'] = 'open') => ({ id, type, status, text: id, fields: {}, version: 3 }) as unknown as Item;
const items = new Map([['Q-1', item('Q-1', 'question')], ['Q-2', item('Q-2', 'question')], ['Q-3', item('Q-3', 'question', 'answered')], ['T-1', item('T-1', 'todo')]]);
const tags: Record<string, Tag[]> = { 'openQuestions:0': [{ id: 'Q-1', label: 'Q-1' }], 'openQuestions:1': [{ id: 'Q-2', label: 'Q-2' }], 'actions:0': [{ id: 'T-1', label: 'T-1' }] };
const want = (plans: CheckedPlan[], t = tags) => planAnswerPlans({ meetingId: 'm1', doc: { version: 4, plans }, notes: record, tags: t, links: [] as BulletLink[], items });

test('plan answers: only a complete, checked answer for exactly one linked open question', () => {
  const [made] = want([plan('p1', [{ section: 'openQuestions', index: 0 }])]);
  assert.deepEqual([made.kind, made.sourceText, made.summary, made.targets, made.changes], ['update', 'The alcove.', 'Q-1 answered', { 'Q-1': 3 },
    [{ op: 'answer', item: 'Q-1', text: 'The alcove.', source: made.source }]]);
  assert.deepEqual(made.source, { kind: 'planAnswer', meetingId: 'm1', run: 'run-1', version: 4, plan: 'p1', answerHash: (made.source as { answerHash: string }).answerHash });
  assert.match(made.key, /^planAnswer:m1:run-1:p1:[0-9a-f]{16}$/);
  // Not suggested: a partial or unchecked answer, no answer, no link, two questions, a closed question, an answer too long to keep whole.
  assert.deepEqual(want([
    plan('partial', [{ section: 'openQuestions', index: 0 }], { complete: false }),
    plan('unchecked', [{ section: 'openQuestions', index: 0 }], { check: 'proposal' }),
    plan('none', [{ section: 'openQuestions', index: 0 }], null),
    plan('unlinked', [{ section: 'openQuestions', index: 5 }]),
    plan('two', [{ section: 'openQuestions', index: 0 }, { section: 'openQuestions', index: 1 }]),
    plan('long', [{ section: 'openQuestions', index: 0 }], { text: 'x'.repeat(601) }),
  ]), []);
  // A to-do linked beside the one question does not matter.
  assert.deepEqual(want([plan('mixed', [{ section: 'openQuestions', index: 0 }, { section: 'actions', index: 0 }])]).map(p => p.summary), ['Q-1 answered']);
  assert.deepEqual(want([plan('closed', [{ section: 'openQuestions', index: 0 }])], { 'openQuestions:0': [{ id: 'Q-3', label: 'Q-3 answered' }] }), []);
  // Another answer text is another suggestion.
  assert.notEqual(want([plan('p1', [{ section: 'openQuestions', index: 0 }], { text: 'The hall.' })])[0].key, made.key);
});

test('plan answers: waiting ones follow the plans; one answered, refused or withdrawn is never asked again', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'plan-answers-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new MeetingStore(directory); t.after(() => store.close());
  const project = 'project-1';
  const memory = new Memory(store);
  let m1Project: string | null = project;
  const proposals = new Proposals(store, memory, { directory, runner: null, clock: Date.now, projectOf: id => id === 'm1' ? m1Project : project, notesFor: async () => null });
  t.after(() => proposals.close());
  memory.apply(project, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'create', type: 'question', text: 'Where does the robot dock?', confirmed: true, source: { kind: 'app' } }] });
  const one = want([plan('p1', [{ section: 'openQuestions', index: 0 }])]);
  proposals.syncPlanAnswers(project, 'm1', one);
  proposals.syncPlanAnswers(project, 'm1', one);
  assert.equal(proposals.list(project).length, 1, 'made once');
  assert.equal(proposals.list(project)[0].meetingId, 'm1');
  // Plan again (another run, so another key): the old one is withdrawn, the new one made.
  const again = one.map(p => ({ ...p, key: p.key.replace('run-1', 'run-2') }));
  proposals.syncPlanAnswers(project, 'm1', again);
  assert.deepEqual(proposals.list(project).map(p => p.summary), ['Q-1 answered']);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM memory_proposals WHERE status='withdrawn'").get()!.n, 1);
  // The first run's plans back (say, the newer version failed to load): a withdrawn suggestion stays withdrawn.
  proposals.syncPlanAnswers(project, 'm1', one);
  assert.equal(proposals.list(project).length, 0, 'the new one is withdrawn, the old one not made again');
  proposals.syncPlanAnswers(project, 'm1', again);
  assert.equal(proposals.list(project).length, 0);
  // Other meetings' answers are left alone.
  proposals.syncPlanAnswers(project, 'm2', one.map(p => ({ ...p, key: p.key.replace(':m1:', ':m2:'), source: { ...p.source, meetingId: 'm2' } as never,
    changes: p.changes.map(c => ({ ...c, source: { ...(c as { source: object }).source, meetingId: 'm2' } })) as never })));
  proposals.syncPlanAnswers(project, 'm1', []);
  assert.equal(proposals.list(project).length, 1);
  // A notes run for the meeting withdraws the suggestions of bullets that are gone, never a plan's answer.
  const third = one.map(p => ({ ...p, key: p.key.replace('run-1', 'run-3') }));
  proposals.syncPlanAnswers(project, 'm1', third);
  proposals.publish(project, 'm1', 'notes-run', [], new Set());
  assert.deepEqual(proposals.list(project).filter(p => p.meetingId === 'm1').map(p => p.summary), ['Q-1 answered']);
  // No, then the meeting moves to another project, then Undo: the reopened answer is withdrawn with the next sweep.
  const [waiting] = proposals.list(project).filter(p => p.meetingId === 'm1');
  proposals.reject(project, waiting.id);
  m1Project = 'project-2';
  proposals.reopen(project, waiting.id);
  proposals.withdrawStale(project);
  assert.equal(proposals.list(project).some(p => p.id === waiting.id), false);
  // Only the moved meeting's: m2 stays in the project, and its answer waits.
  assert.deepEqual(proposals.list(project).map(p => p.meetingId), ['m2']);
});
