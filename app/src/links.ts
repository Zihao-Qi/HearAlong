// Tags from stored links (docs right-pane redesign §4): which project items a meeting's Notes bullets and plans point at,
// read only from what memory already records. A tag shows the item's current state; the bullet's own text never changes.
// Only confirmed links count: an item the user added or confirmed, a "raised again" link the user confirmed, or a change the
// user accepted. Nothing here writes anything.
import type { Item, Memory, MemoryEvent, Source, Status } from './memory.ts';
import type { NoteItem, NotesRecord } from './notes.ts';

export type Tag = { id: string; label: string };
/** The notes sections that become project items (summary bullets never do). */
export const LINKED_SECTIONS = ['decisions', 'actions', 'openQuestions'] as const;
type LinkedSection = (typeof LINKED_SECTIONS)[number];
/**
 * A confirmed link from one bullet of one notes version to an item, with the bullet's cited lines (for a rewrite) and the Board
 * cards it showed as the same matter when the user said Yes (§5).
 */
export type BulletLink = { item: string; section: LinkedSection; version: number; index: number; cites: string[]; cards: string[] };
/** A plan's source bullet as the plan stored it; `index` and `cites` only on plans made since they were kept. */
export type PlanSource = { section: string; text: string; index?: number; cites?: string[] };

const CLOSED: Partial<Record<Status, string>> = { done: 'done', dropped: 'dropped', answered: 'answered', reversed: 'reversed', superseded: 'superseded' };
const key = (section: string, index: number) => `${section}:${index}`;
/** The bullets of one linked section (none for another name). */
const bulletsOf = (record: Pick<NotesRecord, 'notes'>, section: string): NoteItem[] =>
  (LINKED_SECTIONS as readonly string[]).includes(section) ? record.notes[section as LinkedSection] ?? [] : [];

/** Shared lines over the smaller set (§4 "Overlap"): 1 when one bullet's lines are all in the other's. */
export function lineOverlap(a: readonly string[], b: readonly string[]) {
  const x = new Set(a), y = new Set(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const id of x) if (y.has(id)) shared++;
  return shared / Math.min(x.size, y.size);
}

/** The project's items by id, to resolve many links with one read. */
export const itemsById = (memory: Memory, project: string) => new Map(memory.items(project).map(i => [i.id, i]));

/** The item a link points at now: a merge is followed; an undone item (or a loop) gives nothing. */
export function resolve(items: Map<string, Item>, id: string): Item | null {
  let item = items.get(id);
  const seen = new Set<string>();
  while (item?.status === 'merged' && item.mergedInto && !seen.has(item.id)) { seen.add(item.id); item = items.get(item.mergedInto); }
  return item && item.status !== 'merged' && item.fields.reason !== 'undone' ? item : null;
}
/** "T-2", or "T-2 done" once it is closed. */
export const tagOf = (item: Item): Tag => ({ id: item.id, label: CLOSED[item.status] ? `${item.id} ${CLOSED[item.status]}` : item.id });

const meetingSource = (source: Source | null): Extract<Source, { kind: 'meeting' }> | null =>
  source?.kind === 'meeting' ? source : source?.kind === 'commit' && source.from?.kind === 'meeting' ? source.from : null;

/** Whether an event's link was confirmed: the item itself for a creation, the user's Yes for a "raised again" link or a change. */
function confirmed(memory: Memory, project: string, items: Map<string, Item>, e: MemoryEvent) {
  if (e.op === 'create') return items.get(e.item)?.confirmed === true;
  if (e.op === 'addSource') return e.confirmed || memory.linkConfirmed(project, e.id);
  // An accepted change (an edit, a status, an answer) is the user's own; a supersede's link is on the decision it creates.
  return ['edit', 'status', 'answer'].includes(e.op) && e.actor === 'user';
}

/** Every confirmed link from a meeting's bullets to the project's items, by meeting, oldest first: one read of the history. */
export function projectLinks(memory: Memory, project: string, items = itemsById(memory, project), only?: string): Map<string, BulletLink[]> {
  const out = new Map<string, BulletLink[]>();
  for (const e of memory.events(project)) {
    if (e.undone) continue;
    const s = meetingSource(e.source);
    if (!s || typeof s.notesVersion !== 'number' || typeof s.index !== 'number' || (only && s.meetingId !== only)) continue;
    if (!(LINKED_SECTIONS as readonly string[]).includes(s.section ?? '')) continue;
    if (!confirmed(memory, project, items, e)) continue;
    const cites = Array.isArray(s.lines) ? s.lines.map(l => (l as { id?: unknown })?.id).filter((id): id is string => typeof id === 'string') : [];
    const cards = Array.isArray(s.cards) ? s.cards.map(c => c?.id).filter((id): id is string => typeof id === 'string') : [];
    const list = out.get(s.meetingId) ?? [];
    list.push({ item: e.item, section: s.section as LinkedSection, version: s.notesVersion, index: s.index, cites, cards });
    out.set(s.meetingId, list);
  }
  return out;
}
/** The confirmed links from one meeting's bullets. */
export const meetingLinks = (memory: Memory, project: string, meetingId: string, items = itemsById(memory, project)) =>
  projectLinks(memory, project, items, meetingId).get(meetingId) ?? [];

/**
 * The bullet of `record` a bullet of another version is, or -1: the one bullet in the same section whose cited lines overlap
 * by at least half (§4 "Notes rewritten"). Two candidates, or none, give no bullet: a missing tag is the safe failure.
 */
export function carriedTo(record: Pick<NotesRecord, 'notes'>, section: string, cites: readonly string[]) {
  const bullets = bulletsOf(record, section);
  const found = bullets.flatMap((b, i) => lineOverlap(cites, b.cites) >= 0.5 ? [i] : []);
  return found.length === 1 ? found[0] : -1;
}

/** Tags per bullet of the notes shown (`section:index`), from links made on this version or carried over from an earlier one. */
export function bulletTags(record: Pick<NotesRecord, 'version' | 'notes'>, links: BulletLink[], items: Map<string, Item>): Record<string, Tag[]> {
  const out: Record<string, Tag[]> = {};
  for (const link of links) {
    const bullets = bulletsOf(record, link.section);
    const index = link.version === record.version ? (link.index < bullets.length ? link.index : -1) : carriedTo(record, link.section, link.cites);
    if (index < 0) continue;
    const item = resolve(items, link.item);
    if (!item) continue;
    const list = out[key(link.section, index)] ??= [];
    if (!list.some(t => t.id === item.id)) list.push(tagOf(item));
  }
  return out;
}

/**
 * Tags per Board card id: the items a confirmed link recorded the card with. The card was shown in the suggestion the user said
 * Yes to, so the tag is never a guess; a card no link names gets none.
 */
export function cardTags(links: BulletLink[], items: Map<string, Item>): Record<string, Tag[]> {
  const out: Record<string, Tag[]> = {};
  for (const link of links) {
    if (!link.cards.length) continue;
    const item = resolve(items, link.item);
    if (!item) continue;
    for (const card of link.cards) {
      const list = out[card] ??= [];
      if (!list.some(t => t.id === item.id)) list.push(tagOf(item));
    }
  }
  return out;
}

/**
 * The bullet of the notes shown that a plan's source is, when the plan was made from this version: by its index (by section
 * and exact text for plans older than the index). None for a plan made from other notes.
 */
export function planBullet(record: Pick<NotesRecord, 'version' | 'notes'>, planNotesVersion: number, from: PlanSource) {
  if (!(LINKED_SECTIONS as readonly string[]).includes(from.section)) return -1;
  const bullets = bulletsOf(record, from.section);
  if (planNotesVersion !== record.version) return -1;
  if (typeof from.index === 'number') return from.index < bullets.length ? from.index : -1;
  const same = bullets.flatMap((b, i) => b.text === from.text ? [i] : []);
  return same.length === 1 ? same[0] : -1;
}

/**
 * "For T-3 · Q-2": the items a plan's source bullets are linked to, in the plan's order, each once. Made from the notes shown,
 * a plan reads its bullets' tags as Notes shows them. Made from earlier notes (shown as such; Plan again brings it up to date),
 * it reads only its own bullets' links in that version, by index: guessing which later bullet it became could lend it another
 * bullet's link, and a missing tag is the safe failure.
 */
export function planTags(record: Pick<NotesRecord, 'version' | 'notes'> | null, planNotesVersion: number, from: PlanSource[],
  context: { tags: Record<string, Tag[]>; links: BulletLink[]; items: Map<string, Item> }): Tag[] {
  if (!record) return [];
  const out: Tag[] = [];
  const add = (tag: Tag | null) => { if (tag && !out.some(t => t.id === tag.id)) out.push(tag); };
  for (const f of from) {
    if (!(LINKED_SECTIONS as readonly string[]).includes(f.section)) continue;
    if (planNotesVersion === record.version) { for (const tag of context.tags[key(f.section, planBullet(record, planNotesVersion, f))] ?? []) add(tag); continue; }
    if (typeof f.index !== 'number') continue;
    for (const l of context.links) {
      if (l.section !== f.section || l.version !== planNotesVersion || l.index !== f.index) continue;
      const item = resolve(context.items, l.item);
      add(item ? tagOf(item) : null);
    }
  }
  return out;
}
