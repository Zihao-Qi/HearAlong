import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { settleAll } from '../src/settle.ts';

test('settleAll waits for the slow ones after a failure, then throws the first in order', async () => {
  let finished = false;
  const slow = sleep(50).then(() => { finished = true; });
  await assert.rejects(settleAll([slow, Promise.reject(new Error('first')), Promise.reject(new Error('second'))]), /first/);
  assert.equal(finished, true);
  await settleAll([]); await settleAll([Promise.resolve(1), undefined]);
});
