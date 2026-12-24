import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');

// app-check starts from an empty profile, so replacing an older worker in an open tab is checked here.
test('the worker takes over an open tab and removes old caches', async () => {
  const listeners: Record<string, ((event: unknown) => void)[]> = {};
  const calls: string[] = [];
  const kept = new Set(['starting-v3', 'starting-v4']);
  const self = {
    addEventListener: (type: string, listener: (event: unknown) => void) => { (listeners[type] ??= []).push(listener); },
    skipWaiting: async () => { calls.push('skipWaiting'); },
    clients: { claim: async () => { calls.push('claim'); } },
  };
  const caches = { open: async () => ({ addAll: async () => {} }), keys: async () => [...kept], delete: async (key: string) => kept.delete(key) };
  runInNewContext(source, { self, caches, fetch: async () => { throw new Error('offline'); }, Response, URL });
  const fire = async (type: string) => {
    const pending: Promise<unknown>[] = [];
    for (const listener of listeners[type] ?? []) listener({ waitUntil: (work: Promise<unknown>) => pending.push(work) });
    await Promise.all(pending);
  };
  await fire('install');
  assert.deepEqual(calls, ['skipWaiting'], 'install asks to activate at once, without waiting for the tab to close');
  await fire('activate');
  assert.deepEqual(calls, ['skipWaiting', 'claim'], 'activation claims the open tab');
  assert.deepEqual([...kept], ['starting-v4'], 'old caches are removed');
});
