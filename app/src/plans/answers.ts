// Plan answers as suggestions (right-pane redesign §6.4): a plan whose answer is complete and checked, made from bullets that
// the user linked to exactly one open question, suggests "Mark Q-2 answered?". Nothing is recorded until the user says Yes;
// the suggestion is made and withdrawn by code as the plans and the links change.
import { createHash } from 'node:crypto';
import { TEXT_LIMIT, type Item, type Source } from '../memory.ts';
import type { Plan } from '../proposals.ts';
import { planTags, resolve, type BulletLink, type Tag } from '../links.ts';
import type { NotesRecord } from '../notes.ts';
import type { CheckedPlan } from './validate.ts';

/** One suggestion per plan answer ever: a No or a withdrawal is never asked again (a new answer text is a new suggestion). */
export const planAnswerKey = (meetingId: string, run: string, plan: string, answerHash: string) => `planAnswer:${meetingId}:${run}:${plan}:${answerHash}`;

/**
 * The answer suggestions a meeting's current plans make now. `doc` is the newest published version; `tags` and `links` are the
 * meeting's bullet tags and confirmed links (links.ts), `items` the project's items.
 */
export function planAnswerPlans(input: {
  meetingId: string; doc: { version: number; plans: CheckedPlan[] } | null; notes: Pick<NotesRecord, 'version' | 'notes'> | null;
  tags: Record<string, Tag[]>; links: BulletLink[]; items: Map<string, Item>;
}): Plan[] {
  const { meetingId, doc, notes } = input;
  if (!doc || !notes) return [];
  const out: Plan[] = [];
  for (const plan of doc.plans) {
    const answer = plan.answer;
    // An answer longer than an item's answer can hold stays in Plans: Yes must record it whole.
    if (!answer || answer.complete !== true || answer.check !== 'checked' || !answer.text.trim() || answer.text.length > TEXT_LIMIT) continue;
    const linked = planTags(notes, plan.originPins.notesVersion, plan.fromItems, { tags: input.tags, links: input.links, items: input.items })
      .map(t => resolve(input.items, t.id)).filter((i): i is Item => Boolean(i));
    // Exactly one linked question, and it is still open (a to-do or decision linked beside it does not matter); none or two
    // leave the answer in Plans.
    const questions = [...new Map(linked.filter(i => i.type === 'question').map(i => [i.id, i])).values()];
    if (questions.length !== 1 || questions[0].status !== 'open') continue;
    const question = questions[0];
    const answerHash = createHash('sha256').update(answer.text).digest('hex').slice(0, 16);
    const run = plan.origin.run;
    const source: Source = { kind: 'planAnswer', meetingId, run, version: doc.version, plan: plan.id, answerHash };
    out.push({
      key: planAnswerKey(meetingId, run, plan.id, answerHash), source, sourceText: answer.text, section: null, kind: 'update',
      changes: [{ op: 'answer', item: question.id, text: answer.text, source }], lane: 'ok', flags: [], alternatives: [], reason: '',
      targets: { [question.id]: question.version }, summary: `${question.id} answered`,
    });
  }
  return out;
}
