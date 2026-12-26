import { randomUUID } from 'node:crypto';
import type { ActionJob } from './actions.ts';
import type { Card } from './board.ts';
import { notesMarkdown, type NoteItem, type NotesRecord, type Section } from './notes.ts';
import { SECTION_LABEL } from './plans/rows.ts';
import type { DocView, PlansPage, PlanView } from './plans/view.ts';
import type { Meeting } from './store.ts';
import { SAMPLE_ID, SAMPLE_TRY_NOTE, sampleActions } from '../public/sample.js';

export { SAMPLE_ID };
/**
 * The sample meeting ("Launch check-in"): a made-up meeting to look around in, answered from this file in the shapes a real
 * meeting has, so the page draws it with its own code. It is never a row in the database and no AI, correction, memory or
 * deletion code ever sees it: whatever a user does in it stays in memory here, until it is removed or the app stops.
 */
const TITLE = 'Launch check-in', MADE_AT = Date.UTC(2026, 11, 1, 9);
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const id = (group: number, n: number) => `${SAMPLE_ID.slice(0, -4)}${String(group).padStart(2, '0')}${String(n).padStart(2, '0')}`;
const at = (clock: string) => { const [m, s] = clock.split(':').map(Number); return (m * 60 + s) * 1000; };

/** Line by line: when it is said, the words, and what Explain says about them (the short answer, then why). */
const SAID: [clock: string, text: string, head: string, body: string][] = [
  ['00:20', 'Thanks for coming, everyone. Fifteen minutes on the spring launch.', 'A short meeting.', 'It takes fifteen minutes and is only about the spring launch.'],
  ['01:05', 'The shop page is ready. We’re just waiting for the photos.', 'Only the photos are left.', 'The rest of the shop page is finished.'],
  ['02:40', 'Sam can chase the photographer today.', 'Sam will remind the photographer.', 'To “chase” someone here means to ask again for something that is late.'],
  ['04:15', 'If the photos slip, we go live with the old ones.', 'The launch date stays.', '“Slip” means arrive late. In that case the shop opens with the old photos.'],
  ['09:02', 'How are sign-ups going? We have 340, and the plan says 500.', 'They are short of their goal.', '340 people have signed up. The plan was 500 by launch, in two weeks.'],
  ['09:07', 'Launch is in two weeks, so every day counts.', 'Time is short.', 'The launch is two weeks away, so even one day matters.'],
  ['09:10', 'Dana flies out on the 14th. So let’s move the review forward a week.', 'One week earlier.', 'So it happens before Dana flies out on the 14th.'],
  ['09:20', 'Priya owns the deck.', 'Priya makes the slides.', '“Owns” means Priya is responsible for it. The “deck” is the set of slides.'],
  ['09:31', 'And let’s table the pricing question.', 'They will talk about pricing later.', 'In American English, to “table” a topic means to put it off. In British English it means to discuss it now.'],
  ['09:40', 'Sorry, one more thing before we go.', 'Someone has a last point.', 'The meeting is about to end.'],
  ['09:45', 'Can someone book a room for the review?', 'The review needs a room.', 'It is still open who books it.'],
];
/** Like a real line: its chunk's id and its place in the chunk. It ends 2 s or more before the next, so each is a paragraph. */
const LINES = SAID.map(([clock, text, head, body], i) => {
  const startMs = at(clock), next = SAID[i + 1] ? at(SAID[i + 1][0]) - 2000 : Infinity;
  return { id: `${id(0, i + 1)}:0`, startMs, endMs: Math.min(next, startMs + 1000 + text.length * 60), text, head, body };
});
const line = (n: number) => LINES[n - 1];
const END = LINES.at(-1)!.endMs;

type Kind = Extract<ActionJob['action'], 'explain' | 'answer' | 'compute' | 'findSource'>;
const PLAN_FILE = ['launch-plan.pdf', 'First goal: 500 sign-ups by launch day'], WEEKLY_FILE = ['weekly-notes.md', '340 sign-ups as of Monday'];
/** The other answers, all about the sign-up numbers (sampleActions in public/sample.js says where they are offered). */
const READY: Record<Exclude<Kind, 'explain'>, { markdown: string; files: string[][] }> = {
  answer: { markdown: '**500 is the goal for launch day.** It is the first goal in the launch plan [1].', files: [PLAN_FILE] },
  compute: { markdown: '**160 sign-ups to go.** 500 − 340 = 160. They have 68% of the goal, so 32% is left.', files: [] },
  findSource: { markdown: '**Two sample files mention this.** The launch plan sets the goal [1], and the weekly notes track it [2].', files: [PLAN_FILE, WEEKLY_FILE] },
};

const note = (section: Section, n: number, text: string, ownerProposed?: string): NoteItem => ({ text, section, cites: [line(n).id], startMs: line(n).startMs,
  quote: line(n).text, quoteIn: 'corrected', quotes: [{ text: line(n).text, quoteIn: 'corrected', cites: [line(n).id] }], owner: null, ...(ownerProposed ? { ownerProposed } : {}) });
const NOTES: NotesRecord = {
  version: 1, createdAt: MADE_AT, model: null, meetingId: SAMPLE_ID, title: TITLE, dropped: [],
  input: { inputHash: '', coverage: { untilMs: END, chunks: LINES.length, pendingChunks: 0, gaps: [], uncorrected: 0 }, glossaryVersion: null, segments: LINES.length, takenAt: MADE_AT },
  notes: {
    suggestedTitle: null, otherMatters: [], needsReview: [], otherTalk: [],
    summary: [note('summary', 5, 'Sign-ups are at 340, and the plan says 500.'), note('summary', 6, 'Launch is in two weeks.'), note('summary', 2, 'The shop page is ready and waits for the photos.')],
    decisions: [note('decisions', 7, SAMPLE_TRY_NOTE), note('decisions', 4, 'Launch with the old photos if the new ones are late.')],
    actions: [note('actions', 8, 'Make the slides for the review.', 'Priya'), note('actions', 3, 'Ask the photographer for the photos today.', 'Sam'), note('actions', 11, 'Book a room for the review.')],
    openQuestions: [note('openQuestions', 5, 'How to reach 500 sign-ups by launch.'), note('openQuestions', 9, 'What to do about pricing.')],
  },
  sources: Object.fromEntries(LINES.map(l => [l.id, { startMs: l.startMs, endMs: l.endMs, text: l.text, originalText: l.text, revision: 0 }])),
};

const card = (n: number, type: Card['type'], said: number, text: string): Card => {
  const { id: lineId, startMs, endMs, text: words } = line(said);
  return { id: id(1, n), type, text, confidence: 'high', materials: false, nonProject: false, firstMs: startMs, createdAt: MADE_AT, dismissed: false, attempts: [],
    occurrences: [{ scanId: 'sample', quote: words, matched: 'corrected', publishedAt: MADE_AT, glossaryVersion: null,
      lines: [{ id: lineId, revision: 0, startMs, endMs, text: words, originalText: words }] }] };
};
const CARDS = [
  card(1, 'decision', 7, 'Move the review one week earlier'),
  card(2, 'action', 8, 'Priya makes the slides for the review'),
  card(3, 'question', 9, 'What should happen with pricing?'),
];

/** `why`: shown under the question in place of a real plan's sources and checks, which a made-up plan does not have. */
type SamplePlan = PlanView & { why: string };
const plan = (n: number, label: string, question: string, why: string, next: string, answer: string | null): SamplePlan => ({
  id: `p${n}`, label, question, why, answerLine: answer, stepLine: next, rowFlags: [], from: [], fromItems: [], owner: null, tags: [],
  origin: { run: 'sample', version: 1, kind: 'plan', at: MADE_AT, minutes: null }, earlier: null, freshness: { current: true, changed: [], label: null },
  answer: answer ? { text: answer, complete: true, open: null, basis: [], check: 'checked' } : null,
  steps: [{ id: `p${n}.s1`, kind: 'next', if: null, text: next, basis: [], check: 'proposal', todo: null, todoTag: null }],
  waitingOn: [], decideAfter: [], changeIf: null, further: null, stateNow: [], checks: [], evidence: [], review: [],
});
const PLANS: DocView = {
  label: SECTION_LABEL, version: 1, run: 'sample', kind: 'plan', base: null, at: MADE_AT, status: 'plans', message: null, warnings: [], review: [], dropped: [], deferred: [], notCovered: [],
  freshness: null, addable: null, evidence: {},
  plans: [
    plan(1, 'Sign-ups', 'How to reach 500 sign-ups by launch.', 'They have 340 now, and the launch plan says 500.', 'Look at the count every morning until launch.', '160 to go in two weeks, about 12 a day.'),
    plan(2, 'Pricing', 'What to do about pricing.', 'It was put off in this meeting, so it needs a date.', 'Put pricing first on the agenda of the review.', null),
  ],
};

export type SampleJob = ActionJob & { readyMade: true };
const LIMITS = { answers: 30, selection: 4000 };

export class SampleMeeting {
  private clock: () => number;
  private answers: SampleJob[] = [];
  private dismissed = new Set<string>();
  constructor(clock: () => number = Date.now) { this.clock = clock; }
  /** As first opened. */
  reset() { this.answers = []; this.dismissed.clear(); }

  /** Its entry in the list of meetings. */
  meeting(): Meeting & { recorded: true; sample: true } {
    return { id: SAMPLE_ID, title: TITLE, autoTitle: null, createdAt: MADE_AT, mode: 'manual', intervalSeconds: 30, replay: null, correction: null,
      audioDoneAt: null, audioRemovedAt: null, audioRemovedAfter: null, audioLegacy: 0, audioKept: 0, audioGeneration: 0, audioEmpty: 0, recorded: true, sample: true };
  }
  detail() {
    return { meeting: this.meeting(), chunks: [], retainedImport: false, audioEndMs: END, sourceSettings: {}, project: null, materials: [], memoryStamp: null };
  }
  segments() {
    return LINES.map(({ id, startMs, endMs, text }) => ({ id, startMs, endMs, text, originalText: text, edits: [], revision: 0, timing: 'segment' as const }));
  }
  hasLine(id: string) { return LINES.some(l => l.id === id); }
  notes() {
    return { notes: NOTES, job: null, stale: false, currentUntilMs: END, coverage: NOTES.input.coverage, tags: {}, tagsProject: null, enabled: true };
  }
  /** A real export's first line says an AI wrote it, when and from what; nobody's AI wrote these. */
  notesMarkdown() {
    return notesMarkdown(NOTES, false).replace(/^\*AI draft from the transcript.*\*$/m, '*From HearAlong’s sample meeting. It is made up.*');
  }
  board() {
    return { cards: CARDS.map(c => ({ ...c, dismissed: this.dismissed.has(c.id) })), autoUsed: 0, autoCap: 0, preset: 'discussion' as const, enabled: true, scanning: false,
      pausedUntil: null, lastScanAt: null, backlog: 0, catchingUp: false, lastError: null, warning: null, gaps: [], tags: {}, tagsProject: null };
  }
  setDismissed(cardId: string, dismissed: boolean) {
    if (!CARDS.some(c => c.id === cardId)) throw fail(404, 'Card not found.');
    if (dismissed) this.dismissed.add(cardId); else this.dismissed.delete(cardId);
    return { dismissed };
  }
  plans(): PlansPage & { sample: true } {
    return { enabled: true, notes: { version: NOTES.version, at: NOTES.createdAt }, project: null, run: null, current: PLANS, kept: null, sample: true };
  }
  actions() { return { jobs: this.answers, enabled: true, pausedUntil: null, web: false, materials: true }; }
  /** A ready-made answer, at once. Asking the same thing again brings back the answer that is there. */
  ask(value: { action?: unknown; selection?: { text?: unknown; segmentIds?: unknown } }): { job: SampleJob; merged: boolean } {
    const text = typeof value?.selection?.text === 'string' ? value.selection.text.replace(/\s+/g, ' ').trim() : '';
    const given = Array.isArray(value?.selection?.segmentIds) ? value.selection.segmentIds : [];
    const lines = LINES.filter(l => given.includes(l.id));
    if (!text || text.length > LIMITS.selection || !lines.length || lines.length !== given.length) throw fail(400, 'Select words in the transcript first.');
    const action = sampleActions(lines.map(l => l.id), text).find(a => a === value.action);
    if (!action) throw fail(409, 'The sample has ready-made answers only. Select the words about sign-ups, or choose Explain.');
    const same = this.answers.find(j => j.action === action && j.context.selection.text === text && j.context.selection.startMs === lines[0].startMs);
    if (same) {
      this.answers = [same, ...this.answers.filter(j => j !== same)]; // on top again
      return { job: same, merged: true };
    }
    const now = this.clock();
    const { markdown, files } = action === 'explain' ? { markdown: lines.map(l => `**${l.head}** ${l.body}`).join('\n\n'), files: [] } : READY[action];
    const job: SampleJob = {
      id: randomUUID(), meetingId: SAMPLE_ID, action, prompt: null, parentId: null, retryOf: null, origin: 'user', state: 'done', readyMade: true,
      createdAt: now, startedAt: now, finishedAt: now, error: null, draft: '', status: [],
      context: { title: TITLE, capturedAt: now, selection: { text, segmentIds: lines.map(l => l.id), startMs: lines[0].startMs, endMs: lines.at(-1)!.endMs },
        lines: [], contextUntilMs: END, gapsNear: [], pendingNear: 0, glossaryVersion: null, terms: [], roots: [] },
      result: { markdown, metaError: null, assumptions: [], openPoints: [], summary: '', uncitedRefs: [], compute: [], manifest: null, tools: [], ms: 0, firstTextMs: null, model: null, notes: [],
        checks: files.map(([file, quote], i) => ({ id: i + 1, type: 'file', label: file, path: file, status: 'quote found', excerpt: quote })) },
    };
    this.answers = [job, ...this.answers].slice(0, LIMITS.answers); // newest first, as the page shows them
    return { job, merged: false };
  }
}
