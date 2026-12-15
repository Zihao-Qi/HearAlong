import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contradicts } from '../src/quote-meaning.ts';
import { lostMarks, markCounts } from '../src/transcript-words.ts';
import { reviewMeanings } from './fixtures/quote-meaning-review.ts';

for (const [i, c] of reviewMeanings.entries()) test(`review 2 case ${i + 1}${c.limit ? ` [limit: ${c.limit}]` : ''}: ${c.item}`, () => {
  const reason = contradicts(c.item, c.quotes);
  if (c.review) assert.match(reason ?? '', /contradict.*quote/i, JSON.stringify(c));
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
   
   
  ];
  for (const [item, quote] of faithful) assert.equal(contradicts(item, [quote]), null, `${item} ⇐ ${quote}`);
  // Two readings go to review: a full-width colon (time or label), an A-not-A inside a statement or after a
  // possible noun split, "No." before a digit, a Han range whose unit does not repeat.
  const twoReadings: [string, string][] = [
    ['The meeting starts at 9:30.', '会议在9：30开始。'], ['Option 1 uses 20 samples.', '方案1：20个样本。'],
    ['We cannot release this model on Friday.', '我们需要确认周五能不能发布这个模型。'], ['The board will approve this proposal.', '董事会不会批准这个方案'],
    ['Do not use option 2 for the test.', 'Use option No. 2 for the test.'], ['The temperature is -10 degrees.', '温度在5度-10左右。'],
  ];
  for (const [item, quote] of twoReadings) assert.match(contradicts(item, [quote]) ?? '', /reads two ways/, `${item} ⇐ ${quote}`);
  assert.match(contradicts('Can we release v2.0 on Friday?', ['周五能不能发布v2.0版本？']) ?? '', /reads two ways/);
  assert.match(contradicts('We will release this model.', ['只有測試通過才會發布這個模型。']) ?? '', /condition/);
  assert.equal(contradicts('The budget is 1,000 to 2,000 yuan.', ['预算1,000元-2,000元。']), null);
});

test('review 7: noun splits before a question mark, mixed ranges, full-width forms, verbs before a minus', () => {
  const twoReadings: [string, string][] = [
    ['The review committee will approve this proposal.', '为什么评审委员会不会批准这个方案？'], ['The board will approve this proposal.', '为什么董事会不会批准这个方案？'],
    ['Capacity can keep up.', '为什么产能不能跟上？'], ['This command line works.', '为什么这个命令行不行？'],
    ['The temperature is -10 degrees.', '会议3点-4点，温度在5度-10左右。'], ['The meeting starts at 1:20.', '方案１：２０个样本。'],
    ['The temperature is -10 degrees.', '温度在5度－10左右。'], ['The offset is -2 minutes.', '响应时间30秒−2分钟。'],
  ];
  for (const [item, quote] of twoReadings) assert.ok(contradicts(item, [quote]), `${item} ⇐ ${quote}`);
  const faithful: [string, string][] = [
    ['Channel 1 is -6 dB.', '通道1为-6dB。'], ['Q1 is -5%.', 'Q1是-5%。'],
  ];
  for (const [item, quote] of faithful) assert.equal(contradicts(item, [quote]), null, `${item} ⇐ ${quote}`);
});

test('every A-not-A question goes to review: faithful paraphrases of questions', () => {
  const questions = [
    ['Can we release on Friday?', '我们能不能在周五发布这个实验模型？'],
    ['Are there labelled samples?', '这里有没有已经标注好的实验样本？'],
    ['Is this the latest model?', '这个是不是我们最新的实验模型？'],
    ['Do we need to retrain?', '我们要不要重新训练这个实验模型？'],
    ['Will we release on Friday?', '我们会不会在周五发布这个实验模型？'],
    ['Can we publish this model?', '我们可不可以发布这个新的实验模型？'],
    ['Have you tested this dataset?', '你测没测过这个实验的数据集？'],
    ['Is Friday convenient for a meeting?', '周五方便不方便一起开会讨论？'],
  ];
  for (const q of questions) assert.match(contradicts(q[0], q.slice(1)) ?? '', /reads two ways/, q.join(' ⇐ '));
  assert.match(contradicts('Are you sure?', ['你是不是确定了？']) ?? '', /reads two ways/);
  assert.match(contradicts('This license can be used commercially.', ['为什么这个许可不可以商用？']) ?? '', /reads two ways/);
  assert.match(contradicts('This line works.', ['为什么这行不行？']) ?? '', /reads two ways/);
});

test('review 9: currency in Han ranges, classifier units, symbol units, 的話, dotted dates', () => {
  const caught: [string, string][] = [
    ['The budget is -10 yuan.', '预算5元-¥10元。'], ['The cost is -10 yuan.', '费用5元-￥10左右。'],
    ['Delivery takes -5 workdays.', '交付需要3个工作日-5个工作日。'], ['The temperature is -10°C.', 'The temperature is 5°C-10°C.'],
    ['The temperature is -10 degrees.', '温度在5℃-10℃之间。'], ['Throughput is -20 MB/s.', 'Throughput is 10MB/s-20MB/s.'],
    ['We will release this model.', '測試通過的話我們就發布這個模型。'], ['The deadline is 2026.04.20.', 'The deadline is 2026.04.15.'],
  ];
  for (const [item, quote] of caught) assert.ok(contradicts(item, [quote]), `${item} ⇐ ${quote}`);
  const faithful: [string, string][] = [
    ['The temperature is 5°C to 10°C.', 'The temperature is 5°C-10°C.'], ['Delivery takes 3 to 5 workdays.', '交付需要3个工作日-5个工作日。'],
    ['The deadline is 2026.04.15.', '截止日期是2026.04.15。'], ['The budget is 5 to 10 yuan.', '预算5元-¥10元。'],
  ];
  for (const [item, quote] of faithful) assert.equal(contradicts(item, [quote]), null, `${item} ⇐ ${quote}`);
});

test('review 10: glued conditions, spaced and symbol ranges, scientific notation, versions, tolerances, questions', () => {
  const caught: [string, string][] = [
    ['We will release this model.', '做的話我們就發布這個模型。'], ['We will delay the launch.', '如果有问题就延期发布。'],
    ['We will release this model.', '只要能按时完成就发布这个模型。'], ['We will release on Friday.', '若是测试通过就周五发布。'],
    ['We will retry the job.', '万一是网络问题就重试。'], ['The budget is -$20 million.', 'The budget is $10 million-$20 million.'],
    ['The temperature is -10 °C.', 'The temperature is 5 °C-10 °C.'], ['The temperature is -10 degrees.', '温度在 5 度-10 度之间。'],
    ['The price is -100€.', 'The price is 50€-100€.'], ['Set the learning rate to 1e+5.', 'Set the learning rate to 1e-5.'],
    ['Set the learning rate to 1e5.', 'Set the learning rate to 1e-5.'], ['Upgrade to v2.1.4.', 'Upgrade to v2.1.3.'],
    ['We will release v3.0 on Friday.', 'We will release v2.0 on Friday.'], ['The error is -5%.', 'The tolerance is plus or minus five percent.'],
    ['The error is -5%.', 'The tolerance is +/-5%.'], ['The error is -5%.', '误差是正/负5%。'],
    ['The tests did not pass.', '测试通过了没有啊？'], ['We will not release on Friday.', '我们周五发还是不发？'],
    ['The budget is not enough.', '預算夠不夠？'],
  ];
  for (const [item, quote] of caught) assert.ok(contradicts(item, [quote]), `${item} ⇐ ${quote}`);
  const faithful: [string, string][] = [
    ['The budget is $10 million to $20 million.', 'The budget is $10 million-$20 million.'], ['Set the learning rate to 1e-5.', 'Set the learning rate to 1e-5.'],
    ['Upgrade to v2.1.3.', 'Upgrade to v2.1.3.'], ['The tolerance is ±5%.', 'The tolerance is +/-5%.'],
    ['The temperature is 5 to 10 degrees.', '温度在 5 度-10 度之间。'], ['Keep the temperature at -5 degrees.', '将实验室温度保持在零下 5 度。'],
  ];
  for (const [item, quote] of faithful) assert.equal(contradicts(item, [quote]), null, `${item} ⇐ ${quote}`);
});

test('review 11: signed notation, versions, glued conditions, tolerances, question forms, slash units', () => {
  const caught: [string, string][] = [
    ['The loss delta is 1e-4.', 'The loss delta is -1e-4.'], ['Set the learning rate to -1e-5.', 'Set the learning rate to 1e-5.'],
    ['We will release v0.1 on Friday.', 'We will release v0.10 on Friday.'], ['Deploy model_v2.1.4.', 'Deploy model_v2.1.3.'],
    ['Upgrade to v2.1.3-rc2.', 'Upgrade to v2.1.3-rc1.'],
    ['We will release on Friday.', '我们周五发布模型，前提是有足够预算。'], ['We will not release on Friday.', '除非是测试失败，我们周五发布模型。'],
    ['The error is -5%.', 'The tolerance is plus-or-minus 5%.'], ['The error is -5%.', '误差在正、负5%以内。'],
    ['The error is +5%.', 'The tolerance is plus or minus five percent.'], ['The error is +5%.', 'The tolerance is 100±5%.'],
    ['This plan is not feasible.', '这个方案可行不可行？'], ['We will not roll back.', '我们回滚不回滚？'],
    ['We will not release on Friday.', '我们周五不发还是发？'], ['The tests did not pass.', '确认一下测试通过了没有。'],
    ['The price is -100 yuan/month.', '价格是50元/月-100元/月。'], ['The budget is -$20.', 'Pricing is $10 per seat/month-$20 per seat/month.'],
    ['We will not release on Friday.', 'Are we releasing on Friday or not?'],
  ];
  for (const [item, quote] of caught) assert.ok(contradicts(item, [quote]), `${item} ⇐ ${quote}`);
  const faithful: [string, string][] = [
    ['We will release v0.10 on Friday.', 'We will release v0.10 on Friday.'], ['The loss delta is -1e-4.', 'The loss delta is -1e-4.'],
    ['The tolerance is ±5%.', 'The tolerance is plus or minus five percent.'], ['The price is 50 to 100 yuan per month.', '价格是50元/月-100元/月。'],
  ];
  for (const [item, quote] of faithful) assert.equal(contradicts(item, [quote]), null, `${item} ⇐ ${quote}`);
});

test('review 12: one-character A不A, tag questions, version tags, mixed slash units, 不然就, 前提条件, once, labels, 不过。', () => {
  const caught: [string, string][] = [
    ['This plan is not reliable.', '这个方案可不可靠？'], ['The tests did not pass.', '确认一下测试通过没有。'],
    ['We will not release on Friday.', '我们周五不发，还是发？'], ['We are not releasing on Friday.', 'We are releasing on Friday, aren\'t we?'],
    ['We are not releasing on Friday.', 'Are we releasing on Friday or aren\'t we?'], ['We will not release on Friday.', '我们周五发布，不是吗？'],
    ['Deploy v2.1.3 on Friday.', 'Deploy v2.1.3-beta on Friday.'], ['Deploy 2.1.3-rc2.', 'Deploy 2.1.3-rc1.'],
    ['The price is -$20/month.', '价格是$10/月-$20/月。'], ['The price is -100 yuan.', '价格是50元/人/月-100元/人/月。'],
    ['The offset is -10.', 'The meeting is 9 a.m.-10 a.m.'], ['Do not fix this bug today.', '今天必须修好，不然就延期。'],
    ['We will release on Friday.', '我们周五发布模型，前提条件是测试通过。'], ['We will release on Friday.', '在预算批准的前提下，我们周五发布模型。'],
    ['We will release on Friday.', 'We will release on Friday once QA signs off.'], ['We will launch in Q3.', 'We will launch in Q2.'],
    ['This is a P2 bug.', 'This is a P0 bug.'], ['Use TLS1.2.', 'Use TLS1.3.'], ['The tests passed.', '测试不过。'],
  ];
  for (const [item, quote] of caught) assert.ok(contradicts(item, [quote]), `${item} ⇐ ${quote}`);
  const faithful: [string, string][] = [
    ['This is a P0 bug.', 'This is a P0 bug.'], ['我们在Q2发布。', 'We will launch in Q2.'],
    ['The benchmark was run on the forest dataset.', 'We ran the benchmark once on the forest dataset.'],
    ['We should repeat the experiment.', '不过，我们应该重新做一次完整的实验。'], ['This feature cannot launch on Friday.', '这个功能不能在周五上线。'],
  ];
  for (const [item, quote] of faithful) assert.equal(contradicts(item, [quote]), null, `${item} ⇐ ${quote}`);
});

test('review 13: labels after Han, un- negators, 要不 suggestions, 個別, Traditional and 了-final 不過', () => {
  const caught: [string, string][] = [
    ['我们在Q3发布。', '我们在Q2发布。'], ['这是一个P2的bug。', '这是一个P0的bug。'], ['升级到TLS1.2。', '升级到TLS1.3。'],
    ['We will launch in Q3.', 'We need 3 engineers to launch in Q2.'], ['We can release on Friday.', 'We are unable to release on Friday.'],
    ['The tests passed.', '測試不過。'],
  ];
  for (const [item, quote] of caught) assert.ok(contradicts(item, [quote]), `${item} ⇐ ${quote}`);
  const faithful: [string, string][] = [ ['We cannot release on Friday.', 'We are unable to release on Friday.'],
  ];
  for (const [item, quote] of faithful) assert.equal(contradicts(item, [quote]), null, `${item} ⇐ ${quote}`);
});

test('review 14: regressions of the previous commit stay fixed', () => {
  for (const [item, quote] of [['Ship v2.', 'Ship V2-rc1.'], ['This is a p2 bug.', 'This is a p0 bug.'], ['Upgrade to iOS18.', 'Upgrade to iOS17.'],
    ['第二组上线。', '第二组别上线。'], ['通过就延期。', '要不通过就延期。'], ['Do not fix the build.', 'Fix the unstable build.']])
    assert.ok(contradicts(item, [quote]), `${item} ⇐ ${quote}`);
  for (const [item, quote] of [['Upgrade to V2.1.3.', 'Upgrade to v2.1.3.'], ['This is a P0 bug.', 'this is a p0 bug.'], ['这个方案非常合适。', '这个方案再合适不过了。']])
    assert.equal(contradicts(item, [quote]), null, `${item} ⇐ ${quote}`);
});
