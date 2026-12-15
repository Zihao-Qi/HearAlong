import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contradicts } from '../src/quote-meaning.ts';
import { lostMarks, markCounts } from '../src/transcript-words.ts';
import { finalMeanings } from './fixtures/quote-meaning-final.ts';

for (const [i, c] of finalMeanings.entries()) test(`final review ${i + 1}${c.limit ? ` [limit: ${c.limit}]` : ''}: ${c.item}`, () => {
  const reason = contradicts(c.item, c.quotes);
  if (c.review) assert.match(reason ?? '', /contradicts.*quote/i, JSON.stringify(c));
  else assert.equal(reason, null, JSON.stringify(c));
});

for (const word of ['都不', '也不', '都没', '也没有', '我也没', '而不是', '暂无', '并无', '毫无', '永不', '决不',
  '找不到', '看不到', '打不开', '连不上', '来不及', '离不开', '听不清', '跑不动', '查不到', '改不了', '放不下', '等不及', '受不了', '别管']) {
  test(`Han negators are retained inside words: ${word}`, () => {
    assert.match(contradicts('The experiment can proceed.', [`${word}这个实验。`]) ?? '', /negation/);
  });
}
for (const word of ['类别', '區別', '区别', '特别', '特別', '级别', '差别', '分别', '识别', '識別', '不久', '不论', '不論', '不妨', '无缝', '无损', '无监督', '无人机', '无障碍', '非洲']) {
  test(`positive Han lexemes are kept in one comparison-only policy: ${word}`, () => {
    assert.equal(contradicts('The experiment uses the named approach.', [`这个实验采用${word}方案。`]), null);
    assert.ok(markCounts(word).negations > 0, 'memory keeps its conservative character policy');
  });
}

test('an unlisted positive word is conservative, and cannot hide a changed negative in the same language', () => {
  assert.match(contradicts('The vessel uses stainless steel.', ['这个容器使用不锈钢制造。']) ?? '', /negation/);
  assert.match(contradicts('我们可以使用不锈钢容器。', ['我们不能使用不锈钢容器。']) ?? '', /negation/);
  assert.match(contradicts('我们不能使用不锈钢容器。', ['我们可以使用不锈钢容器。']) ?? '', /negation/);
  assert.deepEqual(lostMarks('这个容器使用不锈钢制造。', '这个容器使用钢材制造。'), ['<negation>']);
});
test('once exceptions are word-bounded; only provided/providing that is conditional', () => {
  for (const suffix of ['a week', 'an hour', 'every month', 'per week', 'more', 'again', 'in a while']) {
    assert.equal(contradicts('We test the model.', [`Once ${suffix} we test the model.`]), null, suffix);
  }
  assert.match(contradicts('We test the model.', ['Once we merge the change, we test the model.']) ?? '', /condition/);
  assert.match(contradicts('We test the model.', ['We test the model, once we merge the change.']) ?? '', /condition/);
  assert.equal(contradicts('Ship the dataset.', ['Ship the dataset provided QA approves.']), null, 'bare provided is not interpreted as conditional');
  for (const marker of ['provided that', 'providing that']) assert.match(contradicts('Ship the release.', [`Ship the release ${marker} we confirm the results.`]) ?? '', /condition/);
});
test('single-language count comparison is symmetric, after quote discourse markers only', () => {
  assert.equal(contradicts('We will not ship.', ["No, we won't ship."]), null);
  assert.equal(contradicts('我们不会发布。', ['不，我们不会发布。']), null);
  assert.match(contradicts('We will not ship without testing.', ['We will ship without testing.']) ?? '', /negation/);
  assert.match(contradicts('We will ship without testing.', ['We will not ship without testing.']) ?? '', /negation/);
  assert.equal(contradicts('We will not ship without testing.', ['We will not ship.', 'We will test the model.']), null, 'multiple quotes still compare presence');
});
