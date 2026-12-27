'use strict';
// The desktop hare, seen from HearAlong: what it shows (rules, unit-tested), its program, and the line to it. The hare is a small
// native program of its own (launcher/hare-main.swift), so it can stay on the desktop while HearAlong is closed.
const { spawn, execFile } = require('node:child_process');
const { accessSync, constants, mkdirSync, statSync, existsSync, openSync, closeSync } = require('node:fs');
const { connect } = require('node:net');
const { join, delimiter } = require('node:path');
const { promisify } = require('node:util');

/** Each says what to do, then what is going on. */
const NOTES = {
  mic: 'Check the microphone. Quiet for 1 min.', call: 'Check the call. Quiet for 1 min.',
  'call-ended': 'Check the call. Now the microphone only.', saving: 'Keep HearAlong open. Still saving.',
};
/** Other work that goes on after the window is closed. */
const WORK = { transcription: 'Transcribing…', recording: 'Saving…', notes: 'Writing notes…', plans: 'Making plans…', actions: 'Writing answers…',
  memory: 'Updating memory…', board: 'Reading the meeting…', corrections: 'Correcting names…', glossary: 'Building the glossary…', import: 'Importing audio…', download: 'Downloading…', replay: 'Replaying…' };
const IDLE = Object.freeze({ mode: 'idle' });

/**
 * What the hare shows next. `was`: what it shows; `live`: the engine's reply (/api/live/window); `front`: HearAlong's own window is
 * in front, where the user already sees all this, so nothing opens by itself. `waiting`: the meeting whose notes were asked for and
 * start once its last words are in. `warn`: the note opens by itself, once; a quiet call is only a note while the user talks. Modes
 * that only the user ends (saved, ready, a problem) stay until they do. `activity`: the page has written the reason of a problem in
 * its Activity list only, so it is said also while the page is in front, and Open leads there. `late`: Stop has taken longer than
 * the page and the call wait for their last sound.
 */
function hareState(was, live, { front = false, waiting = null, late = false, now = Date.now() } = {}) {
  const r = live.recording;
  if (r) {
    const seconds = was.mode === 'stopping' ? was.seconds : Math.max(0, Math.round((now - r.since) / 1000));
    return { mode: r.stopping || (was.mode === 'stopping' && was.session === live.session) ? 'stopping' : 'rec', since: Math.round(r.since), seconds, session: live.session, meeting: live.meetingId,
      talking: r.talking, quiet: r.quiet, note: NOTES[r.note] ?? null, warn: r.quiet || r.note === 'call-ended' || r.note === 'saving', calm: front };
  }
  if (was.mode === 'preparing') return was;
  const ending = was.mode === 'rec' || was.mode === 'stopping';
  if (ending && live.saving && !live.unsaved && !late) return { ...was, mode: 'stopping' };
  if ((ending && live.saving) || ((ending || was.mode === 'stopped') && live.unsaved)) return { mode: 'problem', meeting: was.meeting, note: 'Check the recording in HearAlong', brief: true, activity: true };
  if (ending) return front ? IDLE : { mode: 'stopped', seconds: was.seconds, notes: Boolean(live.canWriteNotes), meeting: was.meeting };
  if (was.activity) return was; // only a new recording comes before it, not another meeting's notes
  const writing = waiting ?? live.writing;
  if (writing) return { mode: 'notes', meeting: writing, note: WORK.notes, calm: front };
  if (was.mode === 'notes' && was.meeting && live.meeting?.id === was.meeting) {
    if (live.meeting.notes === 'running') return was;
    if (front || live.meeting.notes === null) return IDLE;
    return live.meeting.notes === 'written' ? { mode: 'ready', meeting: was.meeting } : { mode: 'problem', meeting: was.meeting, note: 'Write the notes in HearAlong' };
  }
  if (was.mode === 'notes' && was.meeting) return was; // the reply is about another meeting: ask again
  if (front) return IDLE;
  if (['stopped', 'ready', 'problem'].includes(was.mode)) return was;
  return live.work?.working && !live.work.pageOpen ? { mode: 'work', note: WORK[live.work.kind] ?? 'Working…', calm: true } : IDLE;
}
/** Whether the hare already shows this: the clock runs in the hare itself, so only a real jump of its start counts. */
function sameState(a, b) {
  if (a.mode !== b.mode || Math.abs((a.since ?? 0) - (b.since ?? 0)) > 1500) return false;
  return ['note', 'talking', 'quiet', 'warn', 'meeting', 'notes', 'calm'].every(k => (a[k] ?? null) === (b[k] ?? null)) && (a.mode === 'rec' || a.mode === 'stopping' || a.seconds === b.seconds);
}
/** How long until the engine is asked again: often only while there is something to follow. */
function pollDelay(mode, miniShown) { return miniShown || ['rec', 'stopping', 'preparing'].includes(mode) ? 500 : ['idle', 'ready', 'problem'].includes(mode) ? 2000 : 1000; }
/** A window made only for a recording started from the hare goes once nothing needs it; the engine then ends by itself. `brief`: a
 * recording that did not start, or could not be saved to its end: its page says why. */
function windowDone(state) { return !['preparing', 'rec', 'stopping', 'stopped'].includes(state.mode) && !state.brief; }
/** The call recorded with the microphone now, however it was begun, so that Continue goes on with the same: the engine's, or else the
 * one the hare asked for (`wanted`), which may only play sound later. `last`: what was known until now. */
function callNow(last, live, wanted) {
  if (!live.recording) return last;
  const same = last?.session === live.session;
  return { session: live.session, meeting: live.meetingId, call: live.recording.call ?? (same ? last.call : wanted) ?? null };
}
/** Whether what the hare asks for shows HearAlong's window. */
function opensWindow(wish) { return wish?.do === 'open'; }
/** The mini view above the hare: `place` is in the Mac's own coordinates, which count up from the main screen's lower edge. */
function abovePlace(place, main, size) {
  const s = place?.screen;
  if (!s || ![s.x, s.y, s.width, s.height, place.middle, place.above].every(Number.isFinite)) return null;
  const x = Math.round(Math.max(s.x + 12, Math.min(s.x + s.width - 12 - size.width, place.middle - size.width / 2)));
  return { x, y: Math.round(main.height - (s.y + place.above) - size.height) };
}
/** Whether a window is where it was put, though perhaps at another size: pulling an edge leaves the opposite one in place. */
const notMoved = (was, now) => (was.x === now.x || was.x + was.width === now.x + now.width) && (was.y === now.y || was.y + was.height === now.y + now.height);

const SOURCES = ['HareDrawing.swift', 'HareView.swift', 'HareBox.swift', 'HareLink.swift', 'hare-main.swift'];
const SWIFT = ['-parse-as-library', '-O', '-target', 'arm64-apple-macosx26.0'];
async function hareBinary(config, log, env = process.env) {
  if (config.packaged || config.testing) return config.hareBinary;
  const compiler = (env.PATH || '').split(delimiter).map(dir => join(dir, 'swiftc')).find(path => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } });
  if (!compiler) { log('Desktop hare unavailable: swiftc not found.'); return null; }
  const sources = SOURCES.map(file => join(config.root, 'launcher', file)), directory = join(__dirname, '.build'), binary = join(directory, 'hearalong-hare');
  try {
    mkdirSync(directory, { recursive: true });
    if (!existsSync(binary) || sources.some(file => statSync(file).mtimeMs > statSync(binary).mtimeMs)) {
      await promisify(execFile)(compiler, [...SWIFT, '-module-cache-path', join(directory, 'swift'), '-o', binary, ...sources], { timeout: 120000 });
    }
    return binary;
  } catch (error) { log(`Desktop hare unavailable: ${error.message}`); return null; }
}
/** Starts it on its own: it outlives HearAlong. A second one leaves by itself. */
function spawnHare(binary, config, version, log) {
  let fd;
  try {
    fd = openSync(config.log, 'a', 0o600);
    const child = spawn(binary, ['--socket', config.hareSocket, '--settings', config.hareSettings, '--version', version, ...config.hareOpens], { detached: true, stdio: ['ignore', fd, fd] });
    child.once('error', error => log(`The desktop hare did not start: ${error.message}`)); child.unref();
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** The line to the hare: one JSON object per line. `greeting` is its first word: version, settings, what it wants, what it still shows. */
class HareLine {
  constructor(socket) { this.socket = socket; this.rest = ''; this.closed = false; this.onMessage = () => {}; this.onClose = () => {}; this.early = []; }
  static open(path, version, wait = 1000) {
    return new Promise(resolve => {
      const socket = connect(path), line = new HareLine(socket);
      const none = () => { clearTimeout(timer); line.closed = true; socket.destroy(); resolve(null); };
      const timer = setTimeout(none, wait);
      socket.setEncoding('utf8'); socket.on('error', () => {});
      socket.once('close', () => { if (!line.greeting) none(); else if (!line.closed) { line.closed = true; line.onClose(); } });
      socket.once('connect', () => line.send({ hello: version }));
      socket.on('data', part => {
        line.rest += part; const lines = line.rest.split('\n'); line.rest = lines.pop();
        for (const text of lines) {
          let message; try { message = JSON.parse(text); } catch { continue; }
          if (!line.greeting) { if (!('version' in message)) continue; clearTimeout(timer); line.greeting = message; resolve(line); } else if (line.listening) line.onMessage(message); else line.early.push(message);
        }
      });
    });
  }
  /** Nothing said between the greeting and now is lost. */
  listen(onMessage, onClose) { this.onMessage = onMessage; this.onClose = onClose; this.listening = true; for (const m of this.early.splice(0)) onMessage(m); if (this.closed) onClose(); }
  send(message) { if (!this.closed) this.socket.write(JSON.stringify(message) + '\n'); }
  /** Asks this hare to leave (an older version, or HearAlong quits) and waits until it has. */
  quit(wait = 3000) {
    if (this.closed) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.closed = true; this.socket.destroy(); resolve(); }, timer = setTimeout(done, wait);
      this.onClose = () => {}; this.socket.once('close', done); this.send({ quit: true });
    });
  }
  close() { this.onClose = () => {}; this.closed = true; this.socket.destroy(); }
}
module.exports = { hareState, sameState, pollDelay, windowDone, opensWindow, callNow, abovePlace, notMoved, hareBinary, spawnHare, HareLine, IDLE, HARE_SOURCES: SOURCES, HARE_SWIFT: SWIFT };
