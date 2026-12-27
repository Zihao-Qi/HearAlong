// Search across all meetings: their titles and the lines their transcripts show. Notes are not searched. Nothing leaves this Mac.
import { around, findPlaces, hasAll, marksOf, type Part } from '../public/search.js';
import type { MeetingStore } from './store.ts';

type Line = { id: string; source: string; startMs: number; endMs: number; text: string; speaker?: string | null };
export type FoundMeeting = { id: string; title: string; createdAt: number; sample?: true; /** Around the first place; null when only the title has the words. */ line: Part[] | null };
type Other = { meeting: { id: string; title: string; createdAt: number; sample: true }; lines: Omit<Line, 'source'>[] };

const EXCERPT = 90; // characters: about two rows of the meeting menu
const AROUND_MS = 15_000;

/** The first place in its own surroundings, from what the same speaker said just before and after. */
function excerpt(place: Omit<Line, 'source'>[], near: Omit<Line, 'source'>[], words: string[]): Part[] {
  const first = place[0], last = place.at(-1)!;
  let text = '', from = 0, to = 0;
  for (const line of near) {
    if ((line.speaker ?? null) !== (first.speaker ?? null)) continue;
    if (text) text += ' ';
    if (line.id === first.id) from = text.length;
    text += line.text;
    if (line.id === last.id) to = text.length;
  }
  return to > from ? around(text, words, EXCERPT, from, to) : around(place.map(l => l.text).join(' '), words, EXCERPT);
}

/**
 * The meetings with the words, newest first (as the menu lists them), `others` last: those kept outside the store (the sample meeting).
 * `callSources`: the call being recorded in a meeting: its newest lines are found once the transcript shows them.
 * Between meetings the server's other work goes on (a recording may be running); `stopped` ends a search nobody waits for any more.
 */
export async function searchMeetings(store: MeetingStore, words: string[], options: { others?: Other[]; callSources?: (meetingId: string) => string[]; now?: () => number; stopped?: () => boolean } = {}): Promise<FoundMeeting[]> {
  const { others = [], callSources = () => [], now = Date.now, stopped = () => false } = options;
  // SQLite only leaves out what cannot match: it knows upper and lower case for a to z only, and nothing of where words start.
  const pieces = words.map(w => (w.match(/[a-z0-9]+/g) ?? []).sort((a, b) => b.length - a.length)[0]);
  const some = pieces.every(Boolean) ? pieces.map(p => `%${p}%`) : [];
  const columns = 'SELECT id,source,startMs,endMs,text FROM segments WHERE meetingId=?';
  const withWords = store.db.prepare(`${columns}${some.length ? ` AND (${some.map(() => 'text LIKE ?').join(' OR ')})` : ''} ORDER BY startMs, ord`);
  const between = store.db.prepare(`${columns} AND startMs BETWEEN ? AND ? ORDER BY startMs, ord`);
  const found: FoundMeeting[] = [];
  for (const { id, title, createdAt } of store.meetings()) {
    const lines = (withWords.all(id, ...some) as Line[]).filter(l => marksOf(l.text, words).length);
    const shown = (some: Line[]) => store.shownLines(id, some, callSources(id), now());
    const [place] = lines.length ? findPlaces(shown(lines), words, title) : [];
    if (place) {
      const near = between.all(id, place[0].startMs - AROUND_MS, place.at(-1)!.startMs + AROUND_MS) as Line[];
      found.push({ id, title, createdAt, line: excerpt(place, shown(near), words) });
    } else if (hasAll(title, words)) found.push({ id, title, createdAt, line: null });
    await new Promise(resolve => setImmediate(resolve));
    if (stopped()) return found;
  }
  for (const { meeting: { id, title, createdAt, sample }, lines } of others) {
    const [place] = findPlaces(lines, words, title);
    if (place) found.push({ id, title, createdAt, sample, line: excerpt(place, lines.filter(l => l.startMs >= place[0].startMs - AROUND_MS && l.startMs <= place.at(-1)!.startMs + AROUND_MS), words) });
    else if (hasAll(title, words)) found.push({ id, title, createdAt, sample, line: null });
  }
  return found;
}
