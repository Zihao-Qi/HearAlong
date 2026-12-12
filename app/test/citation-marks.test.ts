import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const code = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const lines = code.slice(code.indexOf('// The last citation shown:'), code.indexOf('function activeRange()'));

test('a cited line keeps its marks, and its running flash, when new speech redraws its paragraph', () => {
  assert.ok(lines.includes('function segmentNode('), 'slice holds segmentNode');
  let now = 10_000;
  const el = () => { const classes = new Set<string>(); return { dataset: {} as Record<string, string>, style: { animationDelay: '' }, id: '', append() {},
    classList: { add: (c: string) => classes.add(c), has: (c: string) => classes.has(c) } }; };
  const context: Record<string, unknown> = { el, performance: { now: () => now } };
  runInNewContext(`${lines}\nthis.setCitation = value => { citation = value; }; this.segmentNode = segmentNode;`, context);
  const make = (id: string) => (context.segmentNode as (s: unknown) => ReturnType<typeof el>)({ id, text: 'Fictional words', edits: [] });
  (context.setCitation as (c: unknown) => void)({ ids: new Set(['a:0', 'a:1']), flashId: 'a:0', flashedAt: 9_000 });
  const first = make('a:0'), second = make('a:1'), other = make('b:0');
  assert.ok(first.classList.has('cited') && first.classList.has('flash'), 'the first cited line is rebuilt cited and still flashing');
  assert.equal(first.style.animationDelay, '-1000ms', 'the flash continues where it was, not from the start');
  assert.ok(second.classList.has('cited') && !second.classList.has('flash'), 'other cited lines are cited only');
  assert.ok(!other.classList.has('cited') && !other.classList.has('flash'), 'uncited lines are unmarked');
  now = 12_400;
  const later = make('a:0');
  assert.ok(later.classList.has('cited') && !later.classList.has('flash'), 'after the flash ends a rebuilt line stays cited without flashing again');
});
