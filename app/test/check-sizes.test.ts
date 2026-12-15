import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSizes } from '../scripts/check-sizes.ts';

test('browser size selection preserves the full default matrix and picks only an existing size', () => {
  const sizes = [{ name: '1280-board400', width: 1280 }, { name: '390', width: 390 }];
  assert.equal(checkSizes(sizes, size => size.name, undefined), sizes);
  assert.deepEqual(checkSizes(sizes, size => size.name, '1280-board400'), [sizes[0]]);
  assert.deepEqual(checkSizes([1280, 390], String, '390'), [390]);
});
test('a misspelled or empty browser size fails instead of silently checking nothing', () => {
  for (const name of ['bogus', '']) assert.throws(() => checkSizes([1280, 390], String, name), /unknown size/);
});
