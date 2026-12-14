import test from 'node:test';
import assert from 'node:assert/strict';
import { bilingualTokens, type SpeechToken } from '../src/bilingual.ts';
import { composePreview, miniPreviewWords, timedWords } from '../public/preview-composition.js';
import { active, pending, source } from './fixtures/m9a-handoff.ts';
import { buildSegments } from '../src/segments.ts';

const t = (text: string, t0Ms: number, t1Ms: number, confidence = 0.95): SpeechToken => ({ text, t0Ms, t1Ms, confidence });
const text = (tokens: SpeechToken[]) => tokens.map(token => token.text).join('').trim();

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

test('bilingual: one matching word does not swallow the rest of an aligned English phrase', () => {
  for (const [anchor, phrase] of [['user', 'user interface'], ['interface', 'user interface'], ['a', 'a new API design']]) {
    const en = phrase.split(' ').map((word, i) => t(` ${word}`, 500 + 300 * i, 800 + 300 * i));
    const end = en.at(-1)!.t1Ms;
    const zh = [t('请看', 0, 500), t(` ${anchor}`, 500, end), t('然后更新', end, end + 500)];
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
