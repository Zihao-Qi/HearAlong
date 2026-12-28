import { paragraphsOf, partsOf, stamp } from './live-shared.js';
import { composePreview, coversTime, overlapsTime, midpoint, wordText } from './preview-composition.js';
import { captureGapText, mergeCaptureGaps } from './capture-gaps.js';

/** A line of a room can stand in several places, one for each person who said a part of it (partsOf). */
const partKey = segment => segment.part ?? segment.id;
const chunkOf = id => id.includes(':') ? id.slice(0, id.lastIndexOf(':')) : id;
// MIN_WORD_MS in src/word-ends.ts: finals are capped there, preview words are not, so a preview word before a pause lasts through it.
// A capped final word is only cut back to at least this long, so the point below, at most 200 ms after the word's start, falls
// inside that word's capped end and before a next line that starts after a pause.
const MIN_WORD_MS = 400;
/** The time a preview word hands off to the final line that replaces it, independent of any pause absorbed into its end. */
export const handoffAt = word => (word.startMs + Math.min(word.endMs, word.startMs + MIN_WORD_MS)) / 2;
/** Split only after ownership/composition. Gap boundaries are display barriers, never recognizer or seal boundaries. */
function gapBoundedPreviews(preview, gaps) {
  // A historical gap is not a boundary for an otherwise unrelated M9a lane. Only gaps that split word
  // ownership or clamp a straddling word can change this composed preview's identity/grouping.
  const affected = gaps.filter(g => preview.words.some(w => w.startMs < g.atMs)
    && preview.words.some(w => midpoint(w) >= g.atMs));
  if (!affected.length) return [preview];
  const runs = [];
  let previousGap, run;
  for (const word of preview.words) {
    const gap = affected.findLast(g => g.atMs <= midpoint(word));
    if (!run || gap !== previousGap) {
      // For an actually affected run only, the gap supersedes earlier post-lane boundaries.
      const key = gap && preview.part === 'post' && gap.atMs > preview.boundaryStartMs ? `post:${preview.source}:after:gap:${gap.atMs}`
        : gap && preview.part === 'before' ? `${preview.key}:gap:${gap.atMs}` : preview.key;
      run = { ...preview, key, gapAtMs: gap?.atMs,
        words: [], startMs: Math.max(word.startMs, gap?.atMs ?? -Infinity), endMs: word.endMs };
      runs.push(run); previousGap = gap;
    }
    run.words.push(word); run.endMs = Math.max(run.endMs, word.endMs);
  }
  for (const run of runs) run.text = wordText(run.words);
  return runs;
}
/** Gap clamping can move several composed runs into one slot. Order words before regrouping so another source
 * (including a word inside its preview) is never swallowed by a same-slot merge. Unaffected M9a identities stay untouched. */
function coalesceGapRows(rows) {
  const pieces = rows.flatMap(row => {
    // Explicit provenance from splitting/clamping, not merely the existence of an earlier gap.
    const gapAtMs = row.preview?.gapAtMs;
    if (gapAtMs === undefined) return [{ row, slot: null }];
    return row.preview.words.map(word => {
      const key = `${row.key}:at:${word.startMs}`, startMs = Math.max(word.startMs, gapAtMs);
      return { slot: row.key, row: { ...row, key, startMs, endMs: word.endMs,
        preview: { ...row.preview, key, startMs, endMs: word.endMs, words: [word] } } };
    });
  });
  pieces.sort((a, b) => a.row.startMs - b.row.startMs || Number(b.row.kind === 'gap') - Number(a.row.kind === 'gap')
    || (a.slot && b.slot ? a.row.preview.words[0].startMs - b.row.preview.words[0].startMs : 0) || compareRows(a.row, b.row));
  const runs = [];
  for (const piece of pieces) {
    const last = runs.at(-1);
    if (piece.slot && last?.slot === piece.slot && last.row.preview.source === piece.row.preview.source) {
      last.row.preview.words.push(...piece.row.preview.words);
      last.row.endMs = last.row.preview.endMs = Math.max(last.row.endMs, piece.row.endMs);
      last.row.behind = last.row.preview.behind ||= piece.row.preview.behind;
    } else runs.push(piece);
  }
  for (const { row, slot } of runs) if (slot) row.text = row.preview.text = wordText(row.preview.words);
  return runs.map(p => p.row);
}
/** Preview rows and gaps are display barriers. A final paragraph can span chunks and interleaved speakers. */
export function transcriptRows(snapshot) {
  const rows = [];
  const gaps = mergeCaptureGaps(snapshot.captureGaps ?? []);
  const previews = composePreview(snapshot.drafts, snapshot.pending, snapshot.segments).flatMap(p => gapBoundedPreviews(p, gaps));
  const people = snapshot.voices?.show ? new Map(snapshot.voices.people.map(p => [p.id, p])) : null;
  const segments = people ? (snapshot.segments ?? []).flatMap(partsOf) : snapshot.segments ?? [];
  const firstInChunk = new Map();
  for (const segment of segments) if (!firstInChunk.has(chunkOf(segment.id))) firstInChunk.set(chunkOf(segment.id), partKey(segment));
  const barriers = [...previews.map(p => ({ startMs: p.startMs, speaker: snapshot.labelled ? p.speaker : undefined })),
    ...gaps.map(g => ({ startMs: g.atMs, all: true })), ...(snapshot.paragraphBarriers ?? [])];
  for (const p of paragraphsOf(segments, barriers)) {
    const chunkId = chunkOf(p.key), first = firstInChunk.get(chunkId) === p.key;
    rows.push({ ...p, key: first ? `chunk:${chunkId}` : `final:${p.key}`, chunkId, kind: 'final' });
  }
  for (const preview of previews) {
    rows.push({ ...preview, key: preview.part === 'before' && preview.key === `pending:${preview.chunkId}` ? `chunk:${preview.chunkId}` : preview.key,
      segments: [], preview, speaker: snapshot.labelled ? preview.speaker : undefined });
  }
  for (const gap of gaps) rows.push({ key: `gap:${gap.fromWallMs}`, kind: 'gap', gap, gapText: captureGapText(gap),
    startMs: gap.atMs, endMs: gap.atMs, segments: [] });
  const ordered = gaps.length ? coalesceGapRows(rows) : rows.sort(compareRows);
  let speaking;
  for (const row of ordered) {
    // A name stands where someone starts to speak; in their next paragraphs it is there on hover only.
    if (row.segments[0]?.room && row.speaker) { row.person = people.get(row.speaker); row.starts = row.speaker !== speaking; }
    if (row.kind !== 'gap') speaking = row.person?.id;
    row.signature = JSON.stringify([row.signature, row.preview?.text, row.speaker, row.gapText, ...(row.person ? [row.starts, row.person.name] : [])]);
  }
  return ordered;
}

/** Parts of a line without word times start together: they stand by their place in it, @8 before @12. */
const byKey = new Intl.Collator('en', { numeric: true });
const compareRows = (a, b) => a.startMs - b.startMs || (Number(b.kind === 'gap') - Number(a.kind === 'gap')) || byKey.compare(a.key, b.key);

/** Keyed, synchronous handoffs. A drag holds the render; a lingering selection holds only its intersecting rows. */
export function createTranscriptView(box, { segmentNode, nameNode = () => null, listen = () => {}, canListen = () => true, changed = () => {},
  emptyText = () => 'Waiting for transcribed speech…', emptyAction = () => null }) {
  const view = { paragraphs: new Map(), following: true };
  const displayed = new Map();
  const originalBottom = box.style.paddingBottom, bottom = parseFloat(getComputedStyle(box).paddingBottom);
  let heightFloor = 0, extraBottom = 0;
  const reserveHeight = extra => {
    if (extra === extraBottom) return;
    box.style.paddingBottom = extra ? `${bottom + extra}px` : originalBottom;
    extraBottom = extra;
  };
  let jumping = false; // the app's own scroll to a line is on its way: leaving the end is not being there
  let place = null, placeTimer, placeSize, saveDue = false; // the reader's line (see savePlace), the box size then, a save pending
  let shownLines = new Map(); // the lines of a room as they are on screen, whole
  let snapshot, down = false, pointer = null, draftDrag = null, setTop = box.scrollTop, selectionAnchor = null;
  let draftNote = null, noteTimer, transcriptSelected = false, heardMs = null, userScrolledAt = 0;
  const selectionRanges = () => {
    const selection = getSelection();
    if (!selection || selection.isCollapsed) return [];
    return Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i)).filter(range => range.intersectsNode(box));
  };
  const selected = () => selectionRanges().length > 0;
  let holding = false; // a box about these lines is open (names.js): they stay as they are until it closes
  const blocked = () => down || holding || selected();
  /** The part of a line that holds this character, and the character's place in it. */
  const partAt = (id, offset = 0) => {
    const parts = [...box.querySelectorAll(`[data-id="${CSS.escape(id)}"]`)], line = parts.findLast(n => Number(n.dataset.from ?? 0) <= offset) ?? parts[0] ?? null;
    return { line, offset: Math.max(0, offset - Number(line?.dataset.from ?? 0)) };
  };
  // Where it already is, nothing is set: that would end a smooth scroll that is still on its way (to a cited line, while a poll redraws).
  const scrollTo = top => { if (Math.abs(top - box.scrollTop) >= .5) box.scrollTop = top; setTop = box.scrollTop; };
  const visible = () => Boolean(box.offsetParent) && box.clientHeight > 0;
  const size = () => `${box.clientWidth}x${box.clientHeight}`;
  const atBottom = () => visible() && box.scrollHeight - box.clientHeight - box.scrollTop < 48;
  // Geometry changes before the browser dispatches scroll. A playback tick or poll in between must not overwrite that
  // reader movement and then mistake the delayed event for our own scroll. Internal scrollTo calls already track setTop.
  const observeScroll = () => {
    // A poll (or the player closing) can run after the box changed size but before the resize is observed: the text has
    // rewrapped, or scrollTop was clamped. Put the reader's line back first; that is layout, not the reader scrolling.
    // Not while a drag or selection holds the view: keepPlace waits for it, and the reader's scrolls must still count.
    if (visible() && !blocked() && placeSize !== undefined && size() !== placeSize) { keepPlace(); return false; }
    if (!visible() || Math.abs(box.scrollTop - setTop) < 1) return false;
    setTop = box.scrollTop;
    userScrolledAt = Date.now();
    clearTimeout(placeTimer); saveDue = true; placeTimer = setTimeout(savePlace, 120);
    if (!blocked()) {
      heightFloor = 0; reserveHeight(0); setTop = box.scrollTop;
      view.following = !jumping && atBottom();
    }
    changed();
    return true;
  };
  /** `at`: the point to read from (the pointer by default; the top line for keepPlace). */
  function anchor(at = pointer) {
    const rect = box.getBoundingClientRect();
    const pointed = at && at.y > rect.top && at.y < rect.bottom && at.x > rect.left && at.x < rect.right;
    const inside = pointed ? null : [...box.children].find(n => n.getBoundingClientRect().top >= rect.top && n.getBoundingClientRect().top < rect.bottom);
    const y = pointed ? at.y : inside ? inside.getBoundingClientRect().top + 12 : rect.top + 12;
    const x = pointed ? at.x : rect.left + Math.min(140, rect.width / 2);
    const caret = document.caretRangeFromPoint?.(x, y);
    if (caret && box.contains(caret.startContainer) && caret.startContainer.nodeType === Node.TEXT_NODE) {
      const range = caret.cloneRange(), line = caret.startContainer.parentElement.closest('[data-id]');
      range.setEnd(range.startContainer, Math.min(range.startOffset + 1, range.startContainer.length));
      const node = caret.startContainer.parentElement.closest('.para');
      if (line && node) {
        const prefix = document.createRange(); prefix.selectNodeContents(line); prefix.setEnd(caret.startContainer, caret.startOffset);
        return { range, y: range.getBoundingClientRect().top, node, nodeY: node.getBoundingClientRect().top,
          segmentId: line.dataset.id, segmentY: line.getBoundingClientRect().top, offset: Number(line.dataset.from ?? 0) + prefix.toString().length };
      }
      if (node) {
        const model = displayed.get(node.dataset.key), preview = node.querySelector('.preview-text'), word = model?.preview?.words[0];
        return { node, y: (preview ?? node).getBoundingClientRect().top, nodeY: (preview ?? node).getBoundingClientRect().top,
          ids: model?.segments.map(s => s.id), at: word && handoffAt(word), source: model?.preview?.source };
      }
    }
    // Prefer a fully visible row over the top of a partly scrolled-off, still-growing paragraph.
    const children = [...box.children];
    const node = children.find(n => n.getBoundingClientRect().top >= y && n.getBoundingClientRect().top < rect.bottom)
      ?? children.find(n => n.getBoundingClientRect().bottom > y);
    if (!node) return null;
    const model = displayed.get(node.dataset.key), preview = node.querySelector('.preview-text');
    const word = model?.preview?.words[0], target = preview ?? node;
    return { node, y: target.getBoundingClientRect().top, nodeY: target.getBoundingClientRect().top,
      ids: model?.segments.map(s => s.id), at: word && handoffAt(word), source: model?.preview?.source };
  }
  /** A one-character range at `offset` characters into a segment line (fill() replaces text nodes; ids and offsets last). */
  function caretIn(line, offset) {
    // Skip empty text nodes (a glossary fix at the start of a line leaves one): a range there has no box at all.
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let text, last;
    while ((text = walker.nextNode())) {
      if (!text.length) continue;
      if (offset < text.length) {
        const range = document.createRange(); range.setStart(text, offset); range.setEnd(text, offset + 1); return range;
      }
      offset -= text.length; last = text;
    }
    if (!last || offset > 0) return undefined;
    const range = document.createRange(); range.setStart(last, last.length - 1); range.setEnd(last, last.length); return range;
  }
  // The reader's place: the character at the start of the top visible line and how far below the box's top it sits. A width change rewraps every
  // paragraph, so a pixel scrollTop would land on another line; keepPlace() puts this line back instead (or stays at the
  // bottom while following). Saved only when the reader (or playback) moves the view, or when there is none yet: never
  // from a restore or a poll, so many resizes return to the same character instead of drifting a line each time.
  const savePlace = () => {
    if (!visible()) { clearTimeout(placeTimer); saveDue = false; return; }
    if (blocked()) return; // a pending reader scroll stays pending until the drag or selection ends
    // The box changed size and the change is not handled yet: keepPlace first (it saves a pending reader scroll itself).
    if (placeSize !== undefined && size() !== placeSize) { keepPlace(); return; }
    clearTimeout(placeTimer); saveDue = false;
    placeSize = size();
    // Read at the start of the text column (after the time), wherever the layout puts it.
    const rect = box.getBoundingClientRect(), column = box.querySelector('.para p')?.getBoundingClientRect();
    const top = anchor({ x: column && column.width > 0 ? column.left + 2 : rect.left + Math.min(140, rect.width / 2), y: rect.top + 12 });
    place = top ? { ...top, range: undefined, y: top.y - rect.top,
      nodeY: top.nodeY - rect.top, segmentY: top.segmentY === undefined ? undefined : top.segmentY - rect.top } : null;
  };
  const keepPlace = () => {
    if (!visible() || blocked()) return;
    // The size change (and any scrollTop clamp it caused) is layout: record both, so the clamp's scroll event is not
    // later taken for the reader scrolling.
    placeSize = size(); setTop = box.scrollTop;
    if (view.following && heardMs === null) { clearTimeout(placeTimer); saveDue = false; scrollTo(box.scrollHeight - box.clientHeight); changed(); return; }
    // The reader scrolled since the last save (momentum still running as they grab the window edge): their scroll wins
    // over the older place. Keep where they are now and remember it.
    if (saveDue) { savePlace(); changed(); return; }
    if (!place) { changed(); return; }
    const { line, offset } = place.segmentId ? partAt(place.segmentId, place.offset) : { line: null };
    const caret = line && place.offset !== undefined ? caretIn(line, offset) : undefined;
    // A paragraph fallback measures what anchor() measured: a live preview's text, else the paragraph.
    const node = place.node?.isConnected ? place.node.querySelector('.preview-text') ?? place.node : null;
    const target = caret ?? line ?? node;
    if (!target) { savePlace(); changed(); return; } // its line was replaced: the current line becomes the place
    const want = caret ? place.y : target === line ? place.segmentY ?? place.y : place.nodeY ?? place.y;
    scrollTo(box.scrollTop + target.getBoundingClientRect().top - box.getBoundingClientRect().top - want);
    changed();
  };
  function noteAt(draft, event) {
    const row = displayed.get(draft.closest('.para').dataset.key);
    let index = 0;
    const caret = document.caretRangeFromPoint?.(event.clientX, event.clientY);
    if (caret && draft.contains(caret.startContainer)) {
      const prefix = document.createRange(); prefix.selectNodeContents(draft); prefix.setEnd(caret.startContainer, caret.startOffset);
      // Count rendered characters, not spaces: adjacent Han words have no separator.
      const text = prefix.toString();
      let remaining = text.replace(/\s/g, '').length;
      for (const word of row.preview.words) {
        remaining -= word.text.length;
        if (remaining < 0 || (remaining === 0 && !/\s$/.test(text))) break;
        index++;
      }
    }
    const word = row.preview.words[Math.min(index, row.preview.words.length - 1)];
    return { key: row.key, source: row.preview.source, at: handoffAt(word), until: Infinity };
  }
  function syncDraftNote() {
    const showing = draftNote && ((down && draftDrag?.moved && draftDrag.inside)
      || (Number.isFinite(draftNote.until) && Date.now() < draftNote.until));
    let target;
    if (showing) {
      const row = [...displayed.values()].find(r => r.preview?.source === draftNote.source
        && r.preview.words.some(w => coversTime(w, draftNote.at)))
        ?? displayed.get(draftNote.key)
        ?? [...displayed.values()].find(r => r.segments.some(s => (!s.source || s.source === draftNote.source)
          && coversTime(s, draftNote.at)));
      if (row) { draftNote.key = row.key; target = view.paragraphs.get(row.key)?.querySelector('p'); }
    }
    for (const note of box.querySelectorAll('.draft-selection-note')) if (note.parentElement !== target) note.remove();
    if (target && !target.querySelector('.draft-selection-note')) {
      const note = document.createElement('span'); note.className = 'draft-selection-note small';
      note.setAttribute('aria-hidden', 'true');
      note.textContent = 'Still being written: select it in a few seconds'; target.append(note);
    }
  }
  function fill(node, row) {
    const time = document.createElement('time');
    if (row.kind === 'final' && row.segments.length && canListen()) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'listen-time';
      button.textContent = stamp(row.startMs); button.setAttribute('aria-label', `Listen from ${stamp(row.startMs)}`);
      button.onclick = () => listen(row.startMs); time.append(button);
    } else time.textContent = stamp(row.startMs);
    if (row.speaker && !row.person) { const who = document.createElement('span'); who.className = 'speaker'; who.textContent = row.speaker; time.append(who); }
    const text = document.createElement('p');
    for (const segment of row.segments) {
      const line = segmentNode(segment);
      if (line.nodeType === Node.ELEMENT_NODE) {
        line.classList.add('seg'); line.dataset.start = String(segment.startMs); line.dataset.end = String(segment.endMs);
      }
      text.append(line);
    }
    if (row.kind === 'gap') text.textContent = row.gapText;
    if (row.preview) {
      const preview = document.createElement('span');
      preview.className = 'live-draft preview-text';
      preview.setAttribute('aria-hidden', 'true');
      preview.textContent = `${row.segments.length ? ' ' : ''}${row.preview.text}`;
      text.append(preview);
    }
    const name = row.person ? nameNode(row) : null, body = name ? document.createElement('div') : text;
    if (name) { body.className = 'spoken'; body.append(name, text); }
    node.className = `para${name ? row.starts ? ' named starts' : ' named' : ''}${row.kind === 'gap' ? ' capture-gap' : ''}${row.speaker === 'Me' ? ' me' : row.speaker === 'Them' ? ' them' : ''}`;
    node.setAttribute('aria-hidden', row.segments.length || row.kind === 'gap' ? 'false' : 'true');
    node.dataset.kind = row.kind;
    node.dataset.ids = row.segments.map(s => s.id).join(' ');
    node.dataset.start = String(row.startMs);
    node.dataset.end = String(row.endMs);
    node.dataset.signature = row.signature;
    node.dataset.person = row.person?.id ?? '';
    node.replaceChildren(time, body);
  }
  function aroundSelection(rows, held) {
    const ids = new Set(held.flatMap(r => r.segments.map(partKey)));
    const claims = held.filter(r => r.preview).map(r => r.preview);
    // Protect this composed run's displayed words, not its parent stream's committed interval.
    // A merged post-cut lane may contain words from several owners, each with gaps elsewhere on screen.
    const coversWord = (p, at) => p.words.some(w => coversTime(w, at));
    const owns = (source, at) => claims.some(p => p.source === source && coversWord(p, at));
    const sameSource = (preview, segment) => !segment.source || preview.source === segment.source;
    const chunks = new Set(claims.filter(p => p.part === 'before').map(p => p.chunkId));
    for (const row of rows) for (const segment of row.segments) {
      if (claims.some(p => sameSource(p, segment) && p.words.some(w => overlapsTime(segment, w)))) chunks.add(chunkOf(segment.id));
    }
    const deferred = rows.flatMap(r => r.segments).filter(s => chunks.has(chunkOf(s.id)));
    const heldKeys = new Set(held.map(r => r.key));
    const remaining = [];
    for (const row of rows) {
      if (row.kind === 'gap') {
        // A second source may widen a gap (and change its key) while a spanning selection holds the old row.
        // Keep one immutable notice until release, just as we keep the surrounding selected speech.
        const heldGap = held.some(r => r.gap && r.gap.fromWallMs < row.gap.toWallMs && row.gap.fromWallMs < r.gap.toWallMs);
        if (!heldGap) remaining.push(row);
        continue;
      }
      const segments = row.segments.filter(s => !ids.has(partKey(s)) && !chunks.has(chunkOf(s.id)));
      const words = row.preview?.words.filter(w => !owns(row.preview.source, handoffAt(w)));
      if (!segments.length && !words?.length) continue;
      if (segments.length === row.segments.length && (!words || words.length === row.preview.words.length) && !heldKeys.has(row.key)) { remaining.push(row); continue; }
      const preview = words?.length ? { ...row.preview, words, text: wordText(words), startMs: words[0].startMs, endMs: words.at(-1).endMs } : null;
      // Approved selection exception: an immutable held lane gets one temporary growth row.
      // Ordinary reconciliation merges it into that same lane node when the selection clears.
      remaining.push({ ...row, segments, preview,
        key: heldKeys.has(row.key) ? `growth:${row.key}:${(segments[0] && partKey(segments[0])) ?? words[0].startMs}` : row.key,
        startMs: Math.min(...segments.map(s => s.startMs), preview?.startMs ?? Infinity),
        endMs: Math.max(...segments.map(s => s.endMs), preview?.endMs ?? -Infinity),
        signature: JSON.stringify([row.signature, segments.map(partKey), preview?.text]) });
    }
    // If a held tail blocks a whole final segment, keep the other, previously visible words of that handoff too.
    // They can still be superseded by a new preview; only the indivisible final waits for the selection to clear.
    for (const old of displayed.values()) if (old.preview && !heldKeys.has(old.key)) {
      const p = old.preview;
      const words = p.words.filter(w => {
        const at = handoffAt(w);
        return !owns(p.source, at) && deferred.some(s => sameSource(p, s) && coversTime(s, at))
          && !remaining.some(r => r.preview?.source === p.source && coversWord(r.preview, at));
      });
      if (words.length) remaining.push({ ...old, key: old.key.startsWith('held-handoff:') ? old.key : `held-handoff:${old.key}`, startMs: words[0].startMs,
        preview: { ...p, words, text: wordText(words) }, signature: JSON.stringify(words) });
    }
    const planned = [...remaining, ...held].sort(compareRows);
    const first = planned.findIndex(r => heldKeys.has(r.key)), last = planned.findLastIndex(r => heldKeys.has(r.key));
    // Never insert fresh text *inside* a multi-row range: that would change its selected words even without moving its nodes.
    return first < 0 ? planned : [...planned.slice(0, first), ...held,
      ...planned.slice(first, last + 1).filter(r => !heldKeys.has(r.key)), ...planned.slice(last + 1)];
  }
  function render(next, preserve = false, released = false) {
    observeScroll();
    snapshot = next;
    if (down || holding) return;
    const ranges = selectionRanges();
    if (ranges.length) transcriptSelected = true;
    const frozen = new Set([...view.paragraphs].filter(([, node]) => ranges.some(range => range.intersectsNode(node))).map(([key]) => key));
    const node = [...box.children].find(n => ranges.some(range => range.intersectsNode(n)));
    const model = node && displayed.get(node.dataset.key);
    const word = model?.preview?.words[0];
    const reading = ranges.length ? { range: ranges[0].cloneRange(), y: ranges[0].getBoundingClientRect().top,
      node, nodeY: (model?.preview ? node.querySelector('.preview-text') : node)?.getBoundingClientRect().top, ids: model?.segments.map(s => s.id),
      at: word && handoffAt(word), source: model?.preview?.source } : selectionAnchor ?? anchor();
    const oldHeight = box.scrollHeight, oldTop = box.scrollTop;
    const held = [...box.children].filter(node => frozen.has(node.dataset.key)).map(node => displayed.get(node.dataset.key));
    // Voices known meanwhile may cut a line anew: one that is partly in the selection stays cut as it is shown.
    // So does one that was whole until now, with nobody's name on it.
    const heldIds = new Set(held.flatMap(r => r.segments.map(s => s.id))), kept = new Map();
    if (heldIds.size && next.voices?.show) for (const s of next.segments) if (heldIds.has(s.id) && shownLines.has(s.id)) kept.set(s.id, shownLines.get(s.id));
    const incoming = transcriptRows(kept.size ? { ...next, segments: next.segments.map(s => kept.get(s.id) ?? s) } : next);
    const rows = frozen.size ? aroundSelection(incoming, held) : incoming;
    const wanted = new Set(rows.map(r => r.key));
    for (const [key, node] of view.paragraphs) if (!wanted.has(key)) { node.remove(); view.paragraphs.delete(key); displayed.delete(key); }
    shownLines = new Map((next.voices ? next.segments : []).map(s => [s.id, kept.get(s.id) ?? (next.voices.show || !s.who ? s : { ...s, who: undefined })]));
    let previous = null, firstActive = ![...frozen].some(key => view.paragraphs.get(key).id === 'live-draft');
    for (const row of rows) {
      let node = view.paragraphs.get(row.key);
      if (!node) { node = document.createElement('div'); node.dataset.key = row.key; view.paragraphs.set(row.key, node); }
      if (!frozen.has(row.key)) {
        if (node.dataset.signature !== row.signature) fill(node, row);
        displayed.set(row.key, row);
        node.id = row.kind === 'active' && firstActive ? 'live-draft' : '';
        let nextNode = previous ? previous.nextSibling : box.firstChild;
        if (nextNode !== node && ranges.length) {
          // A container-level selection may end after trailing whitespace, beyond the last held row.
          // Insert growth outside that boundary too, or the range would absorb (and freeze) the new row.
          let offset = previous ? [...box.childNodes].indexOf(previous) + 1 : 0;
          while (offset < box.childNodes.length && ranges.some(range => range.comparePoint(box, offset) === 0
            && !(range.endContainer === box && range.endOffset === offset))) offset++;
          nextNode = box.childNodes[offset] ?? null;
        }
        if (nextNode !== node) box.insertBefore(node, nextNode);
      }
      if (row.kind === 'active') firstActive = false;
      previous = node;
    }
    // Kept while it says the same, so a poll never takes the focus from its button.
    const empty = box.querySelector(':scope > .empty'), text = rows.length ? null : emptyText(next), action = rows.length ? null : emptyAction(next);
    if (empty && (rows.length || empty.firstChild?.data !== text || (action ? action.parentElement !== empty : empty.childElementCount))) empty.remove();
    if (!rows.length && !box.querySelector(':scope > .empty')) {
      const line = document.createElement('p');
      line.className = action ? 'empty with-action' : 'empty';
      line.append(text, ...(action ? [action] : []));
      box.append(line);
    }
    syncDraftNote();
    // A shorter preview below a selection must not let the browser clamp scrollTop and move the selected line.
    // Keep that room through the clear/flush; later text consumes it, or an explicit scroll/follow releases it.
    if (ranges.length || selectionAnchor) heightFloor = Math.max(heightFloor, oldHeight);
    reserveHeight(Math.max(0, heightFloor - (box.scrollHeight - extraBottom)));
    if (!extraBottom) heightFloor = 0;
    let anchored = false;
    if (reading) {
      const rangeLive = reading.range?.startContainer.isConnected && (reading.range.startContainer.nodeType === Node.TEXT_NODE || ranges.length > 0);
      const replacement = rows.flatMap(r => r.segments).find(s => s.id === reading.segmentId || reading.ids?.includes(s.id)
        || (reading.at !== undefined && coversTime(s, reading.at) && (!s.source || s.source === reading.source)));
      const { line, offset } = replacement ? partAt(replacement.id, replacement.id === reading.segmentId ? reading.offset : replacement.from) : { line: null };
      let restored;
      // fill() replaces text nodes, so rebuild the caret using its durable segment id and text offset.
      if (!rangeLive && line && reading.offset !== undefined) restored = caretIn(line, offset);
      const target = rangeLive ? reading.range : restored ?? (reading.segmentId || !reading.node?.isConnected ? line : null)
        ?? (reading.node?.isConnected ? reading.node : null);
      if (target) { scrollTo(box.scrollTop + target.getBoundingClientRect().top - (rangeLive || restored ? reading.y : reading.segmentY ?? reading.nodeY ?? reading.y)); anchored = true; }
    }
    if (heardMs === null && view.following && !preserve && !ranges.length) scrollTo(box.scrollHeight - box.clientHeight);
    else if (!anchored) scrollTo(oldTop);
    // Only a transcript interaction release may reconsider following; hidden geometry and timer renders cannot.
    if (released && !ranges.length && visible()) view.following = atBottom();
    selectionAnchor = ranges.length ? { ...reading, y: reading.range.getBoundingClientRect().top, nodeY: (reading.at !== undefined ? reading.node?.querySelector('.preview-text') : reading.node)?.getBoundingClientRect().top } : null;
    // Release flushes at the anchor. It follows again only if the reader is still at the actual bottom.
    if (heardMs !== null) view.hear(heardMs);
    // Render keeps the saved line where it is, so polls need not re-save it (that would let resizes drift); while
    // following the place is unused but must be current for the moment following ends, and a release may end it.
    if (!place || (view.following && heardMs === null) || released) savePlace();
    if (oldHeight !== box.scrollHeight || rows.length) changed();
  }
  box.addEventListener('scroll', observeScroll);
  box.addEventListener('scrollend', () => {
    if (!jumping) return;
    jumping = false;
    if (!blocked()) view.following = atBottom();
  });
  // Runs after layout and before paint, so a resize, divider drag or tab switch shows the same line with no jump. Our
  // scrollTo also records setTop, so the browser's later clamp-scroll event is not mistaken for the reader scrolling.
  // Only the box's own size counts: reserveHeight() changes its bottom padding (its content box) under a selection.
  let seen = '';
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => {
    const size = `${box.clientWidth}x${box.clientHeight}`;
    if (size !== seen) { seen = size; keepPlace(); }
  }).observe(box);
  box.addEventListener('pointerdown', event => {
    down = true; pointer = { x: event.clientX, y: event.clientY };
    const draft = event.target.closest('.live-draft');
    draftDrag = draft ? { note: noteAt(draft, event), x: event.clientX, y: event.clientY, moved: false, inside: true } : null;
  });
  document.addEventListener('pointermove', event => {
    if (!down && !box.contains(event.target)) return;
    pointer = { x: event.clientX, y: event.clientY };
    if (!down || !draftDrag || (!draftDrag.moved && Math.hypot(event.clientX - draftDrag.x, event.clientY - draftDrag.y) < 3)) return;
    draftDrag.moved = true;
    draftDrag.inside = box.contains(event.target) && Boolean(event.target.closest('.live-draft, .draft-selection-note'));
    clearTimeout(noteTimer);
    draftNote = { ...draftDrag.note, until: Infinity };
    syncDraftNote();
  });
  const release = () => {
    if (!down) return;
    if (draftDrag?.moved && draftNote) {
      draftNote.until = Date.now() + 3000;
      clearTimeout(noteTimer);
      noteTimer = setTimeout(() => {
        draftNote = null;
        if (snapshot && !down) render(snapshot, true); else syncDraftNote();
      }, 3000);
    }
    down = false; draftDrag = null;
    if (snapshot) render(snapshot, true, true);
  };
  document.addEventListener('pointerup', release);
  document.addEventListener('pointercancel', release);
  window.addEventListener('blur', release);
  document.addEventListener('selectionchange', () => {
    const inside = selected(), released = transcriptSelected && !inside;
    transcriptSelected = inside;
    if (!down && snapshot && (inside || released)) render(snapshot, true, released);
  });
  Object.defineProperty(view, 'paused', { get: blocked });
  view.render = render;
  // Share M9a's drag/selection guard, visibility check and tracked programmatic scrolls.
  view.hear = ms => {
    observeScroll();
    const started = heardMs === null && ms !== null;
    heardMs = ms;
    let match, latest = -Infinity;
    if (ms !== null) for (const node of box.children) if (node.dataset.kind === 'final') {
      const lines = [...node.querySelectorAll('.seg')];
      for (const span of lines.length ? lines : [node]) {
        const start = Number(span.dataset.start), end = Number(span.dataset.end);
        if (start <= ms && ms < end && start >= latest) { match = span; latest = start; }
      }
    }
    const heard = match?.closest('.para');
    for (const node of view.paragraphs.values()) node.classList.toggle('heard', node === heard);
    if (started && view.following) savePlace(); // playback holds the view still; save where it starts
    if (!heard || blocked() || !visible() || Date.now() - userScrolledAt < 4000) return;
    const rect = match.getBoundingClientRect(), pane = box.getBoundingClientRect();
    if (rect.top < pane.top || rect.bottom > pane.bottom) {
      scrollTo(box.scrollTop + rect.top - pane.top - Math.max(0, (box.clientHeight - rect.height) / 2));
      view.following = atBottom(); savePlace(); changed();
    }
  };
  view.follow = () => { if (blocked()) return; jumping = false; heightFloor = 0; reserveHeight(0); view.following = true; scrollTo(box.scrollHeight); placeSize = size(); savePlace(); changed(); };
  view.keepPlace = keepPlace;
  /** While a box about these lines is open, new speech and names wait; closing it shows them, at the same place. */
  view.hold = on => {
    if (holding === on) return;
    holding = on;
    if (!on && snapshot) render(snapshot, true, true);
  };
  /** After the app scrolls the transcript itself (a citation's scrollIntoView): that spot is the reader's place now, even
   * if the transcript was just shown and its size change is observed next frame. A smooth scroll re-saves as it moves. */
  // Its scroll is ours (setTop), not the reader's, yet it still holds off playback's auto-scroll like a reader scroll.
  view.jumped = () => { jumping = true; setTop = box.scrollTop; userScrolledAt = Date.now(); placeSize = size(); savePlace(); };
  /** Before the transcript is hidden (another compact tab): save a reader scroll still waiting for its debounce. */
  view.settle = () => { if (saveDue) savePlace(); };
  view.reset = () => { jumping = false; holding = false; shownLines = new Map(); clearTimeout(noteTimer); draftNote = null; draftDrag = null; transcriptSelected = false; snapshot = null; down = false; heardMs = null; userScrolledAt = 0; heightFloor = 0; reserveHeight(0); selectionAnchor = null; clearTimeout(placeTimer); place = null; placeSize = undefined; saveDue = false; displayed.clear(); view.following = true; view.paragraphs.clear(); box.replaceChildren(); setTop = 0; };
  return view;
}
