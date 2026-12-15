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

test('review 4: signs, 只有…才X, capital No., colons, ratios and questions', () => {
  const caught: [string, string][] = [
    ['Set group 1 temperature to +5 degrees.', '第1组温度设为-5度。'], ['The 2026 growth rate is +3%.', '2026年增长率为-3%。'],
    ['We will release this model.', '只有测试通过才可以发布。'], ['We will finish this.', '只有拿到批准才行。'],
    ['They voted yes. 3 members abstained.', 'They voted no. 3 members abstained.'], ['Use option NO.5 for the test.', 'Use option NO.2 for the test.'],
    ['They approved the plan. 2 people objected.', 'Did they approve? No. 2 people objected.'], ['The board will approve this proposal.', '董事会不会批准这个方案。'],
    ['Channel 1 is +6 dB.', '通道1为-6dB。'], ['The meeting starts at 9:00.', '会议在9：30开始。'],
    ['Aspect ratio is 1:1.9.', 'Aspect ratio is 1:1.5.'],
  ];
  for (const [item, quote] of caught) assert.ok(contradicts(item, [quote]), `${item} ⇐ ${quote}`);
  const faithful: [string, string][] = [
    ['Set group 1 temperature to -5 degrees.', '第1组温度设为-5度。'], ['The error rate is 5% to 10%.', 'The error rate is 5%-10% during this experiment.'],
    ['会议在9：30开始。', 'The meeting starts at 9:30.'],
    ['Does this API work?', '这个接口行不行？'], ['Only admins have permission to edit this.', '只有管理员才有权限修改这个配置。'],
    ['Is this number right?', '这个数字对不对？'], ['Did the tests pass?', '测试通过没？'],
    ['The review committee will not approve this proposal.', '評審委員會不會批准這個方案。'],
  ];
  for (const [item, quote] of faithful) assert.equal(contradicts(item, [quote]), null, `${item} ⇐ ${quote}`);
});
