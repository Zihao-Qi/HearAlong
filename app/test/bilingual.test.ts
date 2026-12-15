import test from 'node:test';
import assert from 'node:assert/strict';
import { bilingualTokens, type SpeechToken } from '../src/bilingual.ts';
import { composePreview, miniPreviewWords, timedWords, wordText } from '../public/preview-composition.js';
import { active, pending, source } from './fixtures/m9a-handoff.ts';
import { buildSegments } from '../src/segments.ts';

const t = (text: string, t0Ms: number, t1Ms: number, confidence = 0.95): SpeechToken => ({ text, t0Ms, t1Ms, confidence });
const text = (tokens: SpeechToken[]) => tokens.map(token => token.text).join('').trim();

test('mixed windows preserve Latin/number runs exactly like English windows, including replay', () => {
  const cases = [['GPT', '-', '4'], ['GPT', '-4'], ['one', '-', 'way'], ['foo', '(', 'x', ')'], ['2026', '-', '12', '-', '14'], ['A', '(', 'x', ')', '-', '5']];
  for (const parts of cases) {
    const stream = parts.map((p, i) => t(p, i * 100, i * 100 + 100));
    const mixed = timedWords([t('模型', 0, 100), ...stream.map(s => t(s.text, s.t0Ms + 100, s.t1Ms + 100))]);
    assert.deepEqual(mixed.slice(1), timedWords(stream, 100), parts.join(''));
    assert.equal(wordText(mixed), `模型 ${parts.join('')}`);
    const words = mixed.map(w => ({ text: w.text, t0Ms: w.startMs, t1Ms: w.endMs }));
    assert.equal(buildSegments(2000, { text: wordText(mixed), words })[0].text, `模型 ${parts.join('')}`);
  }
  const words = timedWords([t('我们', 17000, 17500), t('用', 17500, 17750), t(' GPT', 17750, 18050), t('-4', 18050, 18300)]);
  const old = pending('c', 0, 18, words), next = { ...active(18, 19), words: timedWords([t('GPT', 0, 50), t('-4', 50, 300)], 18000) };
  assert.deepEqual(composePreview([next], [old]).map(r => r.text), ['我们用', 'GPT-4']);
});

test('bilingual: restore non-article left-edge filtering and conservative agreed loanwords', () => {
  const pair = [t('请看', 0, 500), t(' user', 500, 800), t(' interface', 800, 1200)];
  assert.equal(text(bilingualTokens(pair, [t('can', 350, 660, 0.55), t('user', 660, 800), t('interface', 800, 1200)])), '请看 user interface');
  const zh = [t('这个', 0, 500), t(' project', 500, 1200), t('吧', 1200, 1500)];
  assert.equal(text(bilingualTokens(zh, [t('the', 400, 620, 0.85), t('project', 620, 1020), t('the', 1020, 1360, 0.85)])), '这个 project 吧');
  assert.equal(text(bilingualTokens(zh, [t('project', 500, 1000), t('bar', 1000, 1380, 0.85)])), '这个 project 吧');
  assert.equal(text(bilingualTokens(zh, [t('project', 500, 1000), t('not', 1000, 1380, 0.85)])), '这个 project not 吧');
  const no = [t('请说', 0, 500), t(' no', 500, 1200), t('吧', 1200, 1500)];
  assert.equal(text(bilingualTokens(no, [t('no', 500, 900), t('worries', 900, 1200)])), '请说 no 吧');
  assert.equal(text(bilingualTokens(no, [t('worries', 500, 1200)])), '请说 no 吧');
});

test('CJK ellipsis, dash and name separator keep their own preview ownership', () => {
  for (const mark of ['……', '——', '·']) for (const pieces of [[mark], [...mark]]) {
    const suffix = [...pieces.map((p, i) => t(p, i * 100 / pieces.length, (i + 1) * 100 / pieces.length)), t('发布', 100, 600)];
    const words = timedWords([t('我们', 17500, 18000), ...suffix.map(s => t(s.text, s.t0Ms + 18000, s.t1Ms + 18000))]);
    assert.equal(wordText(words), `我们${mark}发布`);
    assert.deepEqual(words[0], { text: '我们', startMs: 17500, endMs: 18000 });
    const next = { ...active(18, 19), words: timedWords(suffix, 18000) };
    assert.deepEqual(composePreview([next], [pending('c', 0, 18, words)]).map(r => r.text), ['我们', `${mark}发布`]);
    const finals = buildSegments(2000, { text: `我们${mark}发布`, words: timedWords([t('我们', 0, 500), t(mark, 500, 600), t('发布', 600, 1000)]).map(w => ({ text: w.text, t0Ms: w.startMs, t1Ms: w.endMs })) });
    assert.equal(finals[0].text, `我们${mark}发布`);
  }
  const english = timedWords([t('Wait', 0, 300), t('……', 300, 400), t(' here', 400, 800)]);
  assert.equal(wordText(english), 'Wait…… here');
});

test('preview and saved sentences keep CJK punctuation tight without changing English spacing', () => {
  for (const [parts, expected] of [
    [['明天', '，', 'API', '上线'], '明天，API 上线'], [['模型', 'A', '、', 'B', '对比'], '模型 A、B 对比'],
    [['样本', '：', '40', '个'], '样本：40 个'], [['他说', '“', '可以', '”', '吧'], '他说“可以”吧'],
    [['看', '《', '论文', '》', '说'], '看《论文》说'], [['看', '「', '模型', '」', '（', '新版', '）'], '看「模型」（新版）'],
    [['温度', '-5', '度'], '温度 -5 度'], [['请读', ' She', ' said', ' “yes”', ' today.'], '请读 She said “yes” today.'],
    [['She', ' said', ' “yes”', ' today.'], 'She said “yes” today.'], [['Compare', ' x', '-', 'y', ' now.'], 'Compare x-y now.'],
  ] as const) {
    const timed = timedWords(parts.map((p, i) => t(p, i * 100, i * 100 + 100)));
    assert.equal(wordText(timed), expected);
    const words = timed.map(w => ({ text: w.text, t0Ms: w.startMs, t1Ms: w.endMs }));
    assert.equal(buildSegments(2000, { text: expected, words })[0].text, expected);
  }
});

test('a replay starting on an opening mark or signed number neither repeats the mark nor hides the prior word', () => {
  for (const [before, after] of [['大约', ['（测试）']], ['讨论', ['“', '实验', '”']], ['温度', ['-5', '度']], ['结果', ['−', '12']]] as const) {
    const suffix = after.map((p, i) => t(p, i * 600, i * 600 + 600));
    const words = timedWords([t(before, 17500, 18000), ...suffix.map(s => t(s.text, s.t0Ms + 18000, s.t1Ms + 18000))]);
    const old = pending('c', 0, 18, words), next = { ...active(18, 20), words: timedWords(suffix, 18000) };
    assert.deepEqual(composePreview([next], [old]).map(r => r.text), [before, wordText(next.words)], before);
    assert.deepEqual(words[0], { text: before, startMs: 17500, endMs: 18000 });
    assert.equal(next.words.map(w => w.text).join(''), after.join(''));
  }
});

test('mixed preview cuts preserve Latin and numeric labels before CJK marks', () => {
  for (const label of ['A', '12']) for (const after of [['（测试）'], ['（', '测试', '）'], ['【', '公告', '】']]) {
    const suffix = after.length === 1 ? [t(after[0], 0, 600)] : [t(after[0], 0, 100), t(after[1], 100, 500), t(after[2], 500, 600)];
    const words = timedWords([t('模型', 17000, 17500), t(label, 17500, 18000), ...suffix.map(s => t(s.text, s.t0Ms + 18000, s.t1Ms + 18000))]);
    const old = pending('c', 0, 18, words), next = { ...active(18, 19), words: timedWords(suffix, 18000) };
    assert.deepEqual(composePreview([next], [old]).map(r => r.text), [`模型 ${label}`, after.join('')]);
    assert.deepEqual(words[1], { text: label, startMs: 17500, endMs: 18000 });
  }
});

test('Han quotes and brackets stay tight and start at their own time, unlike English subwords', () => {
  const timed = (parts: string[]) => timedWords(parts.map((p, i) => t(p, i * 100, i * 100 + 100)));
  for (const [open, close] of ['‘’', '『』', '【】', '()']) {
    const words = timed(['今天', '看', open, '公告', close, '吧']);
    assert.equal(wordText(words), `今天看${open}公告${close}吧`);
    assert.deepEqual(words[1], { text: '看', startMs: 100, endMs: 200 });
  }
  assert.equal(wordText(timed(['Check', ' (', 'x', ')', ' and', ' ‘yes’', ' at', ' -5'])), 'Check (x) and ‘yes’ at -5');
  assert.deepEqual(timed(['A', '(', 'x', ')', '-', '5']), [{ text: 'A(x)-5', startMs: 0, endMs: 600 }]);
});

test('bilingual: modest right-edge drift does not truncate an English phrase', () => {
  const single = [t('请看', 0, 400), t(' useranterface', 400, 1500), t('然后更新', 1500, 2500)];
  const pair = [t('请看', 0, 500), t(' user', 500, 800), t(' interfaze', 800, 1200), t('的', 1200, 1500)];
  for (const score of [0.45, 0.55, 0.59]) {
    const merged = bilingualTokens(single, [t('user', 450, 700), t('interface,', 700, 1570, score)]);
    assert.equal(text(merged), '请看 user interface 然后更新');
    assert.equal(merged[2].t1Ms, 1500);
    assert.equal(text(bilingualTokens(pair, [t('user', 500, 800), t('interface', 800, 1230, score)])), '请看 user interface 的');
  }
});

test('bilingual: keep the agreed loanword when either pass adds an article', () => {
  const zh = [t('请看', 0, 500), t(' project', 500, 1200), t('的', 1200, 1500)];
  for (const article of ['the', 'a', 'an']) {
    assert.equal(text(bilingualTokens(zh, [t('project', 500, 1000), t(article, 1000, 1380, 0.85)])), '请看 project 的');
    assert.equal(text(bilingualTokens(zh, [t(article, 450, 700, 0.85), t('project', 700, 1200)])), '请看 project 的');
    assert.equal(text(bilingualTokens(zh, [t(article, 500, 700, 0.85), t('project', 700, 1200)])), '请看 project 的');
  }
});

test('bilingual: an agreed loanword never absorbs neighboring words, but added negation is kept', () => {
  const zh = [t('请看', 0, 500), t(' project', 500, 1200), t('的', 1200, 1500)];
  const merge = (tail: SpeechToken) => text(bilingualTokens(zh, [t('project', 500, 1000), tail]));
  assert.equal(merge(t('the', 1000, 1380, 0.55)), '请看 project 的');
  assert.equal(merge(t('plan', 1000, 1200, 0.55)), '请看 project 的');
  assert.equal(merge(t('not', 1000, 1380, 0.55)), '请看 project not 的');
});

test('bilingual: a stray leading article is not kept before an agreed negation', () => {
  const zh = [t('请说', 0, 500), t(' no', 500, 1200), t('吧', 1200, 1500)];
  const en = [t('the', 450, 650), t('no', 650, 1200)];
  assert.equal(text(bilingualTokens(zh, en)), '请说 no 吧');
  assert.deepEqual(bilingualTokens([], en), en);
});

test('bilingual: replace the English phrase, not Mandarin on either side', () => {
  const zh = [t('请看', 0, 400), t(' useranterface', 400, 1500), t('然后更新', 1500, 2500), t(' documentation', 2500, 3300), t(' 。', 3300, 3400)];
  const en = [t('Ching', 0, 430, 0.1), t(' user', 450, 700), t(' interface,', 700, 1570), t(' then', 1570, 2300), t(' documentation.', 2450, 3400)];
  const tokens = bilingualTokens(zh, en);
  assert.equal(text(tokens), '请看 user interface 然后更新 documentation。');
  const words = timedWords(tokens).map(w => ({ text: w.text, t0Ms: w.startMs, t1Ms: w.endMs }));
  assert.equal(words[2].t1Ms, 1500);
  const rows = buildSegments(3400, { words, text: text(tokens) });
  assert.equal(rows.map(s => s.text).join(' '), text(tokens));
  assert.ok(rows.every(s => s.timing === 'word'));
});

test('bilingual: conservative single-word agreement wins, otherwise recover the aligned English phrase', () => {
  for (const [anchor, phrase] of [['user', 'user interface'], ['interface', 'user interface'], ['a', 'a new API design']]) {
    const en = phrase.split(' ').map((word, i) => t(` ${word}`, 500 + 300 * i, 800 + 300 * i));
    const end = en.at(-1)!.t1Ms;
    const zh = [t('请看', 0, 500), t(` ${anchor}`, 500, end), t('然后更新', end, end + 500)];
    assert.equal(text(bilingualTokens(zh, en)), `请看 ${anchor} 然后更新`);
    zh[1].text = ' misheard';
    assert.equal(text(bilingualTokens(zh, en)), `请看 ${phrase} 然后更新`);
  }
});

for (const mixed of [false, true]) test(`${mixed ? 'mixed' : 'Mandarin'}: replay replaces only the tail of an unspaced window`, () => {
  // 24 s of speech (midpoint before the cut) or just the last 11 s (midpoint after it).
  const start = mixed ? 13 : 0;
  const parts = mixed ? [' API', ...'新结果，明天再次讨论'] : [...'今天我们讨论实验结果，明天再次仔细核对这些新数据'];
  const zh = parts.map((part, i) => t(part, (start + i) * 1000, (start + i + 1) * 1000));
  const tokens = mixed ? bilingualTokens(zh, [zh[0]]) : zh;
  const words = timedWords(tokens);
  const old = { ...pending('c', 0, 18, words), text: text(tokens), coveredUntilMs: 24_000 };
  for (const through of [18, 20, 24]) {
    const replay = tokens.filter(token => token.t0Ms >= 18_000 && token.t0Ms < through * 1000)
      .map(token => t(token.text, token.t0Ms - 18_000, token.t1Ms - 18_000));
    const next = { ...active(18, through), words: timedWords(replay, 18_000), text: text(replay) };
    const rows = composePreview([next], [old]);
    assert.deepEqual(rows.map(r => r.text), [text(tokens.slice(0, 18 - start)), text(tokens.slice(18 - start))]);
    assert.deepEqual(rows.flatMap(r => r.words), words);
    assert.equal(miniPreviewWords(source, [], [next], [old], 30), text(tokens));
  }
  assert.equal(words.length, parts.length - 1, 'comma stays with the preceding character');
  assert.equal(words.at(-1)!.endMs, 24_000);
});

test('Mandarin finals split on timed Chinese sentence marks without adding spaces between characters', () => {
  const tokens = ['今', '天', '开', '会', '。', '准备好了吗？', '好', '！', '开始'].map((part, i) => t(part, i * 200, i * 200 + 200));
  const words = timedWords(tokens).map(w => ({ text: w.text, t0Ms: w.startMs, t1Ms: w.endMs }));
  const rows = buildSegments(1800, { words, text: text(tokens) });
  assert.deepEqual(rows.map(r => [r.startMs, r.endMs, r.text]), [
    [0, 1000, '今天开会。'], [1000, 1200, '准备好了吗？'], [1200, 1600, '好！'], [1600, 1800, '开始'],
  ]);
});

test('bilingual: a word spanning a silent interval is placed once and clipped to the right run', () => {
  const zh = [t('review', 0, 600), t('项目计划', 600, 2100), t(' befor', 2100, 2800), t(' the', 2800, 3000), t(' meeting', 3000, 3600)];
  const en = [t('review', 0, 600), t(' before', 600, 2740), t(' the', 2740, 2900), t(' meeting.', 2900, 3540)];
  const tokens = bilingualTokens(zh, en);
  assert.equal(text(tokens), 'review 项目计划 before the meeting.');
  assert.equal(tokens[2].t0Ms, 2100);
});

test('bilingual: avoid replacing numbers, dropping negations or expanding an agreed loanword', () => {
  const start = t('请检查', 0, 500);
  const merge = (zh: SpeechToken[], en: SpeechToken[]) => text(bilingualTokens([start, ...zh], en));
  assert.equal(merge([t('version 12', 500, 1500)], [t('version 2', 500, 1500)]), '请检查 version 12');
  assert.equal(merge([t('not', 500, 700), t(' ready', 700, 1500)], [t('ready', 500, 1500)]), '请检查 not ready');
  assert.equal(merge([t('project', 500, 1500)], [t('the', 450, 660), t(' project', 660, 1500)]), '请检查 project');
  assert.equal(merge([t('budget', 500, 1500)], [t('pie', 500, 1400, 0.25)]), '请检查 budget');
  assert.equal(merge([t('version', 500, 1500)], [t('version', 500, 1000), t(' 2', 1000, 1500)]), '请检查 version');
  assert.equal(merge([t('ready', 500, 1500)], [t('not', 500, 900), t(' ready', 900, 1500)]), '请检查 not ready');
});

test('bilingual: recover a confident English turn omitted by Mandarin, without echoing covered words', () => {
  const zh = [t('好的', 0, 500)];
  const en = [t('How', 0, 440), t(' do', 590, 700), t(' not', 700, 900), t(' release.', 900, 1600)];
  assert.equal(text(bilingualTokens(zh, en)), '好的 do not release.');
  assert.equal(text(bilingualTokens(zh, en.map(w => ({ ...w, confidence: 0.25 })))), '好的');
});

test('bilingual: keep clear Mandarin, prefer the English reading of English, tolerate silence', () => {
  const en = [t('We', 0, 400), t(' agree.', 400, 1000)];
  assert.equal(text(bilingualTokens([t('我们同意', 0, 1000)], en)), '我们同意');
  assert.equal(text(bilingualTokens([t('为', 0, 250, 0.2), t(' agree', 250, 1000)], en)), 'We agree.');
  assert.deepEqual(bilingualTokens([], en), en);
  assert.deepEqual(bilingualTokens(en, []), en);
  assert.deepEqual(bilingualTokens([], []), []);
});
