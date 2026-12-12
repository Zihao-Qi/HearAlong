import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const code = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const lines = code.slice(code.indexOf('// The last citation'), code.indexOf('function activeRange()'));

test('cited lines stay marked when new speech redraws their paragraph', () => {
  assert.ok(lines.includes('function segmentNode('), 'slice holds segmentNode');
  const el = () => { const classes = new Set<string>(); return { dataset: {} as Record<string, string>, id: '', append() {},
    classList: { add: (c: string) => classes.add(c), has: (c: string) => classes.has(c) } }; };
  const context: Record<string, unknown> = { el };
  runInNewContext(`${lines}\nthis.cite = ids => { citedLines = new Set(ids); }; this.segmentNode = segmentNode;`, context);
  const make = (id: string) => (context.segmentNode as (s: unknown) => ReturnType<typeof el>)({ id, text: 'Fictional words', edits: [] });
  (context.cite as (ids: string[]) => void)(['a:0', 'a:1']);
  for (const id of ['a:0', 'a:1']) {
    const line = make(id);
    assert.ok(line.classList.has('cited'), `${id} is rebuilt cited`);
    assert.ok(!line.classList.has('flash'), `${id}: the one-time flash is not replayed`);
  }
  assert.ok(!make('b:0').classList.has('cited'), 'uncited lines are unmarked');
});
