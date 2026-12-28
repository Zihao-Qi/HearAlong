// "Search all meetings" in the meeting menu: the results take the menu's place while there are words in the field. A result opens
// its meeting at the first line, with a bar over the transcript that steps through the others.
import { cut, enough, findPlaces, marksOf, neededWords, wordsOf } from '/search.js';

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
 * `open(meeting)`: shows a meeting and closes the menu. `show(owner, ids, first)`: marks lines and brings them into view, at once the
 * first time (the bar has just taken some of the transcript's height, which would stop a smooth scroll). `unmark()`: takes that mark away. `transcript()`: the lines shown now, `{ owner, lines }`.
 */
export function createMeetingSearch({ request, current, locked, when, open, show, unmark, transcript }) {
  const menu = byId('meeting-menu'), field = byId('meeting-search'), clear = byId('meeting-search-clear'), found = byId('meeting-found');
  const hint = byId('meeting-search-hint'), count = byId('meeting-search-count'), rest = byId('meeting-actions');
  const bar = byId('found-bar'), word = byId('found-word'), position = byId('found-position'), next = byId('found-next'), previous = byId('found-previous');
  const box = byId('transcript');
  let results = null, at = -1, failed = false; // the menu's rows, and the one the arrows are on
  let answered = ''; // the query the rows are for: what is typed goes ahead of it for a moment
  let asked = 0, timer, asking, returned = false; // returned: Return was pressed before the rows came
  let opened = null; // { owner, title, words, query, place, places, needed, waited }: the opened result; places come with its lines
  const typed = () => wordsOf(field.value), query = () => field.value.trim();
  const ready = () => results !== null && answered === query();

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
    lock();
  }
  const canOpen = meeting => !locked() || meeting.id === current();
  /** While recording, the other meetings can be read here (the arrows go to them too) but not opened. */
  function lock() {
    const words = typed();
    let waiting = false;
    results?.forEach((meeting, i) => {
      const row = found.children[i];
      if (!row) return;
      const shut = !canOpen(meeting);
      row.setAttribute('aria-disabled', String(shut));
      waiting ||= shut;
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
    // For a screen reader, in an element that is always there: one that has just appeared is not read out.
    const rows = found.hidden ? 0 : results.length, said = [...(rows ? [`${rows} meeting${rows === 1 ? '' : 's'}`] : []), ...lines].join('. ');
    if (count.textContent !== said) count.textContent = said;
    mark(at);
  }
  function mark(i) {
    at = found.children[i] ? i : -1;
    [...found.children].forEach((row, n) => { row.classList.toggle('on', n === at); row.setAttribute('aria-selected', String(n === at)); });
    if (at < 0) field.removeAttribute('aria-activedescendant'); else field.setAttribute('aria-activedescendant', `meeting-found-${at}`);
  }
  async function ask() {
    clearTimeout(timer);
    asking?.abort();
    const wanted = query(), turn = ++asked;
    if (!enough(typed())) { results = null; answered = ''; failed = false; draw(); return; }
    asking = new AbortController();
    let answer = null;
    try { answer = (await request(`/api/search?q=${encodeURIComponent(wanted)}`, { signal: asking.signal })).meetings; }
    catch { /* the hint says how to go on */ }
    if (turn !== asked) return; // more was typed meanwhile
    // The same words again (the menu was opened again): the marked row stays marked. Other words: none is yet.
    const chosen = ready() ? results[at]?.id : undefined;
    results = answer; failed = !answer; answered = wanted; at = -1;
    draw();
    if (returned) { returned = false; openFirst(); } else if (chosen) reach(results?.findIndex(m => m.id === chosen) ?? -1);
  }
  function reach(i) {
    mark(i);
    found.children[at]?.scrollIntoView({ block: 'nearest' });
  }
  function forget() {
    clearTimeout(timer); asking?.abort(); asked++;
    field.value = answered = ''; results = null; failed = returned = false; at = -1;
    draw();
  }
  function openFirst() {
    const meeting = results?.[at] ?? results?.find(canOpen);
    if (meeting) choose(meeting);
  }
  function enter() {
    if (ready()) openFirst(); else { returned = true; void ask(); }
  }
  function choose(meeting) {
    if (!canOpen(meeting)) return;
    clearTimeout(timer); asking?.abort(); asked++; returned = false;
    leave();
    if (meeting.line) {
      field.value = answered;
      opened = { owner: meeting.id, title: meeting.title, words: wordsOf(answered), query: answered, place: 0, places: null, waited: 0 };
    } else forget(); // only its title has the words: there is nothing to step through
    open(meeting);
    const shown = transcript();
    if (opened && shown?.owner === opened.owner) drawn(shown.owner, shown.lines);
  }
  field.addEventListener('input', () => {
    leave(); // another word is another search
    returned = false; mark(-1); menu.scrollTop = 0;
    clearTimeout(timer); asking?.abort(); asked++; // an answer for the words before comes too late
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
      // Several, where more than one person said a part of the line.
      for (const node of box.querySelectorAll(`span[data-id="${CSS.escape(line.id)}"]`)) {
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
    }
    if (ranges.length) CSS.highlights.set('found', new Highlight(...ranges)); else CSS.highlights.delete('found');
  }
  const redrawn = new MutationObserver(paint);
  function step(by, first = false) {
    const { places, owner } = opened;
    opened.place = (opened.place + by + places.length) % places.length;
    label();
    show(owner, places[opened.place].map(l => l.id), first);
  }
  function label() {
    const { places, place, query } = opened, text = places.length > 1 ? `Line ${place + 1} of ${places.length}` : '1 line';
    if (word.textContent !== query) word.textContent = query;
    if (position.textContent !== text) position.textContent = text;
    previous.hidden = next.hidden = places.length < 2;
  }
  /** The transcript's lines as just drawn: the first time, the opened result's first line comes into view; later, new lines count too. */
  function drawn(owner, list) {
    if (opened?.owner !== owner) return;
    const first = !opened.places, here = opened.places?.[opened.place]?.[0].id;
    // Which words the lines need is settled when the meeting opens, so that what is said later adds lines and takes none away.
    const needed = opened.needed ?? neededWords(list, opened.words, opened.title), places = findPlaces(list, needed);
    if (!places.length) {
      // The search can be a moment ahead of the lines shown here (a recording or a replay goes on): it waits for the next ones.
      if (first && opened.waited++ < 3) return;
      leave(); forget(); return;
    }
    Object.assign(opened, { places, needed });
    if (!first) {
      const same = places.findIndex(place => place[0].id === here);
      opened.place = same < 0 ? Math.min(opened.place, places.length - 1) : same;
      label(); paint();
      return;
    }
    bar.hidden = false;
    redrawn.observe(box, { childList: true, subtree: true });
    step(0, true);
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
    menuOpened() {
      field.focus(); field.select();
      if (!opened) return;
      reach(results?.findIndex(m => m.id === opened.owner) ?? -1);
      void ask(); // there may be more by now
    },
    /** Closed without a result: the next opening shows the ordinary menu. */
    menuClosed() { if (!opened && field.value) forget(); },
    /** A key in the menu; true when it is done with here. */
    key(event) {
      const typing = document.activeElement === field;
      if (event.isComposing) return true;
      if (event.key === 'Escape' || event.key === 'Tab') return false;
      const arrow = event.key === 'ArrowDown' || event.key === 'ArrowUp';
      // A letter typed while on a row or an item of the menu goes into the field.
      if (!typing && event.key.length === 1 && event.key !== ' ' && !event.metaKey && !event.ctrlKey && !event.altKey) { field.focus(); return true; }
      if (!typed().length) return typing && !arrow; // the ordinary menu
      // From the first letter the keys are the search's, also while the ordinary menu still shows and the rows are on their way.
      if (event.key === 'Enter' && typing) { event.preventDefault(); if (enough(typed())) enter(); }
      if (arrow) {
        event.preventDefault();
        field.focus();
        if (ready()) reach(Math.min(results.length - 1, Math.max(0, at + (event.key === 'ArrowUp' ? -1 : 1))));
      }
      return true;
    },
  };
}
