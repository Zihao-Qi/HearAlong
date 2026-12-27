// "Search all meetings" in the meeting menu: the results take the menu's place while there are words in the field. A result opens
// its meeting at the first line, with a bar over the transcript that steps through the others.
import { cut, enough, findPlaces, marksOf, wordsOf } from '/search.js';

const byId = id => document.getElementById(id);
function parts(parent, list) {
  for (const { text, hit } of list) {
    const span = document.createElement('span');
    span.textContent = text;
    if (hit) span.className = 'find-hit';
    parent.append(span);
  }
  return parent;
}
function part(className, list = []) {
  const span = document.createElement('span');
  span.className = className;
  return parts(span, list);
}

/**
 * `request`: the page's API call. `current()`: the meeting shown. `locked()`: other meetings wait (a recording). `when(meeting)`: its date.
 * `open(meeting)`: shows a meeting and closes the menu. `show(owner, ids, fresh)`: marks lines and brings them into view, at once when
 * the meeting has just been opened. `unmark()`: takes that mark away. `transcript()`: the lines shown now, `{ owner, lines }`.
 */
export function createMeetingSearch({ request, current, locked, when, open, show, unmark, transcript }) {
  const menu = byId('meeting-menu'), field = byId('meeting-search'), clear = byId('meeting-search-clear'), found = byId('meeting-found');
  const hint = byId('meeting-search-hint'), count = byId('meeting-search-count'), rest = byId('meeting-actions');
  const bar = byId('found-bar'), word = byId('found-word'), position = byId('found-position'), next = byId('found-next'), previous = byId('found-previous');
  const box = byId('transcript');
  let results = null, at = -1, failed = false; // the menu's rows, and the one the arrows are on
  let answered = ''; // the query the rows are for: what is typed goes ahead of it for a moment
  let asked = 0, timer, asking, returned = false; // returned: Return was pressed before the rows came
  let opened = null; // { owner, title, words, query, place, places }: the result that was opened; places come with its lines
  const typed = () => wordsOf(field.value);

  // ---------- In the menu ----------
  function draw() {
    const words = typed(), searching = enough(words) && (results !== null || failed);
    clear.hidden = !field.value;
    rest.hidden = searching || (words.length > 0 && !enough(words));
    found.hidden = !searching || !results?.length;
    field.setAttribute('aria-expanded', String(!found.hidden));
    found.replaceChildren(...(searching ? results ?? [] : []).map((meeting, i) => {
      const row = document.createElement('button');
      row.type = 'button'; row.className = 'menu-item find-row'; row.id = `meeting-found-${i}`; row.tabIndex = -1;
      row.setAttribute('role', 'option');
      const top = part('find-top');
      top.append(part('find-name', cut(meeting.title, marksOf(meeting.title, words))), part('when', [{ text: when(meeting) }]));
      row.append(top);
      if (meeting.line) row.append(part('find-line', meeting.line));
      row.onclick = () => choose(meeting);
      return row;
    }));
    count.textContent = searching && results?.length ? `${results.length} meeting${results.length === 1 ? '' : 's'}` : '';
    lock();
  }
  /** While recording, the other meetings can be read here but not opened. */
  function lock() {
    const words = typed();
    let waiting = false;
    results?.forEach((meeting, i) => {
      const row = found.children[i];
      if (row) waiting = (row.disabled = locked() && meeting.id !== current()) || waiting;
    });
    const lines = words.length && !enough(words) ? ['Type one more letter.']
      : failed && enough(words) ? ['Press Return to search again.']
        : results && !results.length && enough(words) ? ['0 meetings', 'Try a shorter word, or another spelling of a name.']
          : waiting && !found.hidden ? ['Open past meetings after you stop recording.'] : [];
    if (hint.dataset.text !== lines.join('\n')) {
      hint.dataset.text = lines.join('\n');
      hint.replaceChildren(...lines.map((text, i) => { const line = document.createElement(lines.length > 1 && !i ? 'strong' : 'span'); line.textContent = text; return line; }));
    }
    hint.hidden = !lines.length;
    mark(at);
  }
  const openable = () => results ? [...found.children].map((row, i) => row.disabled ? -1 : i).filter(i => i >= 0) : [];
  function mark(i) {
    at = found.children[i]?.disabled === false ? i : -1;
    [...found.children].forEach((row, n) => { row.classList.toggle('on', n === at); row.setAttribute('aria-selected', String(n === at)); });
    if (at < 0) field.removeAttribute('aria-activedescendant'); else field.setAttribute('aria-activedescendant', `meeting-found-${at}`);
  }
  async function ask() {
    clearTimeout(timer);
    asking?.abort();
    const query = field.value.trim(), turn = ++asked;
    if (!enough(typed())) { results = null; failed = false; draw(); return; }
    asking = new AbortController();
    let answer = null;
    try { answer = (await request(`/api/search?q=${encodeURIComponent(query)}`, { signal: asking.signal })).meetings; }
    catch { /* the hint says how to go on */ }
    if (turn !== asked) return; // more was typed meanwhile
    // Asked again when the menu opens again: the row that was opened stays the marked one.
    const chosen = results?.[at]?.id ?? opened?.owner;
    results = answer; failed = !answer; answered = query;
    draw();
    if (returned) { returned = false; openFirst(); return; }
    if (opened) { mark(results?.findIndex(m => m.id === chosen) ?? -1); found.children[at]?.scrollIntoView({ block: 'nearest' }); }
  }
  function forget() {
    clearTimeout(timer); asking?.abort(); asked++;
    field.value = answered = ''; results = null; failed = returned = false; at = -1;
    draw();
  }
  function openFirst() {
    const i = at >= 0 ? at : openable()[0];
    if (i !== undefined) choose(results[i]);
  }
  function enter() {
    if (failed || answered !== field.value.trim()) { returned = true; void ask(); } else if (results) openFirst();
  }
  function choose(meeting) {
    if (locked() && meeting.id !== current()) return;
    clearTimeout(timer);
    leave();
    if (meeting.line) {
      field.value = answered;
      opened = { owner: meeting.id, title: meeting.title, words: wordsOf(answered), query: answered, place: 0, places: null };
    } else forget(); // only its title has the words: there is nothing to step through
    open(meeting);
    const shown = transcript();
    if (opened && shown?.owner === opened.owner) drawn(shown.owner, shown.lines, false);
  }
  field.addEventListener('input', () => {
    leave(); // another word is another search
    returned = false; mark(-1); menu.scrollTop = 0;
    clearTimeout(timer);
    if (!enough(typed())) { void ask(); return; }
    clear.hidden = false;
    timer = setTimeout(ask, 120);
  });
  clear.onclick = () => { leave(); forget(); field.focus(); };

  // ---------- Over the transcript ----------
  /** Marked with the browser's own highlights, so the lines themselves (selections, corrections, playback) stay as they are. */
  function paint() {
    if (typeof Highlight !== 'function') return;
    const ranges = [];
    for (const line of opened?.places ? new Set(opened.places.flat()) : []) {
      const node = box.querySelector(`span[data-id="${CSS.escape(line.id)}"]`);
      if (!node) continue;
      const texts = [], walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      for (let text, from = 0; (text = walker.nextNode()); from += text.length) texts.push([text, from]);
      const point = (offset, end) => {
        const [text, from] = texts.findLast(([, start]) => end ? start < offset : start <= offset) ?? texts[0];
        return [text, Math.min(text.length, offset - from)];
      };
      for (const [from, to] of marksOf(node.textContent, opened.words)) {
        const range = document.createRange();
        range.setStart(...point(from, false)); range.setEnd(...point(to, true));
        ranges.push(range);
      }
    }
    if (ranges.length) CSS.highlights.set('found', new Highlight(...ranges)); else CSS.highlights.delete('found');
  }
  const redrawn = new MutationObserver(paint);
  function step(by, fresh = false) {
    const { places, owner } = opened;
    opened.place = (opened.place + by + places.length) % places.length;
    label();
    show(owner, places[opened.place].map(l => l.id), fresh);
  }
  function label() {
    const { places, place, query } = opened, text = places.length > 1 ? `Line ${place + 1} of ${places.length}` : '1 line';
    if (word.textContent !== query) word.textContent = query;
    if (position.textContent !== text) position.textContent = text;
    previous.hidden = next.hidden = places.length < 2;
  }
  /** The transcript's lines as just drawn: the first time, the opened result's first line comes into view; later, new lines count too. */
  function drawn(owner, list, fresh = true) {
    if (opened?.owner !== owner) return;
    const first = !opened.places, here = opened.places?.[opened.place]?.[0].id;
    const places = findPlaces(list, opened.words, opened.title);
    if (!places.length) { leave(); forget(); return; }
    opened.places = places;
    if (!first) {
      opened.place = Math.max(0, places.findIndex(place => place[0].id === here));
      label(); paint();
      return;
    }
    bar.hidden = false;
    redrawn.observe(box, { childList: true, subtree: true });
    step(0, fresh);
    paint();
    // From the keyboard, Return goes on to the next line.
    if (document.activeElement === document.body || document.activeElement?.id === 'meeting-button') (next.hidden ? byId('found-close') : next).focus();
  }
  /** The bar and its marks go. */
  function leave() {
    if (!opened) return;
    const shown = Boolean(opened.places), focused = bar.contains(document.activeElement);
    opened = null;
    redrawn.disconnect(); paint();
    if (focused) box.focus({ preventScroll: true });
    bar.hidden = true;
    if (shown) unmark();
  }
  const end = () => { if (opened) { leave(); forget(); } };
  next.onclick = () => step(1);
  previous.onclick = () => step(-1);
  byId('found-close').onclick = end;
  bar.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); end(); } });

  draw();
  return {
    lock, drawn, end,
    /** The meeting shown changed: only a result that was just opened goes with it. */
    moved(id) { if (opened?.owner !== id) end(); },
    menuOpened() { field.focus(); field.select(); if (field.value) void ask(); },
    /** Closed without a result: the next opening shows the ordinary menu. */
    menuClosed() { if (!opened && field.value) forget(); },
    /** A key in the menu; true when it is done with here. */
    key(event) {
      const typing = document.activeElement === field;
      if (event.isComposing) return true;
      if (event.key === 'Escape' || event.key === 'Tab') return false;
      if (rest.hidden) {
        if (event.key === 'Enter' && typing) {
          event.preventDefault();
          enter();
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const rows = openable();
          if (!typing) field.focus();
          if (rows.length) { mark(rows[Math.min(rows.length - 1, Math.max(0, rows.indexOf(at) + (event.key === 'ArrowUp' ? -1 : 1)))]); found.children[at].scrollIntoView({ block: 'nearest' }); }
        }
        return true;
      }
      if (typing) { if (event.key === 'Enter' && enough(typed())) enter(); return event.key !== 'ArrowDown' && event.key !== 'ArrowUp'; }
      // A letter typed while on an item of the menu begins a search.
      if (event.key.length === 1 && event.key !== ' ' && !event.metaKey && !event.ctrlKey && !event.altKey) { field.focus(); return true; }
      return false;
    },
  };
}
