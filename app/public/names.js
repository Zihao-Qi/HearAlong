// Names in the transcript of a meeting in a room: the box at a name, "Said by…" for selected words, Undo, and the list of
// voices under "After the meeting". Who said what is kept by the server (src/voice-names.ts); a line and its words never change here.
import { partsOf } from '/live-shared.js';
import { transcriptRows } from '/transcript-view.js';

const PLAY = 'M4 2.5l7 4.5-7 4.5z', STOP = 'M3.5 3.5h7v7h-7z';
const low = text => text.trim().toLocaleLowerCase();
export const nameOf = person => person.name ?? `Speaker ${person.letter}`;
const shorten = (text, most) => text.length <= most ? text : `${text.slice(0, text.lastIndexOf(' ', most) > 0 ? text.lastIndexOf(' ', most) : most).replace(/[\s,.;:]+$/, '')}…`;
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

/**
 * `owner`: the meeting shown; `snapshot`: its transcript as last fetched; `refresh`: fetches it again; `post`: to the server;
 * `audible`: whether its sound can be played now; `quiet`: stops the app's own player; `jump`: shows a line; `changed`: the list
 * or its row under "After the meeting" is to be drawn again.
 */
export function createNames({ box, pane, view, owner, snapshot, refresh, get, post, audible, quiet, jump, changed }) {
  const voices = () => snapshot()?.voices ?? null;
  const people = () => voices()?.people ?? [];
  const person = id => people().find(p => p.id === id);
  const parts = () => (snapshot()?.segments ?? []).filter(l => l.who).flatMap(partsOf).filter(p => p.speaker);
  /** The people heard in the transcript, in the order they were first heard. */
  const heard = () => { const here = new Set(parts().map(p => p.speaker)); return people().filter(p => here.has(p.id)); };
  const path = id => `/api/meetings/${id}/names`;
  /** Parts of lines: `from`, `to` where they stand on screen; `first`, `end` their words, which stay the same when the text is corrected. */
  const wholeLines = segments => segments.map(s => ({ line: s.id, from: s.from, to: s.from + s.text.length, first: s.first, end: s.end }));
  const said = chosen => chosen.map(({ line, from, to, first, end, revision }) => first === undefined ? { line, from, to, revision } : { line, first, end });
  let earlier = [];
  const learn = async id => { try { const known = await get(path(id)); if (id === owner()) earlier = known.earlier; } catch { /* no suggestions */ } };
  /** From earlier meetings, and not in this one yet. A name that is already here is offered once it is typed. */
  function offers(who, typed) {
    const q = low(typed), here = heard().filter(p => p.id !== who && p.name).map(p => p.name), used = new Set(here.map(low));
    if (q && low(person(who)?.name ?? '') === q) return [];
    return [...here.filter(n => q && low(n).startsWith(q)).map(name => ({ name, note: 'same person' })),
      ...earlier.filter(n => !used.has(low(n)) && low(n).startsWith(q)).map(name => ({ name, note: '' }))].slice(0, 3);
  }
  const times = n => `${n} ${n === 1 ? 'part' : 'parts'}`;
  const count = who => transcriptRows(snapshot()).filter(r => r.person?.id === who).length;

  // ---------- Sound: exactly these words ----------
  let sound = null; // { audio, button, frame }
  function silence() {
    if (!sound) return;
    const { audio, button, frame } = sound;
    sound = null; cancelAnimationFrame(frame); audio.pause(); audio.removeAttribute('src'); audio.load();
    face(button, false);
  }
  function face(button, playing) {
    const label = playing ? 'Stop' : button.dataset.says;
    button.innerHTML = `<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="${playing ? STOP : PLAY}" fill="currentColor"/></svg>`; // constant
    button.setAttribute('aria-label', label); button.title = label;
  }
  function playButton(says, which) {
    const button = el('button', 'nm-play'); button.dataset.says = says; face(button, false);
    button.onmousedown = event => event.preventDefault(); // the name being typed keeps the cursor
    button.onclick = () => { if (sound?.button === button) silence(); else void play(button, which()); };
    return button;
  }
  async function play(button, chosen) {
    silence(); quiet();
    const id = owner(), audio = new Audio(), mine = sound = { audio, button, frame: 0 };
    face(button, true);
    const stop = () => { if (sound === mine) silence(); };
    try {
      const { words } = await post(path(id), { action: 'words', parts: said(chosen) });
      const pieces = [];
      for (const { startMs, endMs } of words) { const last = pieces.at(-1); if (last && startMs - last.endMs < 400 && startMs >= last.startMs) last.endMs = Math.max(last.endMs, endMs); else pieces.push({ startMs, endMs }); }
      if (sound !== mine || !pieces.length) { stop(); return; }
      let at = 0;
      const begin = () => { audio.currentTime = pieces[at].startMs / 1000; };
      const watch = () => {
        if (sound !== mine) return;
        if (audio.currentTime * 1000 >= pieces[at].endMs) { if (++at < pieces.length) begin(); else { stop(); return; } }
        mine.frame = requestAnimationFrame(watch);
      };
      audio.onerror = audio.onended = stop;
      audio.onloadedmetadata = () => { if (sound !== mine) return; begin(); audio.play().then(watch, stop); };
      audio.src = `/api/meetings/${id}/audio`;
    } catch { stop(); }
  }

  // ---------- The message after a change, with Undo ----------
  const toast = el('div', 'nm-toast'); toast.hidden = true; toast.setAttribute('role', 'status');
  let toastTimer;
  function say(text, undo) {
    clearTimeout(toastTimer);
    toast.replaceChildren(el('span', '', text));
    if (undo) { const back = el('button', '', 'Undo'); back.onclick = () => void takeBack(); toast.append(back); }
    // Where the user is: beside the list, when the transcript is on another tab.
    (pane.offsetParent ? pane : document.querySelector('.board-pane') ?? pane).append(toast);
    toast.hidden = false; toastTimer = setTimeout(() => { toast.hidden = true; }, undo ? 10_000 : 2200);
  }
  pane.append(toast);
  /** Sends a change, shows it, and says so. Null when it could not be made; the message then says why. */
  async function change(body, message) {
    const id = owner();
    try {
      const result = await post(path(id), body);
      if (id !== owner()) return null;
      await refresh();
      if (id !== owner()) return null;
      if (message) say(message(result), result.changed);
      drawList(); changed();
      return result;
    } catch (error) { if (id === owner()) say(error.message, false); return null; }
  }
  let undoing = false;
  async function takeBack() {
    if (undoing) return;
    undoing = true;
    const id = owner();
    try { await closePop(false); if (id === owner() && (await change({ action: 'undo' }))?.undone) say('Undone', false); } finally { undoing = false; }
    if (document.activeElement === document.body) box.focus({ preventScroll: true });
  }
  const naming = new Map(); // on its way: a second Enter or click is the same request
  function setName(who, name, join) {
    const key = JSON.stringify([owner(), who, name]);
    if (!naming.has(key)) naming.set(key, change({ action: 'name', who, name, join }, result => {
      const now = person(result.who);
      return now?.name ? `${now.name}, on ${times(count(now.id))}` : `${now ? nameOf(now) : 'Speaker'} again`;
    }).finally(() => naming.delete(key)));
    return naming.get(key);
  }

  // ---------- The box at a name, or at selected words ----------
  let pop = null; // { node, view, who, parts, words, key, input, made, sending: its change on the way }
  const rowNode = key => [...box.children].find(n => n.dataset.key === key) ?? null;
  const nodesOf = () => pop.words ? [] : [rowNode(pop.key)].filter(Boolean);
  const dirty = () => Boolean(pop?.input) && pop.input.value.trim().replace(/\s+/g, ' ') !== (person(pop.who)?.name ?? '');
  /** A character of a line as it is on screen. */
  function point(id, offset) {
    const nodes = [...box.querySelectorAll(`[data-id="${CSS.escape(id)}"]`)], node = nodes.findLast(n => Number(n.dataset.from ?? 0) <= offset) ?? nodes[0];
    if (!node) return null;
    let left = offset - Number(node.dataset.from ?? 0), text, last = null;
    for (const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT); (text = walker.nextNode()); left -= text.length) { if (left <= text.length) return [text, Math.max(0, left)]; last = text; }
    return last && [last, last.length];
  }
  function rangeOf(chosen) {
    const range = document.createRange(), from = point(chosen[0].line, chosen[0].from), to = point(chosen.at(-1).line, chosen.at(-1).to - 1);
    if (!from || !to) return null;
    range.setStart(...from); range.setEnd(to[0], Math.min(to[0].length, to[1] + 1));
    return range;
  }
  function mark() {
    for (const node of box.querySelectorAll('.para.part')) node.classList.remove('part');
    for (const node of box.querySelectorAll('.nm.on')) node.classList.remove('on');
    if (typeof Highlight === 'function') CSS.highlights.delete('said');
    if (!pop) return;
    if (pop.words) { const range = rangeOf(pop.parts); if (range && typeof Highlight === 'function') CSS.highlights.set('said', new Highlight(range)); return; }
    if (pop.view === 'part') nodesOf()[0]?.classList.add('part');
    for (const node of box.children) if (pop.view === 'who' ? node.dataset.person === pop.who : node.dataset.key === pop.key) node.querySelector('.nm')?.classList.add('on');
  }
  /** Below the words, or above them where the pane ends: never on them, unless they fill the pane. */
  function place(settle = false) {
    if (!pop) return;
    const room = box.getBoundingClientRect(), outer = pane.getBoundingClientRect(), foot = toast.hidden ? 12 : 80;
    if (!box.offsetParent) { void closePop(true); return; }
    const list = pop.node.querySelector('.nm-people'), kept = list?.scrollTop;
    pop.node.style.maxHeight = ''; const height = pop.node.offsetHeight;
    const spot = () => {
      const row = pop.words ? null : nodesOf()[0], name = row?.querySelector('.nm')?.getBoundingClientRect();
      const words = pop.words ? rangeOf(pop.parts)?.getBoundingClientRect() : row?.getBoundingClientRect();
      if (!words) return null;
      return { rect: name && words.height + height > room.height - 32 ? name : words, left: (name ?? words).left };
    };
    let at = spot();
    if (!at) { void closePop(true); return; }
    // The words first, all of them.
    if (settle && at.rect.bottom > room.bottom - foot) { box.scrollTop += Math.min(at.rect.bottom - room.bottom + foot, at.rect.top - room.top - 8); at = spot(); }
    const below = () => at.rect.bottom + 8 + height <= room.bottom - foot, above = () => at.rect.top - 8 - height >= room.top + 4;
    if (settle && !below() && !above()) {
      box.scrollTop += Math.min(at.rect.bottom + 8 + height - room.bottom + foot, at.rect.top - room.top - 8); at = spot();
    }
    // Neither side has room for all of it: the larger one, with fewer people in sight at a time.
    const under = room.bottom - foot - at.rect.bottom - 8, over = at.rect.top - 8 - room.top - 4;
    const down = below() || (!above() && under >= over), high = Math.min(height, Math.max(150, down ? under : over));
    if (high < height) pop.node.style.maxHeight = `${high}px`;
    if (list) { // opened with the one ticked in sight
      const now = settle && list.querySelector('[aria-current]');
      list.scrollTop = now ? now.offsetTop - list.offsetTop - (list.clientHeight - now.offsetHeight) / 2 : kept;
    }
    const top = down ? at.rect.bottom + 8 : at.rect.top - 8 - high;
    pop.node.style.left = `${Math.max(16, Math.min(at.left - outer.left - 10, outer.width - pop.node.offsetWidth - 16))}px`;
    pop.node.style.top = `${top - outer.top}px`;
    // Scrolled away with its words: closed, as it holds the transcript still; with a name begun in it, out of the way until they are back.
    const away = at.rect.bottom < room.top || at.rect.top > room.bottom;
    if (away && !dirty()) { void closePop(false); return; }
    pop.node.style.visibility = away ? 'hidden' : '';
  }
  function open(next) {
    silence(); toast.hidden = true;
    view.hold(true);
    if (!pop) {
      pop = { node: el('div', 'nm-pop') };
      pop.node.tabIndex = -1; pop.node.setAttribute('role', 'dialog');
      pane.append(pop.node);
    }
    Object.assign(pop, { input: null, made: null, sending: null }, next);
    draw(); mark(); place(true);
    if (!pop) return; // its words are no longer there
    if (pop.input) { pop.input.focus({ preventScroll: true }); pop.input.select(); } else pop.node.focus({ preventScroll: true });
  }
  const item = (text, action, className = '') => { const b = el('button', `menu-item ${className}`); b.append(el('span', '', text)); b.onclick = action; return b; };
  function draw() {
    const { node } = pop, who = person(pop.who);
    const title = pop.view === 'part' ? `Who said ${pop.words ? 'these words' : 'this part'}?` : who?.name ? `Rename ${who.name}` : `Who is ${who ? nameOf(who) : 'this'}?`;
    node.setAttribute('aria-label', title);
    const head = el('p', 'nm-head'); head.append(el('span', '', title));
    const row = el('div', 'nm-row');
    if (audible()) row.append(playButton(pop.words ? 'Listen to these words' : 'Listen to this part', () => pop.parts));
    if (pop.view === 'who') {
      head.append(el('em', '', times(count(pop.who))));
      const chips = el('div', 'nm-offers'), input = pop.input = field(chips, who?.name ?? '', 'Name', pop.who, value => void save(value), list => {
        chips.replaceChildren(...list.map(o => { const b = item(o.name, () => void save(o.name), o.at ? 'at' : ''); if (o.note) b.append(el('span', 'when', o.note)); return b; }));
        place();
      });
      const cell = el('div', 'nm-field'); cell.append(input); row.append(cell);
      node.replaceChildren(head, row, chips);
      if (!pop.made) node.append(el('div', 'menu-sep'), item('Someone else said this part…', () => open({ view: 'part' }), 'nm-other'));
      input.offer();
      return;
    }
    const text = pop.parts.map(p => snapshot().segments.find(l => l.id === p.line)?.text.slice(p.from, p.to) ?? '').join(' ').trim();
    row.append(el('span', 'nm-quote', `“${text}”`));
    const list = el('div', 'nm-people');
    for (const p of heard()) {
      const b = item(nameOf(p), () => void give(p.id), 'nm-person'); if (p.id === pop.who) b.setAttribute('aria-current', 'true');
      list.append(b);
    }
    node.replaceChildren(head, row, list, item('Someone else', () => void give(null), 'nm-new'));
    if (who && !pop.words) node.append(el('div', 'menu-sep'), item(`${who.name ? 'Rename' : 'Name'} ${nameOf(who)} everywhere…`, () => open({ view: 'who' }), 'nm-rename'));
  }
  /** A name to type, with names to pick from: arrows choose, Enter takes the chosen or the typed one. */
  let fields = 0;
  function field(chips, value, label, who, done, show) {
    const input = el('input'); input.type = 'text'; input.value = value; input.maxLength = 60; input.placeholder = label; input.autocomplete = 'off'; input.spellcheck = false;
    input.setAttribute('aria-label', label);
    chips.id = `nm-offers-${++fields}`; chips.setAttribute('role', 'listbox'); chips.setAttribute('aria-label', 'Names');
    for (const [key, of] of [['role', 'combobox'], ['aria-autocomplete', 'list'], ['aria-controls', chips.id]]) input.setAttribute(key, of);
    let at = -1, list = [];
    const again = () => {
      show(list.map((o, i) => ({ ...o, at: i === at })));
      [...chips.children].forEach((b, i) => { b.id = `${chips.id}-${i}`; b.setAttribute('role', 'option'); b.setAttribute('aria-selected', String(i === at)); });
      input.setAttribute('aria-expanded', String(list.length > 0));
      if (at < 0) input.removeAttribute('aria-activedescendant'); else input.setAttribute('aria-activedescendant', `${chips.id}-${at}`);
    };
    input.offer = () => { at = -1; list = offers(who, input.value); again(); };
    input.oninput = input.offer;
    input.onkeydown = event => {
      if (event.isComposing) return;
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && list.length) { event.preventDefault(); at = Math.max(-1, Math.min(list.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1))); again(); }
      else if (event.key === 'Enter') { event.preventDefault(); done(list[at]?.name ?? input.value); }
    };
    input.addEventListener('blur', () => { input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); });
    return input;
  }
  /** Closes the box. A name typed in it is kept, as in the list, unless Escape gave it up. */
  async function closePop(keep = true, focus = false) {
    if (!pop) return;
    if (pop.sending) { await pop.sending; return; }
    if (keep && dirty() && pop.input.value.trim()) { await save(pop.input.value, focus); return; }
    const { key, made, who } = pop;
    shut();
    if (made) { const now = person(who); if (now) say(`This part is now ${nameOf(now)}’s`, true); }
    if (focus) (rowNode(key)?.querySelector('.nm') ?? box).focus({ preventScroll: true });
  }
  function shut() { silence(); pop.node.remove(); pop = null; mark(); view.hold(false); }
  // One change at a time: another click while it is on its way waits for the same one.
  const save = (value, focus = true) => pop.sending ??= saving(value, focus);
  const give = who => pop.sending ??= giving(who);
  async function saving(value, focus) {
    const mine = pop, { who, made, parts: chosen, key } = pop;
    if (!value.trim() && made) { await closePop(false, focus); return; }
    if (value.trim().replace(/\s+/g, ' ') === (person(who)?.name ?? '')) { await closePop(false, focus); return; }
    pop.input.disabled = true;
    await setName(who, value, made);
    if (pop === mine) shut();
    if (made) reveal(chosen.at(-1));
    if (focus) (rowNode(key)?.querySelector('.nm') ?? box).focus({ preventScroll: true });
  }
  /** Only these words, or this part. */
  async function giving(who) {
    const mine = pop, { parts: chosen, words } = pop;
    if (who !== null && who === pop.who && !words) { await closePop(false, true); return; }
    const result = await change({ action: 'said', parts: said(chosen), who }, who === null ? null : () => `${words ? 'These words are' : 'This part is'} now ${nameOf(person(who))}’s`);
    if (pop !== mine) return;
    if (!result || who !== null) { shut(); reveal(chosen.at(-1)); box.focus({ preventScroll: true }); return; }
    // Someone new: the same box asks for the name, at the words as they stand now.
    view.hold(false); view.hold(true);
    const row = transcriptRows(snapshot()).find(r => r.person?.id === result.who);
    open({ view: 'who', who: result.who, parts: row ? wholeLines(row.segments) : chosen, key: row?.key, words: !row, made: result.step });
  }
  /** The corrected part and the start of the next one, above the message. */
  function reveal(last) {
    const node = rangeOf([last])?.endContainer.parentElement?.closest('.para');
    const over = node ? node.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom + 126 : 0;
    if (over > 0 && !view.following) box.scrollTop += over;
  }
  /** The name of a paragraph, as a button (transcript-view.js draws it). */
  function nameNode(row) {
    const button = el('button', `nm${row.person.name ? '' : ' new'}${row.starts ? '' : ' more'}`);
    button.append(el('span', '', nameOf(row.person))); button.title = nameOf(row.person); button.setAttribute('aria-haspopup', 'dialog');
    button.onclick = async () => {
      const last = row.segments.at(-1), same = pop && !pop.words && pop.key === row.key;
      if (pop) await closePop(true);
      if (same) return;
      // A name typed in the box before may have joined paragraphs: the one that holds these words now.
      const now = transcriptRows(snapshot()).find(r => r.key === row.key && r.person) ?? transcriptRows(snapshot()).find(r => r.person && r.segments.some(s => s.id === last.id && s.from <= last.from && last.from < s.from + Math.max(1, s.text.length)));
      if (!now || !rowNode(now.key)) return;
      void learn(owner()).then(() => pop?.input?.offer());
      open({ view: now.person.name ? 'part' : 'who', who: now.person.id, parts: wholeLines(now.segments), key: now.key, words: false });
    };
    return button;
  }
  /** What of a selection has someone who said it; null when some of it is still to be heard. */
  function chosenIn(range) {
    const lines = new Map((snapshot()?.segments ?? []).map(l => [l.id, l])), out = [];
    for (const node of box.querySelectorAll('[data-id]')) {
      if (!range.intersectsNode(node)) continue;
      const line = lines.get(node.dataset.id), base = Number(node.dataset.from ?? 0), length = node.textContent.trimEnd().length;
      const before = (container, offset) => { const r = document.createRange(); r.selectNodeContents(node); r.setEnd(container, offset); return r.toString().length; };
      const from = node.contains(range.startContainer) ? before(range.startContainer, range.startOffset) : 0;
      const to = Math.min(length, node.contains(range.endContainer) ? before(range.endContainer, range.endOffset) : length);
      if (to <= from || !node.textContent.slice(from, to).trim()) continue;
      if (!line?.who || partsOf(line).some(p => p.speaker === null && p.from < base + to && base + from < p.from + p.text.length)) return null;
      out.push({ line: line.id, from: base + from, to: base + to, revision: Number(node.dataset.revision) });
    }
    return out.length ? out : null;
  }
  async function saidBy(range) {
    const id = owner(), chosen = chosenIn(range);
    if (!chosen) return;
    // Whole words, as the server counts them: what is marked, heard and changed is the same.
    let words;
    try { ({ words } = await post(path(id), { action: 'words', parts: said(chosen) })); }
    catch (error) { if (id === owner()) { getSelection().removeAllRanges(); say(error.message, false); } return; } // corrected while it was selected: the new text comes now
    if (id !== owner() || !words.length) return;
    getSelection().removeAllRanges();
    const first = parts().find(p => p.id === words[0].line && p.from + p.text.length > words[0].from);
    open({ view: 'part', who: first?.speaker, parts: words.map(({ line, from, to, first, end }) => ({ line, from, to, first, end })), key: null, words: true });
  }

  // ---------- The list under "After the meeting" ----------
  const list = el('div', 'nm-list'), all = el('div', 'nm-all'), end = el('div', 'nm-end'), done = el('button', 'button small-button nm-done', 'Done');
  list.append(all, end); end.append(done); done.onclick = () => void finish();
  const entries = new Map(); // person → { node, input, quote, chips }
  let listOpen = false, reviewing = false;
  /** A part that lets one hear who it is: the first longer one. */
  const sample = who => parts().filter(p => p.speaker === who).sort((a, b) => Math.min(90, b.text.length) - Math.min(90, a.text.length))[0];
  const taste = p => { const dot = p.text.lastIndexOf('. ', 110) + 1; return [{ line: p.id, from: p.from, to: p.from + (p.text.length <= 110 ? p.text.length : dot || 90), revision: p.revision }]; };
  async function keepField(who, value) {
    const entry = entries.get(who), name = person(who)?.name ?? '';
    if (!entry) return;
    entry.value = undefined;
    if (value.trim().replace(/\s+/g, ' ') !== name) await setName(who, value);
  }
  function drawList() {
    if (!listOpen) return;
    const here = heard();
    for (const [id, entry] of entries) if (!here.some(p => p.id === id)) { entry.node.remove(); entries.delete(id); }
    here.forEach((p, i) => {
      let entry = entries.get(p.id);
      if (!entry) {
        const node = el('div', 'nm-one'); node.dataset.voice = p.id;
        const quote = el('button', 'nm-said'), row = el('div', 'nm-row'), cell = el('div', 'nm-field'), chips = el('div', 'nm-chips'); chips.hidden = true;
        const input = field(chips, '', `Speaker ${p.letter}`, p.id, value => void next(p.id, value), offered => {
          chips.hidden = !offered.length || document.activeElement !== input;
          chips.replaceChildren(...offered.map(o => {
            const b = el('button', `nm-chip${o.at ? ' at' : ''}`), face = el('span', '', o.name); b.tabIndex = -1;
            if (o.note) face.append(el('em', '', ` · ${o.note}`));
            b.append(face); b.onmousedown = event => event.preventDefault(); b.onclick = () => void next(p.id, o.name); return b;
          }));
        });
        entry = { node, input, quote, chips, play: playButton('Listen to this voice', () => taste(sample(p.id))) };
        const typed = input.oninput; input.oninput = () => { entry.value = input.value; typed(); };
        input.onfocus = () => { input.offer(); node.scrollIntoView({ block: 'nearest' }); };
        input.onblur = () => { chips.hidden = true; if (entry.value !== undefined) void keepField(p.id, input.value); };
        const keys = input.onkeydown; input.onkeydown = event => {
          if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); event.stopPropagation(); if (entry.value !== undefined) { entry.value = undefined; input.value = person(p.id)?.name ?? ''; input.offer(); } else toggle(false); return; }
          keys(event);
        };
        quote.onmousedown = event => event.preventDefault();
        quote.onclick = () => { const s = sample(p.id); if (s) jump(s.id); };
        cell.append(input); row.append(entry.play, cell); node.append(quote, row, chips); entries.set(p.id, entry);
      }
      const words = sample(p.id);
      entry.quote.textContent = words ? `“${shorten(words.text, 160)}”` : '';
      entry.play.hidden = !audible();
      if (entry.value === undefined && entry.input.value !== (p.name ?? '')) entry.input.value = p.name ?? '';
      if (all.children[i] !== entry.node) all.insertBefore(entry.node, all.children[i] ?? null);
    });
  }
  const goTo = who => entries.get(who)?.input.focus({ preventScroll: true });
  async function next(who, value) {
    const order = heard().map(p => p.id), at = order.indexOf(who);
    const entry = entries.get(who); if (entry) { entry.value = undefined; entry.input.value = value; }
    if (value.trim().replace(/\s+/g, ' ') !== (person(who)?.name ?? '')) await setName(who, value);
    if (!listOpen) return;
    const after = heard().map(p => p.id), rest = order.slice(at + 1).filter(id => after.includes(id));
    const to = reviewing ? rest[0] : [...rest, ...after].find(id => !person(id)?.name);
    if (to && to !== who) goTo(to); else if (!to) await finish();
  }
  function toggle(on = !listOpen) {
    if (listOpen === on) return;
    silence(); listOpen = on;
    if (on) {
      reviewing = heard().every(p => p.name); drawList(); changed();
      void learn(owner()).then(() => { if (document.activeElement?.closest?.('.nm-one')) document.activeElement.offer?.(); });
      goTo((heard().find(p => !p.name) ?? heard()[0])?.id);
    } else { const typed = [...entries].filter(([, e]) => e.value !== undefined); for (const [id, e] of typed) void keepField(id, e.value); changed(); document.querySelector('[data-step="names"] .checklist-label')?.focus(); }
  }
  async function finish() {
    const typed = [...entries].find(([, e]) => e.value !== undefined);
    if (typed) await keepField(typed[0], typed[1].value);
    await change({ action: 'reviewed' });
    toggle(false);
  }
  /** The row "Names": nothing to do, one button, or what it is doing. Null where no voices can be told apart. */
  function step() {
    const v = voices(), id = owner();
    if (!v) return null;
    const base = { id: 'names', label: 'Names', optional: true, open: listOpen };
    if (v.state === 'finding' || v.state === 'live') return { ...base, note: 'finding voices…' };
    if (v.state === 'new' || v.state === 'failed') return { ...base, button: 'Find voices', run: async () => { if (id === owner()) await change({ action: 'find' }); } };
    const here = heard();
    if (!here.length) return null;
    const labelled = { ...base, toggle: () => { if (id === owner()) toggle(); } };
    if (listOpen) return { ...labelled, list };
    if (v.reviewed || here.every(p => p.name)) return { ...labelled, note: 'done', done: true };
    return here.length === 1 ? { ...labelled, note: 'one voice', done: true } : { ...labelled, button: 'Add names', run: async () => { if (id === owner()) toggle(true); } };
  }

  document.addEventListener('pointerdown', event => { if (pop && !event.target.closest?.('.nm-pop, .nm, .nm-toast')) void closePop(true); });
  // Before anything else that Escape closes, wherever the cursor is.
  document.addEventListener('keydown', event => {
    if (!pop || event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault(); event.stopPropagation(); void closePop(false, true);
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key.toLowerCase() !== 'z' || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || !voices()?.undo || document.querySelector('dialog[open]')) return;
    const typing = event.target.closest?.('input, textarea, [contenteditable]'), ours = typing?.closest('.nm-pop, .nm-one');
    if (typing && (!ours || dirty() || [...entries.values()].some(e => e.value !== undefined))) return;
    event.preventDefault(); void takeBack();
  });
  box.addEventListener('scroll', () => place());
  new ResizeObserver(() => place()).observe(box);
  return {
    nameNode, step, saidBy, canSay: range => Boolean(voices()) && Boolean(chosenIn(range)),
    /** After each new transcript. */
    drawn: () => { drawList(); },
    /** Another meeting is shown, or the transcript is not. */
    leave() { if (pop) { pop.node.remove(); pop = null; mark(); } silence(); view.hold(false); listOpen = false; entries.clear(); all.replaceChildren(); toast.hidden = true; clearTimeout(toastTimer); },
    /** Something else is played, or a recording starts. */
    quiet: silence,
  };
}
