import { SetupUI, setupRequest } from '/setup-ui.js';
import { startPageSession, endPageSession } from '/page-session.js';

startPageSession();

if (!window.hearalong?.desktop) navigator.serviceWorker?.register('/sw.js').catch(() => {});
const open = document.getElementById('open-app'), error = document.getElementById('setup-error');
const showError = e => {
  error.hidden = !e;
  error.textContent = e?.message.replace(/'/g, '’') ?? '';
};
const ui = new SetupUI(document.getElementById('setup-rows'), {
  onStatus(status) {
    const speech = status.rows.find(r => r.id === 'speech');
    open.disabled = speech.state !== 'ready' || !!speech.pending;
  },
  onError: showError,
});
open.onclick = async () => {
  open.disabled = true;
  try {
    await setupRequest('/api/setup/seen', 'POST'); ui.stop({ dispose: true });
    await endPageSession(); location.assign('/');
  } catch (e) { startPageSession(); await ui.start(); showError(e); }
};
// A made-up meeting to look around in while the speech model downloads. Setup is not finished by it: that button stays the way on.
const sample = document.getElementById('see-sample');
sample.onclick = async () => {
  sample.disabled = true;
  try {
    const { id } = await setupRequest('/api/sample', 'POST'); ui.stop({ dispose: true });
    try { localStorage.setItem('meeting-id', id); } catch { /* the app then opens on its newest meeting */ }
    await endPageSession(); location.assign('/');
  } catch (e) { sample.disabled = false; startPageSession(); await ui.start(); showError(e); }
};
window.addEventListener('pagehide', () => ui.stop({ dispose: true }));
window.addEventListener('pageshow', () => { if (!ui.active) void ui.start(); });
void ui.start();
