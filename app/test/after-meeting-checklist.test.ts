// The after-meeting checklist's lines (right-pane redesign §7), from the served app.js: Notes, Project (project meetings) and
// Plans, each done, running, or with the one button to do next.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const source = app.slice(app.indexOf('function checklistSteps()'), app.indexOf('function renderChecklist()'));
assert.ok(source.startsWith('function checklistSteps()') && source.length > 200);

type State = { notes?: unknown; job?: string; project?: boolean; proposals?: { meetingId: string }[]; run?: unknown; plans?: unknown; names?: object };
function lines(state: State) {
  const context: Record<string, unknown> = {
    meetingId: 'm1',
    notesView: { owner: 'm1', data: { notes: state.notes ?? null, job: state.job ? { state: state.job } : null } },
    projectView: { project: state.project ? { id: 'p1' } : null, data: state.project ? { proposals: state.proposals ?? [] } : null, run: state.run ?? null },
    plansView: state.plans === undefined ? null : { owner: 'm1', data: state.plans },
    meetingOf: (p: { meetingId: string }) => p.meetingId,
    $: () => ({ disabled: false }),
    names: { step: () => state.names ?? null },
  };
  runInNewContext(`${source}\nglobalThis.out = checklistSteps();`, context);
  return [...(context.out as { id: string; note?: string; button?: string; done?: boolean }[])].map(s => `${s.id}:${s.button ? `[${s.button}]` : s.note}${s.done ? ' ✓' : ''}`);
}
const notes = { version: 2 };
const plans = (over: object = {}) => ({ enabled: true, run: null, current: null, ...over });

test('checklist: before the notes, Notes offers Write and the rest waits', () => {
  assert.deepEqual(lines({ project: true, plans: plans() }), ['notes:[Write]', 'project:after notes', 'plans:after notes']);
  assert.deepEqual(lines({ job: 'running', plans: plans() }), ['notes:writing…', 'plans:after notes'], 'no Project line outside a project');
});

test('checklist: Project counts what waits first, then offers a review of unread notes, then says reviewed', () => {
  const done = { state: 'done', notesVersion: 2 };
  assert.deepEqual(lines({ notes, project: true, run: { state: 'running', notesVersion: 2 } })[1], 'project:reviewing…');
  assert.deepEqual(lines({ notes, project: true, run: done, proposals: [{ meetingId: 'm1' }, { meetingId: 'm1' }, { meetingId: 'm2' }] })[1], 'project:[2 to review]');
  // Moved in after its notes (no run for this project), an older run, or a failed one: "Review for this project".
  for (const run of [null, { state: 'done', notesVersion: 1 }, { state: 'failed', notesVersion: 2 }]) assert.deepEqual(lines({ notes, project: true, run })[1], 'project:[Review for this project]');
  assert.deepEqual(lines({ notes, project: true, run: done })[1], 'project:reviewed ✓');
});

test('checklist: Plans starts after the notes, follows the run, and has no line while planning is off', () => {
  assert.deepEqual(lines({ notes, plans: plans() }), ['notes:done ✓', 'plans:[Start]']);
  assert.deepEqual(lines({ notes, plans: plans({ run: { state: 'waiting' } }) })[1], 'plans:planning…');
  assert.deepEqual(lines({ notes, plans: plans({ run: { state: 'running' } }) })[1], 'plans:planning…');
  assert.deepEqual(lines({ notes, plans: plans({ run: { state: 'done' }, current: { version: 1 } }) })[1], 'plans:done ✓');
  assert.deepEqual(lines({ notes, plans: plans({ enabled: false }) }), ['notes:done ✓']);
  assert.deepEqual(lines({ notes }), ['notes:done ✓', 'plans:'], 'not read yet: the line waits, without a button');
});

test('checklist: Names comes first when voices were told apart, and the rest stays as it is', () => {
  assert.deepEqual(lines({ notes, plans: plans(), names: { id: 'names', button: 'Add names', optional: true } }), ['names:[Add names]', 'notes:done ✓', 'plans:[Start]']);
});
