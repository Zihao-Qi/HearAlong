import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanWindow, validateItems } from '../src/board.ts';
import { assignsTo, CARD_SECTION, sourcesFor, validateNotes, type NotesRecord, type Snapshot } from '../src/notes.ts';
import { lostMarks, overlap, proposalInput, sourcesFromNotes } from '../src/proposals.ts';
import { rolesFor } from '../src/speakers.ts';
import { buildPlanInput } from '../src/plans/input.ts';
import { speechLength, tokens, words } from '../src/transcript-words.ts';
import type { Segment } from '../src/store.ts';

const cases = [
  { type: 'decision', en: 'We decided to finish the experiment on Friday.', zh: '我们决定周五完成实验。', mixed: '我们决定周五完成这个 experiment。' },
  { type: 'action', en: 'Lin will send the revised budget on Friday.', zh: '小林会在周五发送修改后的预算。', mixed: 'Lin 会在周五发送修改后的 budget。', owner: 'Lin', zhOwner: '小林' },
  { type: 'question', en: 'Does the contract allow cancellation within thirty days?', zh: '合同允许我们在三十天内取消吗？', mixed: '这个 contract 允许我们在三十天内取消吗？' },
  { type: 'decision', en: 'If the error exceeds five percent, we will repeat the test.', zh: '如果错误率超过百分之五，我们就重新测试。', mixed: '如果 error rate 超过 5%，我们就重新测试。' },
  { type: 'decision', en: 'We will not release the model before Friday.', zh: '我们不会在周五之前发布模型。', mixed: '我们不会在 Friday 之前 release 这个 model。' },
  { type: 'action', en: 'Chen will compare the baseline against the new model.', zh: '小陈会比较基线和新模型。', mixed: 'Chen 会比较 baseline 和新的 model。', owner: 'Chen', zhOwner: '小陈' },
] as const;

function fixture(lines: string[]) {
  const segments = lines.map((text, i): Segment & { ref: string } => ({ id: `id${i}`, ref: `S${i + 1}`, text, originalText: text,
    meetingId: 'fixture', chunkId: 'chunk', source: 'mic', ord: i, state: 'final', timing: 'word', startMs: i * 1000, endMs: (i + 1) * 1000,
    correctionChecked: 0, revision: 1, edits: '[]' }));
  const snapshot: Snapshot = { segments, meetingId: 'fixture', title: 'Experiment', takenAt: 0, terms: [], glossaryVersion: null,
    inputHash: 'fixture', coverage: { chunks: 1, untilMs: lines.length * 1000, gaps: [], pendingChunks: 0, uncorrected: 0 } };
  return { snapshot, window: scanWindow(segments, {})! };
}
const card = { confidence: 'high', materials: false, nonProject: false };
function check(lines: string[], quote: string, cites = ['S1']) {
  const { snapshot, window } = fixture(lines);
  const item = { text: 'Experiment decision', quote, cites };
  const board = validateItems({ items: [{ ...card, ...item, type: 'decision' }] }, window);
  const { notes } = validateNotes({ decisions: [item] }, snapshot);
  return { board, notes };
}

for (const language of ['en', 'zh', 'mixed'] as const) {
  test(`${language}: six exact quotes reach Board, Notes, memory proposals and plan input`, () => {
    const lines = cases.map(c => c[language]);
    const { snapshot, window } = fixture(lines);
    const items = cases.map((c, i) => ({ ...card, type: c.type, text: lines[i], quote: lines[i], cites: [`S${i + 1}`],
      ...(c.type === 'action' ? { owner: language === 'zh' ? c.zhOwner : c.owner, ownerQuote: lines[i] } : {}) }));
    const board = validateItems({ items }, window);
    assert.deepEqual(board.dropped, []);
    assert.deepEqual(board.kept.map(c => c.occurrence.quote), lines);
    const raw: Record<string, unknown[]> = {};
    for (const item of items) (raw[CARD_SECTION[item.type]] ??= []).push(item);
    const { notes, dropped } = validateNotes(raw, snapshot);
    assert.deepEqual(notes.needsReview, []);
    assert.deepEqual(notes.actions.map(a => a.owner ?? a.ownerProposed), language === 'zh' ? ['小林', '小陈'] : ['Lin', 'Chen']);
    const record: NotesRecord = { version: 1, createdAt: 0, model: 'fixture', meetingId: snapshot.meetingId, title: snapshot.title,
      input: { inputHash: snapshot.inputHash, coverage: snapshot.coverage, glossaryVersion: null, segments: lines.length, takenAt: 0 },
      notes, dropped, sources: sourcesFor(notes, snapshot) };
    const memory = sourcesFromNotes(record), plan = buildPlanInput({ notes: record, roots: [] });
    const prompt = proposalInput([], memory);
    assert.ok('refs' in plan);
    for (const [index, item] of items.entries()) {
      const section = CARD_SECTION[item.type];
      assert.deepEqual(notes[section].find(n => n.text === item.text)?.cites, [`id${index}`]);
      assert.ok(memory.some(s => s.section === section && s.text === item.text));
      assert.ok(prompt.includes(item.text));
      assert.deepEqual(plan.refs.notes.find(n => n.section === section && n.text === item.text)?.cites, [`id${index}`]);
    }
  });

  test(`${language}: short, invented and ambiguous uncited quotes cannot support a claim`, () => {
    const line = cases[0][language], elsewhere = cases[2][language];
    for (const quote of [line.slice(0, 1), line.slice(0, 2), cases[4][language], elsewhere]) {
      const { board, notes } = check([line, elsewhere, elsewhere], quote);
      assert.equal(board.kept.length, 0, quote);
      assert.equal(notes.decisions.length, 0, quote);
      assert.equal(notes.needsReview[0].quoteIn, null);
    }
    // Notes can repair a unique bad reference, but the uncited quote never verifies on S1.
    const { board, notes } = check([line, elsewhere], elsewhere);
    assert.equal(board.kept.length, 0);
    assert.equal(notes.decisions[0].quoteCheck, 'located');
    assert.deepEqual(notes.decisions[0].quotes?.[0].cites, ['id1']);
  });

  test(`${language}: a quote cannot join two channels`, () => {
    const quote = cases[0][language], boundary = language === 'en' ? quote.indexOf(' finish') : 4;
    const { snapshot, window } = fixture([quote.slice(0, boundary), quote.slice(boundary).trim()]);
    const lines = window.lines.map(l => l.segment);
    lines[0].source = 'mic:fixture'; lines[1].source = 'tab:fixture';
    const item = { ...card, type: 'decision', text: quote, quote, cites: ['S1', 'S2'] };
    const board = validateItems({ items: [item] }, scanWindow(lines, {}, rolesFor(lines))!);
    assert.equal(board.dropped[0].reason, 'quote joins lines of different speakers');
    const { notes } = validateNotes({ decisions: [item] }, { ...snapshot, labelled: true });
    assert.equal(notes.needsReview[0].quoteIn, null);
  });
}

test('sentence punctuation does not break a Mandarin quote or change an English number', () => {
  for (const [line, quote] of [
    ['我们决定周五完成这个实验', '我们决定周五完成这个实验。'],
    ['我们比较了基线、新模型和旧版本。', '我们比较了基线，新模型和旧版本'],
    ['我们决定周五完成实验。下周一发布模型。', '我们决定周五完成实验，下周一发布模型'],
    ['We ordered 1,000 samples at 3.25 each.', 'We ordered 1,000 samples at 3.25 each'],
  ]) {
    const { board, notes } = check([line], quote);
    assert.equal(board.kept.length, 1, quote);
    assert.equal(notes.decisions.length, 1, quote);
  }
  assert.notDeepEqual(tokens('3.25 and 1,000'), tokens('3 25 and 1 000'));
});

test('full-width separators split names, terms and numbers before normalization', () => {
  for (const mark of ['，', '；', '：', '、', '。']) {
    const { board, notes } = check([`我们比较了API${mark}SQL和Redis的性能表现。`], 'SQL和Redis的性能表现。');
    assert.equal(board.kept.length, 1, mark);
    assert.equal(notes.decisions.length, 1, mark);
    assert.equal(assignsTo(`明天${mark}Lin will send the budget.`, 'Lin'), true, mark);
    assert.equal(speechLength(`API${mark}SQL`), 2, mark);
  }
  assert.deepEqual(tokens('第3，4周'), ['第', '3', '4', '周']);
  assert.deepEqual(tokens('第3,4周'), ['第', '3,4', '周']);
  assert.deepEqual(tokens("don't change 1,000.25"), ["don't", 'change', '1,000.25']);
});

test('Mandarin ellipses accept substantial pieces and cannot hide a negation', () => {
  const a = '在本周五之前我们决定', b = '发布这次改进之后的模型';
  for (const gap of ['马上', '不']) {
    const { notes } = check([a + gap + b], `${a}……${b}`);
    assert.equal(notes.decisions[0]?.quoteCheck, gap === '马上' ? 'elided' : undefined);
    assert.equal(notes.needsReview.length, gap === '马上' ? 0 : 1);
  }
});

test('elisions use weighted words for Han and mixed pieces, retaining the English fragment guard', () => {
  for (const [first, last] of [['我们决定周五完成', '下周一发布新模型'], ['周五完成', '下周一发布新模型'], ['测试API', '下周一发布新模型']]) {
    const { notes } = check([`${first}今天安排的所有实验并且${last}`], `${first}…${last}`);
    assert.equal(notes.decisions[0]?.quoteCheck, 'elided', first);
  }
  assert.equal(check(['周五做所有实验并且下周一发布新模型'], '周五做…下周一发布新模型').notes.decisions.length, 0);
  assert.equal(check(['Keep the painted lanterns on the rack'], 'Keep the painted lanterns … the rack').notes.decisions.length, 0);
});

test('joined Mandarin sentences keep closing quotes, brackets and repeated end marks', () => {
  for (const [open, close] of ['“”', '‘’', '（）', '「」', '『』', '【】']) for (const mark of ['。', '！！', '？！', '……']) {
    const first = `他说${open}我们周五完成实验${mark}${close}`, last = '下周一正式发布模型。';
    const { notes } = check([`${first}中途先整理数据。${last}`], first + last);
    assert.equal(notes.decisions[0]?.quoteCheck, 'joined', first);
    assert.equal(notes.decisions[0]?.quote, `${first} … ${last}`, first);
    assert.equal(check([`${first}我们不会发布。${last}`], first + last).notes.decisions.length, 0);
  }
  const first = '他说我们周五完成实验', last = '下周一正式发布模型。';
  assert.equal(check([`${first}马上${last}`], `${first}……${last}`).notes.decisions[0]?.quoteCheck, 'elided');
});

test('words that contain a negation character count as negations, so no clause boundary can hide one', () => {
  const first = '我们决定在这个', last = '节点发布这个改进之后的模型';
  // 非常, 特别, 未来… are positive, but with punctuation gone 测试区。别… reads as 区别 and 尚未来得及 contains 未来.
  for (const phrase of ['不', '没', '别', '未完成', '并非', '並非', '非常规', '绝非常规', '不特别', '没识别', '尚未来得及', '非常重要的', '特别重要的', '未来规划的', '这部分，别', '测试区，别', '达成共识，别', '很独特，别', '别人工']) {
    assert.equal(check([first + phrase + last], `${first}…${last}`).notes.decisions.length, 0, phrase);
    assert.equal(assignsTo(`${phrase}，Lin will send the budget.`, 'Lin'), false, phrase);
    assert.deepEqual(lostMarks(`${phrase}我们发布模型`, '我们发布模型'), ['<negation>'], phrase);
  }
  for (const gap of ['先看测试区。别急着发布。', '先达成共识。别急着发布。', '这部分尚未来得及测试。', '这绝非常规波动。']) {
    assert.equal(check([`我们决定周五完成实验。${gap}下周一正式发布模型。`], '我们决定周五完成实验。下周一正式发布模型。').notes.decisions.length, 0, gap);
  }
  // 删除非 keeps its 非 even beside a real condition.
  assert.ok(lostMarks('如果通过审核，删除非公开数据', '如果通过审核，删除公开数据').includes('<negation>'));
});

test('owner checks see English beside Han, and a Chinese sentence ends after its closing quote', () => {
  for (const line of ['Lin will not发这个预算。', 'if通过，Lin will send the budget.', 'Lin will send the budget unless延期。', 'Lin will send the budget, 他won\'t同意。']) {
    assert.equal(assignsTo(line, 'Lin'), false, line);
  }
  assert.equal(assignsTo('测试通过了。Lin will send the budget.', 'Lin'), true);
  for (const line of ['如果老板说“行！”，Lin will send the budget.', '除非客户回复“好的。”，Lin will send the budget.']) {
    const { notes } = validateNotes({ actions: [{ text: 'Send the budget', owner: 'Lin', ownerQuote: 'Lin will send the budget.', cites: ['S1'], quote: 'Lin will send the budget.' }] }, fixture([line]).snapshot);
    assert.equal(notes.actions[0]?.owner ?? null, null, line);
    assert.equal(notes.actions[0]?.ownerProposed, 'Lin', line);
  }
});

test('an elision cannot split 的话', () => {
  const line = '我们决定周五完成实验的话，下周一再正式发布改进之后的模型。';
  assert.equal(check([line], '我们决定周五完成实验的…下周一再正式发布改进之后的模型。').notes.decisions.length, 0);
  assert.equal(check([line.replace('的话', '以后')], '我们决定周五完成实验…下周一再正式发布改进之后的模型。').notes.decisions.length, 1, 'control');
});

test('joined Mandarin sentences preserve the visible gap and reject unsafe omissions', () => {
  for (const mark of ['。', '？', '！']) {
    const a = `我们决定周五完成实验${mark}`, b = '下周一正式发布模型。';
    const { notes } = check([`${a}中途先整理数据。${b}`], a + b);
    assert.equal(notes.decisions[0]?.quoteCheck, 'joined', mark);
    assert.equal(notes.decisions[0]?.quote, `${a} … ${b}`);
    assert.equal(check([`${a}我们不发布。${b}`], a + b).notes.decisions.length, 0);
    assert.equal(check([`周五做${mark}整理数据。${b}`], `周五做${mark}${b}`).notes.decisions.length, 0);
  }
});

test('mixed owners are checked against their sentence, not an unrelated previous sentence', () => {
  const quote = 'Lin will send the revised budget on Friday.';
  const owner = (prefix: string) => validateNotes({ actions: [{ text: quote, quote, owner: 'Lin', ownerQuote: quote, cites: ['S1'] }] },
    fixture([prefix + quote]).snapshot).notes.actions[0];
  for (const prefix of ['没问题。', '没问题？', '没问题！ ', '没问题；', 'No problem. ']) {
    assert.equal(owner(prefix).owner, 'Lin', prefix);
    assert.equal(owner(prefix).ownerQuote, quote);
  }
  for (const prefix of ['如果通过，', '测试通过的话，', 'If approved, ']) assert.equal(owner(prefix).owner, null, prefix);
});

test('full-width exclamation is punctuation but ASCII factorial remains mathematical evidence', () => {
  const { board, notes } = check(['太好了！我们明天就发布这个新模型。'], '太好了，我们明天就发布这个新模型');
  assert.equal(board.kept.length, 1);
  assert.equal(notes.decisions.length, 1);
  assert.deepEqual(tokens('A！B n!'), ['a', 'b', 'n', '!']);
  assert.equal(speechLength('A！B'), 2);
  assert.notDeepEqual(tokens('calculate n! for this case'), tokens('calculate n for this case'));
});

const markers = { negation: ['不', '别', '別', '没', '沒', '无', '無'],
  condition: ['如果', '要是', '只要', '万一', '萬一', '否则', '否則', '除非', '的话', '的話', '一旦', '只有', '假设', '假設', '前提'] };
test('a Mandarin condition or negation cannot be elided from a decision', () => {
  const a = '在本周五之前我们决定', b = '发布这次改进之后的模型';
  for (const gap of Object.values(markers).flat()) {
    assert.equal(check([a + gap + b], `${a}…${b}`).notes.decisions.length, 0, gap);
  }
  assert.equal(check([a + '今天' + b], `${a}…${b}`).notes.decisions.length, 1);
});

test('a mixed owner sentence cannot certify a negated or conditional assignment', () => {
  for (const gap of [...Object.values(markers).flat(), '如果下雨', '我没说']) {
    assert.equal(assignsTo(`${gap} Lin will send the budget.`, 'Lin'), false, gap);
  }
  assert.equal(assignsTo('Lin will send the budget.', 'Lin'), true);
  assert.equal(assignsTo('If approved, Lin will send the budget.', 'Lin'), false);
});

test('memory proposals flag lost Mandarin negations and conditions, including spaced Han runs', () => {
  for (const [kind, terms] of Object.entries(markers)) for (const term of terms) {
    // 除非 also counts as a negation, so 删除非… keeps its 非.
    assert.deepEqual(lostMarks(`我们${[...term].join(' ')}发布模型`, '我们发布模型'), term === '除非' ? ['<negation>', '<condition>'] : [`<${kind}>`], term);
  }
  assert.deepEqual(lostMarks('如果错误率超过5%，我们就重新测试。', '错误率超过5%，我们就重新测试。'), ['<condition>']);
  assert.deepEqual(lostMarks('Do not send it if late', 'Send it'), ['<negation>', '<condition>']);
});

test('word-level owner and memory comparisons keep Han names and phrases intact', () => {
  assert.equal(assignsTo('王小林 will review the results.', '小林'), false);
  assert.equal(overlap('周五完成实验', '周五完成实验'), 1);
});

test('script boundaries are optional spaces, not permission to match part of a Latin word or change math', () => {
  const compact = '请将baseline结果与模型A对比', spaced = '请将 baseline 结果与模型 A 对比';
  for (const [line, quote] of [[compact, spaced], [spaced, compact]]) {
    const { board, notes } = check([line], quote);
    assert.equal(board.kept.length, 1);
    assert.equal(notes.decisions[0].quoteIn, 'corrected');
  }
  const span = check(['我们决定周五', '完成实验。'], '我们决定周五完成实验。', ['S1', 'S2']);
  assert.equal(span.board.kept.length, 1);
  assert.equal(span.notes.decisions[0].quoteCheck, 'spans_lines');
  const line = '请用baseline检查n-1是否小于−7.25';
  for (const quote of [line.replace('baseline', 'base'), line.replace('−', '+'), line.replace('n-1', 'n 1'), line.replace('7.25', '725')]) {
    const { board, notes } = check([line], quote);
    assert.equal(board.kept.length, 0);
    assert.equal(notes.needsReview[0].quoteIn, null);
  }
  assert.deepEqual(tokens('值−7.25和1,000个'), ['值', '-', '7.25', '和', '1,000', '个']);
  assert.equal(words(tokens('𠀀测试I/O')), 3.5); // three Han characters count as 1.5 words
  assert.equal(speechLength('𠀀测试I/O'), 2.5); // Cadence retains the whitespace-based Latin reading.
});

test('50 Han characters (25 words) fit, 51 are over the limit; 5 are under the Board minimum; elision cannot hide a negation', () => {
  const long = '我们周五完成实验之后再检查结果'.repeat(4);
  for (const size of [50, 51]) {
    const { board, notes } = check([long], long.slice(0, size));
    assert.equal(board.kept.length, size === 50 ? 1 : 0);
    assert.equal(notes.decisions.length, size === 50 ? 1 : 0);
  }
  for (const size of [5, 6]) assert.equal(check([long], long.slice(0, size)).board.kept.length, size === 6 ? 1 : 0, 'a 3-word minimum is 6 characters'); 
  const a = '在本周五之前我们决定', b = '发布这次改进之后的模型';
  for (const gap of ['马上', '不']) {
    const { notes } = check([a + gap + b], `${a}…${b}`);
    assert.equal(notes.decisions.length, gap === '不' ? 0 : 1);
  }
});


test('memory sees a dropped negation or condition even when a word with the same character remains', () => {
  for (const [from, to] of [['除非通过审核，否则不发布模型', '除非通过审核，否则发布模型'], ['不发布语音识别模型', '发布语音识别模型'],
    ['未来两周不上线新模型', '未来两周上线新模型'], ['这个方案非常不稳定', '这个方案非常稳定'], ['两个版本没有明显区别', '两个版本有明显区别'],
    ['We will not send it, nothing is lost', 'We will send it, nothing is lost']]) {
    assert.ok(lostMarks(from, to).includes('<negation>'), from);
  }
  for (const [from, to] of [['如果通过审核，整理若干测试数据', '整理若干测试数据'], ['如果延迟下降，主要是因为缓存', '主要是因为缓存'], ['If it rains and if it is late, stop', 'If it rains, stop']]) {
    assert.ok(lostMarks(from, to).includes('<condition>'), from);
  }
  assert.deepEqual(lostMarks('不发布语音识别模型', '不发布语音识别的模型'), [], 'same counts');
});

test('a 若 on one edge cannot excuse a split condition on the other', () => {
  assert.equal(check(['我们决定周五完成实验的话，先整理若干测试数据再正式发布模型。'], '我们决定周五完成实验的…若干测试数据再正式发布模型。').notes.decisions.length, 0);
  assert.equal(check(['我们决定先联系林若，先评估一下，只要通过审核就发布改进之后的模型。'], '我们决定先联系林若…要通过审核就发布改进之后的模型。').notes.decisions.length, 0);
});

test('owner sentences keep quotes, brackets and the leading condition together', () => {
  for (const line of ['如果大家觉得“没问题！”那 Lin will send the budget.', '如果客户回复“好的。”后 Lin will send the budget.', '如果测试通过(太好了！)，Lin will send the budget.',
    '如果审稿人同意《为什么？》，Lin will send the budget.', '如果老板说“行！” ，Lin will send the budget.', '如果老板说"行！"，Lin will send the budget.']) {
    const { notes } = validateNotes({ actions: [{ text: 'Send the budget', owner: 'Lin', ownerQuote: 'Lin will send the budget.', cites: ['S1'], quote: 'Lin will send the budget.' }] }, fixture([line]).snapshot);
    assert.equal(notes.actions[0]?.owner ?? null, null, line);
  }
  for (const line of ['先看下,if通过，Lin will send the budget.', 'Lin will not,发这个预算。', '测试完.if通过，Lin will send the budget.', '他说‘if’通过，Lin will send the budget.']) {
    assert.equal(assignsTo(line, 'Lin'), false, line);
  }
  assert.equal(assignsTo('测试完了, Lin will send the budget.', 'Lin'), true, 'control');
});

test('English sentence marks and apostrophes inside Chinese quotes do not split owner sentences; a glued when/once still counts', () => {
  const owner = (line: string) => validateNotes({ actions: [{ text: 'Send the budget', owner: 'Lin', ownerQuote: 'Lin will send the budget.', cites: ['S1'], quote: 'Lin will send the budget.' }] }, fixture([line]).snapshot).notes.actions[0];
  for (const line of ['如果老板说“OK. Fine.”，Lin will send the budget.', '如果客户回复“Sure! Go ahead.”那 Lin will send the budget.',
    '如果他说“Lin’s draft is fine。”，Lin will send the budget.', '如果审稿人说‘it’s done’，Lin will send the budget.']) {
    assert.equal(owner(line)?.owner ?? null, null, line);
  }
  for (const line of ['好的,when标签到了 Lin will send the budget.', '好的,once标签到了 Lin will send the budget.', '标签到了,when ready Lin will send the budget.']) {
    assert.equal(assignsTo(line, 'Lin'), false, line);
  }
  assert.equal(owner('预算没问题。Lin will send the budget.')?.owner, 'Lin', 'control: a real sentence end before the owner');
  assert.equal(owner('OK. Lin will send the budget.')?.owner, 'Lin', 'control: an English sentence end outside quotes');
  assert.equal(owner('Lin’s draft is ready. Lin will send the budget.')?.owner, 'Lin', 'control: an apostrophe outside quotes');
});

test('owner sentences: single quotes and apostrophes are counted apart, English splits only outside Chinese quotes', () => {
  const owner = (line: string) => validateNotes({ actions: [{ text: 'Send the budget', owner: 'Lin', ownerQuote: 'Lin will send the budget.', cites: ['S1'], quote: 'Lin will send the budget.' }] }, fixture([line]).snapshot).notes.actions[0]?.owner ?? null;
  for (const line of ['如果他说‘行。好的。’，Lin will send the budget.', '如果他说“审稿人写‘行！’现在再看。算了。”，Lin will send the budget.',
    '如果审稿人说‘OK. Fine.’，Lin will send the budget.', '如果老板说“the reviewers’ draft is fine. Go ahead.”，Lin will send the budget.',
    '如果老板说“v2’s draft is fine. Go ahead.”，Lin will send the budget.']) assert.equal(owner(line), null, line);
  for (const line of ['测试完.when标签到了 Lin will send the budget.', 'OK,when ready, Lin will send the budget.']) assert.equal(assignsTo(line, 'Lin'), false, line);
  for (const line of ['他说：‘没问题’然后走了。Lin will send the budget.', '‘不要发’他说完就走了。Lin will send the budget.', 'We won\'t use the ‘90s method. Lin will send the budget.',
    'We did not order the 12" rack. Lin will send the budget.', 'We will not wait. "Lin will send the budget."'])
    assert.equal(owner(line), 'Lin', line);
  assert.equal(assignsTo('We need 1,000 lanterns. Lin will send the budget.'.split('. ')[1], 'Lin'), true);
});

test('owner sentences: quotes opened after Chinese text hold English sentence marks; English quotes and contractions do not', () => {
  const owner = (line: string) => validateNotes({ actions: [{ text: 'Send the budget', owner: 'Lin', ownerQuote: 'Lin will send the budget.', cites: ['S1'], quote: 'Lin will send the budget.' }] }, fixture([line]).snapshot).notes.actions[0]?.owner ?? null;
  for (const line of ['如果他说‘10点开会。好的。’，Lin will send the budget.', '我们不改‘10点开会。好的。’，Lin will send the budget.']) assert.equal(owner(line), null, line);
  for (const line of ['We didn\'t ship it ‘cause it failed. Lin will send the budget.', 'He said, “We will not delay. Lin will send the budget.”',
    'He said “we won\'t ship it today. Lin will send the budget.', 'We will not ship it （draft). Lin will send the budget.']) assert.equal(owner(line), 'Lin', line);
});

test('owner sentences: English marks are held only in quotes after a condition or negation; contractions never follow Chinese', () => {
  const owner = (line: string) => validateNotes({ actions: [{ text: 'Send the budget', owner: 'Lin', ownerQuote: 'Lin will send the budget.', cites: ['S1'], quote: 'Lin will send the budget.' }] }, fixture([line]).snapshot).notes.actions[0]?.owner ?? null;
  for (const line of ['如果他说‘30s超时。好的。’，Lin will send the budget.', '我们不改‘90s的方法。好的。’，Lin will send the budget.',
    'If he says “OK. Fine.” Lin will send the budget.']) assert.equal(owner(line), null, line);
  for (const line of ['没问题。“We will not delay. Lin will send the budget.”', '没问题。(We will not delay. Lin will send the budget.)',
    '他说：“We will not delay. Lin will send the budget.”', 'He said：“We will not delay. Lin will send the budget.”',
    '他说“we won\'t ship it today. Lin will send the budget.', '好的。‘Cause we didn\'t finish it. Lin will send the budget.']) assert.equal(owner(line), 'Lin', line);
});

test('owner sentences: no contractions in Chinese lines; glued English conditions are seen like glued names', () => {
  const owner = (line: string) => validateNotes({ actions: [{ text: 'Send the budget', owner: 'Lin', ownerQuote: 'Lin will send the budget.', cites: ['S1'], quote: 'Lin will send the budget.' }] }, fixture([line]).snapshot).notes.actions[0]?.owner ?? null;
  for (const line of ['如果他说 ‘30s 超时。好的。’，Lin will send the budget.', '我们不改 ‘30s。好的。’，Lin will send the budget.', '如果 timer 显示 ‘30s 超时。好的。’，Lin will send the budget.'])
    assert.equal(owner(line), null, line);
  for (const line of ['Yes,if it is ready,Lin will send the budget.', 'OK,not today,Lin will send the budget.', 'He won\'t,actually,Lin will send the budget.'])
    assert.equal(assignsTo(line, 'Lin'), false, line);
});
