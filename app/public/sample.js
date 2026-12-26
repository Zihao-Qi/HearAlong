// The sample meeting ("Launch check-in"): what the page and the server both need to know about it, and the page's "Try it" card.
// The meeting itself is src/sample-meeting.ts: the server answers for it from there; it is never in the user's data.

export const SAMPLE_ID = '5a3b1e00-0000-4000-8000-000000000000';
/** The line the ready-made Answer, Compute and Find source are about, and the words "Show me" selects in it. */
export const SAMPLE_NUMBERS_LINE = `${SAMPLE_ID.slice(0, -2)}05:0`;
export const SAMPLE_TRY_WORDS = '340, and the plan says 500';
/** The note "Show me" clicks: "Move the review one week earlier." */
export const SAMPLE_TRY_NOTE = 'Move the review one week earlier.';

/** What a selection in the sample can be asked: Explain everywhere, the others where an answer is ready. */
export function sampleActions(segmentIds, text) {
  return segmentIds.includes(SAMPLE_NUMBERS_LINE) && /340|500/.test(text) ? ['explain', 'answer', 'compute', 'findSource'] : ['explain'];
}

const STEPS = [['note', 'Click a note to see where it was said'], ['words', 'Select words to ask about them']];
/**
 * The "Try it" card, where a meeting of the user's own has its after-meeting checklist. Drawn only when it changes, so a poll
 * never takes the focus from it. `state` ({note, words, folded}) belongs to the page, which keeps it; `run(step, byKeyboard)`
 * shows a step.
 */
export function renderTryIt(box, state, { run, fold }) {
  const all = STEPS.every(([step]) => state[step]);
  const folded = all && Boolean(state.folded);
  const signature = JSON.stringify(['try-it', state.note, state.words, folded]);
  if (box.dataset.signature === signature) return;
  const focus = box.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
  const make = (tag, className, text) => Object.assign(document.createElement(tag), { className, textContent: text ?? '' });
  const button = (className, text, key, onclick) => {
    const b = Object.assign(make('button', className, text), { type: 'button', onclick });
    b.dataset.focus = key;
    return b;
  };
  box.dataset.signature = signature;
  box.classList.toggle('folded', folded);
  if (folded) {
    const open = button('link-button checklist-folded', 'Try it · all done ›', 'try-fold', () => fold(false));
    open.setAttribute('aria-expanded', 'false');
    box.replaceChildren(open);
  } else {
    const head = make('div', 'checklist-head');
    head.append(make('h3', 'checklist-title', 'Try it'));
    if (all) {
      const close = button('link-button', 'Fold', 'try-fold', () => fold(true));
      close.setAttribute('aria-expanded', 'true');
      head.append(close);
    }
    box.replaceChildren(head, make('p', 'muted small try-about', 'A made-up meeting to look around in.'), ...STEPS.map(([step, label]) => {
      const row = make('div', 'checklist-row');
      row.append(button('checklist-label', label, `try:${step}`, event => run(step, event.detail === 0)));
      if (state[step]) row.append(make('span', 'muted small checklist-note', 'done'));
      else {
        const show = button('button small-button', 'Show me', `show:${step}`, event => run(step, event.detail === 0));
        show.setAttribute('aria-label', `Show me: ${label}`);
        row.append(show);
      }
      return row;
    }));
  }
  if (!focus) return;
  // "Show me" gives way to "done": the focus goes to its row's text. "Fold" and its folded line are one control.
  (box.querySelector(`[data-focus="${focus}"]`) ?? box.querySelector(`[data-focus="${focus.replace('show:', 'try:')}"]`))?.focus({ preventScroll: true });
}
