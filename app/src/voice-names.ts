// The people of a meeting in a room: whose voice is whose, the names given to them, and parts the user moved to someone else.
// Kept apart from the transcript's lines: a line keeps its id and its words, so notes and Board cards that cite it stay right.
import type { MeetingStore, Segment, Edit, SpokenBy } from './store.ts';
import type { EchoWord } from './echo-words.ts';
import { VOICES, VOICE_STEP_MS, VoiceTimeline, voicesOf, type VoiceSpan } from './voices.ts';

/** `letter` is given once, in the order of appearance, and never to anyone else. */
export type Person = { id: string; letter: string; name: string | null };
/** Words [from, to) of a line, as counted in its first transcription, said by this person whatever the voice. */
type Said = { line: string; from: number; to: number; who: string };
type State = { next: number; people: Person[]; voices: Record<string, string>; said: Said[] };
export type VoiceRunState = 'running' | 'done' | 'failed';
/** Where in the shown text each part of a line begins, who said it (null: not known yet), when, and with which word. The word stays the same when the text is corrected. */
export type LinePart = [offset: number, who: string | null, startMs: number, word: number];
/** A stretch of a line: as shown, in this revision of its text, or by its words [first, end). */
export type Stretch = { line: string; from: number; to: number; revision: number } | { line: string; first: number; end: number | null };
export type RoomVoices = { people: Person[]; show: boolean; lines: Map<string, LinePart[]> };
/** `step`: which one it was, for a change that belongs to it. */
export type Change = { step: number; changed: boolean };
export const MAX_NAME = 60;

const letterOf = (n: number): string => n < 26 ? String.fromCharCode(65 + n) : letterOf(Math.floor(n / 26) - 1) + letterOf(n % 26);
const same = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0;
export const cleanName = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME).trim();
export const personLabel = (person: Person) => person.name ?? `Speaker ${person.letter}`;
const refused = (status: number, message: string) => Object.assign(new Error(message), { status });

/** Where each word of the first transcription starts in the text shown now, after glossary corrections. */
function offsets(line: Pick<Segment, 'text' | 'originalText' | 'edits'>, words: { text: string }[]): number[] {
  let edits: Edit[] = [];
  try { edits = (JSON.parse(line.edits) as Edit[]).sort((a, b) => a.start - b.start); } catch { /* none */ }
  let from = 0, moved = 0;
  const terms = edits.map(edit => {
    const start = edit.start - moved; // where the edit began in the original
    moved += edit.to.length - edit.from.length;
    return { start, end: start + edit.from.length, moved, shown: edit.start };
  });
  return words.map((word, i) => {
    const found = i ? line.originalText.indexOf(word.text, from) : 0, at = found < 0 ? from : found;
    from = at + word.text.length;
    // A cut never falls inside a corrected term, nor between it and a sign its first word begins with (“).
    const shown = terms.find(t => at >= t.start && at < t.end)?.shown ?? Math.min(at + (terms.findLast(t => at >= t.end)?.moved ?? 0), line.text.length);
    for (const term of terms) if (at < term.start && term.start < from) term.shown = shown;
    return shown;
  });
}

type Line = Segment & { words: EchoWord[] };
/** The line's parts: a new one at every word said by another person. */
function cut(line: Line, starts: number[], who: (string | null)[]): LinePart[] {
  const parts: LinePart[] = [];
  line.words.forEach((word, w) => {
    const last = parts.at(-1);
    if (!last) parts.push([0, who[w], line.startMs, 0]); else if (last[1] !== who[w] && starts[w] > last[0]) parts.push([starts[w], who[w], word.startMs, w]);
  });
  return parts;
}
type Computed = { snapshot: unknown; steps: number; names: number; finished: boolean; lines: Map<string, Line>; starts: Map<string, number[]>; owners: Map<string, (string | null)[]>; view: RoomVoices };

export class VoiceNames {
  private store: MeetingStore;
  private cache = new Map<string, Computed>();
  private changed = new Map<string, { steps: number; names: number }>();
  /** Earlier states of the names, for Undo: of this run of the app only. */
  private past = new Map<string, { step: number; state: State }[]>();
  private step = 0;
  constructor(store: MeetingStore) {
    this.store = store;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS voice_steps (meetingId TEXT NOT NULL REFERENCES meetings(id), startMs REAL NOT NULL, run INTEGER NOT NULL,
        data BLOB NOT NULL, PRIMARY KEY (meetingId, startMs));
      CREATE TABLE IF NOT EXISTS voice_runs (meetingId TEXT PRIMARY KEY REFERENCES meetings(id), state TEXT NOT NULL, error TEXT);
      CREATE TABLE IF NOT EXISTS voice_names (meetingId TEXT PRIMARY KEY REFERENCES meetings(id), state TEXT NOT NULL, reviewed INTEGER NOT NULL DEFAULT 0);`);
  }
  private versions(id: string) {
    let v = this.changed.get(id);
    if (!v) this.changed.set(id, v = { steps: 0, names: 0 });
    return v;
  }

  // ---------- The voices heard (VoiceJobs writes them) ----------
  spans(id: string): VoiceSpan[] {
    return (this.store.db.prepare('SELECT startMs,run,data FROM voice_steps WHERE meetingId=? ORDER BY startMs').all(id) as VoiceSpan[]);
  }
  heardUntil(id: string): number {
    return (this.store.db.prepare('SELECT max(startMs+length(data)*?) AS until FROM voice_steps WHERE meetingId=?').get(VOICE_STEP_MS / VOICES, id) as { until: number | null }).until ?? -Infinity;
  }
  addSpans(id: string, spans: VoiceSpan[]) {
    if (!spans.length) return;
    const add = this.store.db.prepare('INSERT OR REPLACE INTO voice_steps (meetingId,startMs,run,data) VALUES (?,?,?,?)');
    this.store.db.exec('BEGIN IMMEDIATE');
    try { for (const s of spans) add.run(id, s.startMs, s.run, s.data); this.store.db.exec('COMMIT'); }
    catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
    this.versions(id).steps++;
  }
  run(id: string): { state: VoiceRunState; error: string | null } | null {
    return (this.store.db.prepare('SELECT state,error FROM voice_runs WHERE meetingId=?').get(id) as { state: VoiceRunState; error: string | null } | undefined) ?? null;
  }
  setRun(id: string, state: VoiceRunState, error: string | null = null) {
    const now = this.run(id);
    if (now?.state === state && now.error === error) return;
    this.store.db.prepare('INSERT INTO voice_runs (meetingId,state,error) VALUES (?,?,?) ON CONFLICT(meetingId) DO UPDATE SET state=excluded.state, error=excluded.error').run(id, state, error);
    this.versions(id).steps++;
  }
  /** What belongs to meetings that were deleted. */
  prune(existing: Set<string>) { for (const state of [this.cache, this.changed, this.past]) for (const id of state.keys()) if (!existing.has(id)) state.delete(id); }
  unfinished(): string[] {
    return (this.store.db.prepare("SELECT meetingId FROM voice_runs WHERE state='running' ORDER BY rowid").all() as { meetingId: string }[]).map(r => r.meetingId);
  }

  // ---------- The people ----------
  private state(id: string): State {
    const row = this.store.db.prepare('SELECT state FROM voice_names WHERE meetingId=?').get(id) as { state: string } | undefined;
    return row ? JSON.parse(row.state) as State : { next: 0, people: [], voices: {}, said: [] };
  }
  private save(id: string, state: State, reviewed?: boolean) {
    this.store.db.prepare(`INSERT INTO voice_names (meetingId,state,reviewed) VALUES (?,?,?) ON CONFLICT(meetingId) DO UPDATE SET state=excluded.state
      ${reviewed === undefined ? '' : ', reviewed=excluded.reviewed'}`).run(id, JSON.stringify(state), Number(reviewed ?? false));
    this.versions(id).names++;
  }
  private add(state: State): Person {
    const person = { id: `p${state.next}`, letter: letterOf(state.next), name: null };
    state.next++; state.people.push(person);
    return person;
  }
  reviewed(id: string): boolean {
    return Boolean((this.store.db.prepare('SELECT reviewed FROM voice_names WHERE meetingId=?').get(id) as { reviewed: number } | undefined)?.reviewed);
  }
  setReviewed(id: string) { this.store.meeting(id); this.save(id, this.state(id), true); }

  private compute(id: string): Computed | null {
    const run = this.run(id);
    if (!run) return null;
    const speakers = this.store.speakers(id), snapshot = this.store.timedLines(id, speakers);
    const finished = run.state !== 'running', { steps, names } = this.versions(id), known = this.cache.get(id);
    if (known && known.snapshot === snapshot.key && known.steps === steps && known.names === names && known.finished === finished) return known;
    // On a call the channels already say who speaks (Me, Them): only what was said in the room before it has voices.
    const lines = snapshot.lines().filter(l => !speakers.roleOf(l.source, l.startMs, l.endMs));
    const heard = voicesOf(lines.map(l => l.words), new VoiceTimeline(this.spans(id), finished));
    const state = this.state(id);
    let added = false;
    for (const voices of heard) for (const voice of voices) if (voice !== null && !(voice in state.voices)) { state.voices[voice] = this.add(state).id; added = true; }
    if (added) this.save(id, state, false); // someone new: their name may be missing
    const starts = new Map<string, number[]>(), owners = new Map<string, (string | null)[]>(), parts = new Map<string, LinePart[]>(), speaking = new Set<string>();
    const said = new Map<string, Said[]>();
    for (const s of state.said) said.set(s.line, [...said.get(s.line) ?? [], s]);
    lines.forEach((line, i) => {
      const at = offsets(line, line.words), own = said.get(line.id) ?? [];
      const given = line.words.map((_, w) => own.findLast(s => w >= s.from && w < s.to)?.who), who = heard[i].map((voice, w) => given[w] ?? (voice === null ? null : state.voices[voice]));
      // Words corrected into one term are one person's: whoever the user gave a word of it to, else who began it.
      for (let w = 0, end; w < who.length; w = end) {
        for (end = w + 1; end < who.length && at[end] === at[w];) end++;
        if (end > w + 1) who.fill(given.slice(w, end).find(Boolean) ?? who[w], w, end);
      }
      for (const person of who) if (person !== null) speaking.add(person);
      starts.set(line.id, at); owners.set(line.id, who); parts.set(line.id, cut(line, at, who));
    });
    const people = state.people.filter(p => speaking.has(p.id) || p.name !== null);
    const result: Computed = { snapshot: snapshot.key, steps: this.versions(id).steps, names: this.versions(id).names, finished, lines: new Map(lines.map(l => [l.id, l])), starts, owners,
      // One voice alone needs no name above it, unless the user gave it one.
      view: { people, show: speaking.size > 1 || people.some(p => p.name !== null && speaking.has(p.id)), lines: parts } };
    this.cache.delete(id); this.cache.set(id, result);
    if (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value!);
    return result;
  }
  /** For the exports: names (or letters) instead of ids; undefined while no names are shown. */
  spokenBy(id: string): SpokenBy | undefined {
    const now = this.compute(id);
    if (!now?.view.show) return undefined;
    const label = new Map(now.view.people.map(p => [p.id, personLabel(p)]));
    return (lineId, raw) => {
      const line = now.lines.get(lineId), who = now.owners.get(lineId);
      if (!line || !who) return undefined;
      const parts = raw ? cut(line, offsets({ text: line.originalText, originalText: line.originalText, edits: '[]' }, line.words), who) : now.view.lines.get(lineId)!;
      return parts.map(([at, person, startMs, word]) => [at, person === null ? null : label.get(person) ?? null, startMs, word]);
    };
  }
  /** Who said each line of a meeting in a room; null when its voices were never looked for. */
  view(id: string): RoomVoices | null { return this.compute(id)?.view ?? null; }

  /** Names given in other meetings, the most used first. */
  earlier(id: string, limit = 12): string[] {
    const names = new Map<string, { name: string; count: number }>();
    for (const row of this.store.db.prepare('SELECT state FROM voice_names WHERE meetingId<>? ORDER BY rowid DESC').all(id) as { state: string }[]) {
      for (const { name } of (JSON.parse(row.state) as State).people) if (name) {
        const key = name.toLocaleLowerCase(), known = names.get(key);
        if (known) known.count++; else names.set(key, { name, count: 1 });
      }
    }
    return [...names.values()].sort((a, b) => b.count - a.count).slice(0, limit).map(n => n.name);
  }

  /** The words each stretch touches, whole: where they stand now and when they were said. */
  words(id: string, parts: Stretch[]) {
    const now = this.compute(id);
    return parts.flatMap(part => {
      const starts = now?.starts.get(part.line), line = now?.lines.get(part.line);
      if (!starts || !line) return [];
      // The words of one corrected term stand at the same place: they are chosen together.
      const endOf = (i: number) => starts[i] + Math.max(1, line.text.slice(starts[i], starts.find(start => start > starts[i])).trimEnd().length);
      let first: number, end: number;
      if ('first' in part) { first = part.first; end = Math.min(part.end ?? starts.length, starts.length); }
      else {
        if (part.revision !== line.revision) throw refused(409, 'The text was corrected just now. Choose the words again.');
        const after = starts.findIndex(start => start >= part.to);
        first = starts.findIndex((_, i) => endOf(i) > part.from); end = after < 0 ? starts.length : after;
      }
      if (first < 0 || end <= first) return [];
      return [{ line: part.line, first, end, from: starts[first], to: endOf(end - 1), startMs: line.words[first].startMs, endMs: line.words[end - 1].endMs }];
    });
  }
  /** `join`: part of that step, if nothing was changed after it, so one Undo takes both back. */
  private change<T>(id: string, work: (state: State) => T, join?: number): T & Change {
    this.store.meeting(id);
    if (!this.compute(id)) throw refused(409, 'The voices of this meeting are not known yet.');
    const state = this.state(id), before = structuredClone(state), result = work(state), past = this.past.get(id) ?? [];
    if (JSON.stringify(state) === JSON.stringify(before)) return { ...result, step: 0, changed: false }; // nothing to undo
    const step = join !== undefined && past.at(-1)?.step === join ? join : ++this.step;
    if (step !== join) this.past.set(id, [...past, { step, state: before }].slice(-50));
    this.save(id, state);
    return { ...result, step, changed: true };
  }
  /** Everywhere, also for what is said later. A name another person here has makes them one person. Empty: back to their letter. */
  name(id: string, who: string, value: string, join?: number): { who: string; merged: boolean } & Change {
    const name = cleanName(value);
    return this.change(id, state => {
      const person = state.people.find(p => p.id === who);
      if (!person) throw refused(404, 'That person is no longer in this meeting.');
      const other = name ? state.people.find(p => p.id !== who && p.name !== null && same(p.name, name)) : undefined;
      if (!other) { person.name = name || null; return { who, merged: false }; }
      for (const voice of Object.keys(state.voices)) if (state.voices[voice] === who) state.voices[voice] = other.id;
      for (const s of state.said) if (s.who === who) s.who = other.id;
      state.people = state.people.filter(p => p.id !== who);
      return { who: other.id, merged: true };
    }, join);
  }
  /** These stretches were said by someone else: a person of this meeting, or somebody new (null). */
  said(id: string, parts: Stretch[], who: string | null): { who: string } & Change {
    return this.change(id, state => {
      if (who !== null && !state.people.some(p => p.id === who)) throw refused(404, 'That person is no longer in this meeting.');
      const words = this.words(id, parts);
      if (!words.length) throw refused(409, 'Those words have no speaker to change yet.');
      const owners = this.cache.get(id)!.owners;
      if (who !== null && words.every(w => owners.get(w.line)!.slice(w.first, w.end).every(owner => owner === who))) return { who }; // theirs already
      const to = who ?? this.add(state).id;
      for (const { line, first, end } of words) {
        state.said = state.said.filter(s => s.line !== line || s.from < first || s.to > end);
        state.said.push({ line, from: first, to: end, who: to });
      }
      return { who: to };
    });
  }
  canUndo(id: string): boolean { return Boolean(this.past.get(id)?.length); }
  /** Takes back the last naming only: whoever was heard for the first time since then stays, with the same letter. */
  undo(id: string): boolean {
    const before = this.past.get(id)?.pop()?.state;
    if (!before) return false;
    const now = this.state(id);
    for (const [voice, who] of Object.entries(now.voices)) if (!(voice in before.voices)) {
      before.voices[voice] = who;
      const person = now.people.find(p => p.id === who);
      if (person && !before.people.some(p => p.id === who)) before.people.push({ ...person });
    }
    before.next = Math.max(before.next, now.next);
    this.save(id, before);
    return true;
  }
}
