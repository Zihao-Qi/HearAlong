import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contradicts } from '../src/quote-meaning.ts';
import { lostMarks, markCounts } from '../src/transcript-words.ts';
import { reviewMeanings } from './fixtures/quote-meaning-review.ts';

for (const [i, c] of reviewMeanings.entries()) test(`review 2 case ${i + 1}${c.limit ? ` [limit: ${c.limit}]` : ''}: ${c.item}`, () => {
  const reason = contradicts(c.item, c.quotes);
  if (c.review) assert.match(reason ?? '', /contradicts.*quote/i, JSON.stringify(c));
  else assert.equal(reason, null, JSON.stringify(c));
});

test('comparison tokenization does not change the conservative memory policy', () => {
  for (const text of ['功能不能', '性能不能', '尚未来得及', '不同', '能不能', '非常', '无线', '除非']) {
    assert.ok(markCounts(text).negations > 0, text);
    assert.ok(lostMarks(text, '发布').includes('<negation>'), text);
  }
  assert.ok(markCounts('主要是').conditions > 0);
  assert.ok(markCounts('provided').conditions > 0);
});
