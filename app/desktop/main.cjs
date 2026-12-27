'use strict';
const { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, shell, systemPreferences, powerSaveBlocker, dialog, screen, session } = require('electron');
const { readFileSync, writeFileSync, statSync } = require('node:fs');
const { join } = require('node:path');
const { fileURLToPath } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const { locations } = require('./locations.cjs');
const { captureBinary, startCapture } = require('./capture.cjs');
const { backgroundLabel, backgroundVisible, backgroundQuitText, miniVisible, serverExit, permissionAllowed, navigation } = require('./policy.cjs');
const { hareState, sameState, pollDelay, windowDone, callNow, opensWindow, abovePlace, notMoved, hareBinary, spawnHare, HareLine, IDLE } = require('./hare.cjs');
const { logger, logTail, availablePort, quitOtherCopy, startServer, ServerSession } = require('./server.cjs');

let config;
try { config = locations(process.env, app.isPackaged); }
catch (error) { app.whenReady().then(() => { dialog.showErrorBox('HearAlong could not run', error.message); app.exit(1); }); }
if (config) launch();
function launch() {
  app.setName('HearAlong');
  app.setPath('userData', config.userData);
  if (config.testing) {
    // Never accept Chromium test switches from environment in a packaged app.
    app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  }
  if (!app.requestSingleInstanceLock()) { app.exit(0); return; }
  const log = logger(config);
  const api = new ServerSession(config.origin);
  let main, mini, server, capture, tray, blocker, timer, pollBusy = false, live, background;
  let quitting = false, finished = false, askingQuit = false, failing = false, loaded = false, wasFrontmost = true;
  let focusCount = 0, startupBusy = false, startupError = null;
  // The desktop hare: the line to it, what it shows, and what it asked for. `hidden`: the main window exists only for the hare's wish.
  let hare = null, hareChoices = null, hareStarting = false, hareLost = 0, shown = IDLE, waiting = null, place = null, placed = '', stood = null, lastCall = null;
  let bringing = null, stopAsked = 0, stopFor = null, listRun = 0, wantedCall = null;
  let hidden = false, pageReady = null, asking = 0, listing = 0, quickUntil = 0, miniAsked = false, miniTold = false;
  let started; const startAgain = () => { started = {}; started.promise = new Promise((resolve, reject) => { started.resolve = resolve; started.reject = reject; }); started.promise.catch(() => {}); };
  startAgain();
  /** Resolves once HearAlong runs; fails at once while it waits for the user (another copy has its port): no wish is carried out long after it was made. */
  const running = () => startupError && !startupBusy ? Promise.reject(new Error(startupError.message)) : started.promise;
  // Chromium leaves literal '%' unescaped in file URLs; preserve it before decoding the path.
  const isStarting = url => { try { return fileURLToPath(url.replace(/%(?![\da-f]{2})/gi, '%25')) === config.starting; } catch { return false; } };
  const startupStatus = () => ({ message: startupError?.message, canQuitOther: Boolean(startupError?.owner), busy: startupBusy });
  const sendStartup = () => { if (main && isStarting(main.webContents.getURL())) main.webContents.send('hearalong:startup-status', startupStatus()); };
  const frontmost = () => Boolean(main?.isFocused());
  const preferences = () => ({ preload: config.preload, contextIsolation: true, sandbox: true, nodeIntegration: false,
    additionalArguments: [`--hearalong-origin=${config.origin}`, `--hearalong-starting=${config.starting}`] });
  const boundsFile = join(config.userData, 'window.json');
  function bounds() {
    try {
      const b = JSON.parse(readFileSync(boundsFile, 'utf8'));
      if (Number.isInteger(b.width) && b.width >= 640 && b.width <= 10000 && Number.isInteger(b.height) && b.height >= 480 && b.height <= 10000
        && screen.getAllDisplays().some(d => b.x >= d.workArea.x && b.y >= d.workArea.y && b.x < d.workArea.x + d.workArea.width && b.y < d.workArea.y + d.workArea.height)) return b;
    } catch { /* First run. */ }
    return { width: 1200, height: 800 };
  }
  function secure(window) {
    const wc = window.webContents;
    const navigate = (event, url) => {
      const decision = navigation(config.origin, url);
      if (decision !== 'allow') {
        event.preventDefault();
        if (decision === 'external') void shell.openExternal(url);
      }
    };
    wc.on('will-navigate', navigate);
    wc.on('will-redirect', navigate);
    wc.on('will-frame-navigate', event => navigate(event, event.url));
    wc.setWindowOpenHandler(({ url }) => {
      if (navigation(config.origin, url) === 'external') void shell.openExternal(url);
      return { action: 'deny' };
    });
    wc.on('will-prevent-unload', event => {
      if (quitting || dialog.showMessageBoxSync(window, {
        type: 'question', title: 'Leave this recording?', message: 'Leave while audio is being recorded?',
        detail: 'This recording stops now.', buttons: ['Stay', 'Leave'], defaultId: 0, cancelId: 0,
      }) === 1) event.preventDefault(); // Electron: prevent the prevention, i.e. allow leaving.
    });
    wc.on('render-process-gone', (_event, details) => {
      if (!quitting && window === mini) setTimeout(() => { if (!quitting && mini && !mini.isDestroyed()) void mini.loadURL(config.origin + '/mini.html'); }, 2000);
      else if (!quitting) {
        log(`Main window stopped (${details.reason}); reloading.`);
        setTimeout(() => {
          if (!quitting && main && !main.isDestroyed()) {
            const reload = loaded ? loadPage() : main.loadFile(config.starting);
            void reload.catch(error => log(`Main window reload failed: ${error.message}`));
          }
        }, 2000);
      }
    });
  }
  const loadPage = () => { pageReady = main.loadURL(config.origin); pageReady.catch(() => {}); return pageReady; };
  function makeMain(unseen = false) {
    hidden = unseen;
    main = new BrowserWindow({ ...bounds(), minWidth: 640, minHeight: 480, title: 'HearAlong', show: !unseen,
      backgroundColor: '#f6f3ed', webPreferences: preferences() });
    secure(main);
    main.on('close', () => {
      try { writeFileSync(boundsFile, JSON.stringify(main.getNormalBounds())); } catch { /* Optional preference. */ }
    });
    main.on('closed', () => { main = null; void poll(); });
    main.on('focus', () => { miniAsked = false; mini?.hide(); void poll(); });
    main.on('blur', () => { void poll(); });
    if (loaded) void loadPage().catch(() => {});
    else void main.loadFile(config.starting);
    return main;
  }
  function open() {
    const window = main || makeMain();
    hidden = false;
    if (window.isMinimized()) window.restore();
    app.show(); window.show(); app.focus({ steal: true }); window.focus(); focusCount++;
  }
  function makeMini() {
    const area = screen.getPrimaryDisplay().workArea;
    mini = new BrowserWindow({ title: 'HearAlong', width: 360, height: 268, minWidth: 260, minHeight: 200,
      maxWidth: 640, maxHeight: 640, x: area.x + area.width - 376, y: area.y + 16,
      show: false, type: 'panel', focusable: false, acceptFirstMouse: true, skipTaskbar: true,
      webPreferences: preferences() });
    mini.setAlwaysOnTop(true, 'floating');
    mini.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    secure(mini);
    mini.on('close', event => { if (!quitting) { event.preventDefault(); miniAsked = false; mini.hide(); void sendMini('closed'); tellMini(); } });
    mini.on('resize', () => { if (stood && notMoved(stood, mini.getBounds())) stood = mini.getBounds(); }); // pulled edge by edge, it still stands where it was put
    mini.webContents.on('did-fail-load', (_event, code) => {
      if (code !== -3 && !quitting) setTimeout(() => { if (!quitting && mini && !mini.isDestroyed()) void mini.loadURL(config.origin + '/mini.html'); }, 2000);
    });
    void mini.loadURL(config.origin + '/mini.html');
    return mini;
  }
  async function sendMini(action) {
    if (live?.session == null || quitting) return;
    try { await api.request('/api/live/mini', { session: live.session, action }); } catch { /* Poll retries/renews the session. */ }
  }
  function showBackground(status) {
    // The hare shows it, if there is one.
    if (hare || !backgroundVisible(status, Boolean(server))) { tray?.destroy(); tray = null; return; }
    if (!tray) {
      // A small template waveform, independent of packaging assets.
      const bitmap = Buffer.alloc(18 * 18 * 4);
      for (const [x, height] of [[1, 4], [5, 10], [9, 16], [13, 10], [16, 4]]) {
        for (let y = (18 - height) / 2; y < (18 + height) / 2; y++) {
          for (let dx = 0; dx < 2; dx++) bitmap[(y * 18 + x + dx) * 4 + 3] = 255;
        }
      }
      const image = nativeImage.createFromBitmap(bitmap, { width: 18, height: 18 });
      image.setTemplateImage(true); tray = new Tray(image); tray.setToolTip('HearAlong');
    }
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: backgroundLabel(status), enabled: false }, { label: 'HearAlong quits by itself when done.', enabled: false },
      { type: 'separator' }, { label: 'Open HearAlong', click: open }, { label: 'Quit HearAlong', click: () => app.quit() },
    ]));
  }
  /** Whether the mini view shows, for the hare: a click on it opens or closes it. */
  function tellMini() { const now = mini?.isVisible() || false; if (now !== miniTold) { miniTold = now; hare?.send({ transcript: now }); } }
  /** The mini view stands above the hare, unless the user has moved it since the hare was last moved. */
  function placeMini(window) {
    if (!hare || !hareChoices?.shown || placed === JSON.stringify(place)) return;
    const at = abovePlace(place, screen.getPrimaryDisplay().bounds, window.getBounds()); if (at) { window.setPosition(at.x, at.y); placed = JSON.stringify(place); stood = window.getBounds(); }
  }
  const show = next => { if (next.mode === 'stopping' && shown.mode !== 'stopping') stopAsked = Date.now(); if (!sameState(shown, next)) hare?.send({ state: next }); shown = next; };
  /** Everything the shell shows comes from this one reply; about one meeting's notes too while the hare follows them. */
  async function ask() {
    const about = waiting ?? (shown.mode === 'notes' ? shown.meeting : null), reply = await api.request('/api/live/window' + (about ? `?meeting=${encodeURIComponent(about)}` : ''));
    return { ...reply, meeting: reply.meeting ?? (about ? { id: about, coming: false, notes: null } : null) }; // a meeting deleted meanwhile
  }
  /** Stop is asked for until the engine has it: just after the Mac has slept, a recording is back only with its next sound. */
  async function askStop() {
    if (stopFor === null || !live?.recording || live.session !== stopFor || live.recording.stopping) return;
    if ((await api.request('/api/live/stop', { session: stopFor })).stopping) live = await ask();
  }
  /** Notes asked for from the hare start once the meeting's last words are in. */
  async function startNotes() {
    if (!waiting || live.meeting?.id !== waiting || live.meeting.coming) return;
    const id = waiting; waiting = null;
    if (live.meeting.notes !== 'running') await api.request(`/api/meetings/${encodeURIComponent(id)}/notes`, {});
    live = await ask();
  }
  async function poll() {
    if (!loaded || quitting || pollBusy) return;
    pollBusy = true; clearTimeout(timer);
    try {
      const previous = live?.session;
      live = await ask(); lastCall = callNow(lastCall, live, shown.mode === 'preparing' ? wantedCall : null);
      await askStop();
      const about = waiting;
      try { await startNotes(); } catch (error) { log(`Notes from the desktop hare: ${error.message}`); if (!shown.activity) show({ mode: 'problem', meeting: about, note: 'Write the notes in HearAlong' }); }
      const late = shown.mode === 'stopping' && Date.now() - stopAsked > 45000;
      show(hareState(shown, live, { front: frontmost(), waiting, late }));
      if (live.session != null && !frontmost() && (previous !== live.session || wasFrontmost)) {
        // Away opens only once per recording, respecting manual close and Settings.
        await sendMini('away');
        if (previous !== live.session || !live.show) live = await ask();
      }
      if (miniVisible(live, frontmost() && !miniAsked)) {
        const window = mini || makeMini();
        if (!window.isVisible()) { placeMini(window); window.showInactive(); void window.webContents.executeJavaScript('window.miniRefresh?.()').catch(() => {}); }
      } else mini?.hide();
      tellMini();
      wasFrontmost = frontmost();
      background = live.work;
      showBackground(background);
      const alone = !hare && !hareStarting && hareLost > 3; // no hare will come: nobody is there to end what only the user ends
      if (alone && shown.mode === 'stopped') show(IDLE);
      // Nobody sees a problem of a hidden hare, or of none: the window says it.
      if (shown.mode === 'problem' && (alone || hareChoices?.shown === false)) {
        const { activity } = shown; if (!frontmost()) open(); show(IDLE); // also a window that is open behind another app
        if (activity) void inPage({ do: 'show', what: 'activity' }).catch(() => {});
      }
      // A recording in a window that is not shown always shows somewhere: without a hare, or when it does not stop, that is the window.
      if (hidden && main && live.recording && (alone || late)) open();
      if (hidden && main && !main.isVisible() && !asking && !listing && windowDone(shown)) await closeUnseen();
      const active = live.session != null || background.working;
      if (active && blocker === undefined) blocker = powerSaveBlocker.start('prevent-app-suspension');
      if (!active && blocker !== undefined) { powerSaveBlocker.stop(blocker); blocker = undefined; }
    } catch { /* A transient failure is retried with the next one. */ }
    finally { pollBusy = false; if (!quitting) timer = setTimeout(() => { void poll(); }, Date.now() < quickUntil ? 500 : pollDelay(shown.mode, mini?.isVisible())); }
  }

  // ---- The desktop hare ----
  /** Takes the line to a hare that is there: it says what it still shows, and hears what is going on. */
  function takeHare(line) {
    hare = line; hareChoices = line.greeting.settings ?? null; miniTold = false;
    setTimeout(() => { if (hare === line) hareLost = 0; }, 60000).unref();
    if (line.greeting.ready && shown.mode === 'idle') shown = { mode: 'ready', meeting: line.greeting.ready };
    line.listen(message => { void hearHare(message); }, () => {
      if (hare !== line) return;
      hare = null; log('The desktop hare has gone.');
      if (!quitting && ++hareLost <= 3) setTimeout(() => { void bringHare(); }, 1000 * hareLost);
    });
    line.send({ state: shown }); tellMini();
  }
  /** Finds the hare or starts it. One of an older version leaves first. */
  function bringHare() { if (!hareStarting && !quitting) bringing = findHare(); return bringing; }
  async function findHare() {
    hareStarting = true;
    try {
      const binary = await hareBinary(config, log);
      if (!binary || quitting) return;
      const version = `${app.getVersion()} ${Math.round(statSync(binary).mtimeMs)}`;
      let line = hare ?? await HareLine.open(config.hareSocket, version);
      if (line && line.greeting.version !== version) { hare = null; await line.quit(); line = null; }
      if (line) { if (!hare) takeHare(line); return; }
      if (quitting) return;
      spawnHare(binary, config, version, log);
      // Also while quitting: a hare that has just been started is there to be told.
      for (const until = Date.now() + 8000; !line && Date.now() < until;) { await delay(100); line = await HareLine.open(config.hareSocket, version); }
      if (line) takeHare(line); else { log('The desktop hare did not answer.'); hareLost = 4; }
    } catch (error) { log(`The desktop hare did not start: ${error.message}`); hareLost = 4; }
    finally { hareStarting = false; }
  }
  /** Runs in the app's page, in a window that is not shown if there is none. Undefined: the page is still setting HearAlong up. */
  async function inPage(message) {
    asking++;
    try {
      await running();
      do { if (!main) makeMain(true); await pageReady.catch(error => { if (main) throw error; }); } while (!main); // closed while its page was loading
      const page = main.webContents;
      if (message.until && Date.now() > message.until) throw new Error('Asked too long ago.');
      if (new URL(page.getURL()).pathname !== '/') return undefined;
      return await page.executeJavaScript(`window.hareAct(${JSON.stringify(message)})`, true);
    } finally { asking--; }
  }
  /** Closes the window made for the hare's wish. One whose page still records, though nothing arrives, is shown instead. */
  async function closeUnseen() {
    const page = main, busy = await Promise.race([page.webContents.executeJavaScript("window.hareAct?.({ do: 'busy' }) ?? false").catch(() => true), delay(3000, true, { ref: false })]); // no answer: it may well record
    if (main !== page || !hidden || asking || listing || !windowDone(shown)) return;
    if (busy) open(); else page.close();
  }
  /** Starts a new recording, or goes on with a meeting. The page records; its window stays unseen unless it has to ask something. */
  async function record({ meeting = null, call = null }) {
    if (live?.recording || shown.mode === 'preparing') return;
    show({ mode: 'preparing' }); quickUntil = Date.now() + 20000; wantedCall = call;
    if (!config.testing && systemPreferences.getMediaAccessStatus('microphone') !== 'granted') open();
    const began = await Promise.race([inPage({ do: 'record', meeting, app: call, until: Date.now() + 60000 }), delay(60000, { problem: 'It took longer than a minute.' }, { ref: false })]);
    if (began === undefined) { show(IDLE); open(); return; }
    if (began.problem) throw Object.assign(new Error(began.problem), { activity: true });
    for (const until = Date.now() + 15000; shown.mode === 'preparing' && !quitting && Date.now() < until;) { await poll(); await delay(150); }
    if (shown.mode === 'preparing') {
      const problem = 'The recording could not be confirmed within 15 seconds.';
      await Promise.race([inPage({ do: 'failed', problem }), delay(3000, null, { ref: false })]).catch(() => {}); // Activity says it too
      if (shown.mode === 'preparing') throw Object.assign(new Error(problem), { activity: true });
    }
  }
  /** The apps playing sound now, said again whenever they change, while the hare shows the list. */
  async function listCalls() {
    const mine = listing = ++listRun; let told = null;
    try {
      await running();
      if (!main) makeMain(true); // it keeps the engine from ending meanwhile, and is there for the start
      for (const from = Date.now(); listing === mine && hare && !quitting && Date.now() - from < 90000;) {
        let reply; try { reply = await api.request('/api/live/apps'); } catch { await delay(500); continue; } // asked again
        if (listing !== mine) return;
        const text = JSON.stringify(reply.apps ?? []);
        // Nothing yet in the first seconds only means that the list is still being made.
        if (text !== told && (reply.apps?.length || Date.now() - from > 2500)) { told = text; hare?.send({ calls: reply.apps ?? [] }); }
        await delay(500);
      }
    } finally { if (listing === mine) listing = 0; }
  }
  const text = (value, most = 200) => typeof value === 'string' && value && value.length <= most ? value : null;
  const wishes = {
    start: wish => record({ call: text(wish.app?.id) && text(wish.app?.name) ? { id: wish.app.id, name: wish.app.name } : null }),
    resume: wish => record({ meeting: text(wish.meeting), call: lastCall?.meeting === wish.meeting ? lastCall?.call : null }),
    calls: () => listCalls(),
    nocalls: () => {},
    async stop() {
      if (!live?.recording) return;
      stopFor = live.session; show({ ...shown, mode: 'stopping' });
      try { await askStop(); } catch { /* Asked again with the next poll. */ }
      void poll();
    },
    async notes(wish) {
      waiting = text(wish.meeting); show(hareState(shown, { recording: null }, { waiting })); await running(); void poll();
    },
    rest() { if (shown.mode === 'stopped') { shown = IDLE; void poll(); } },
    async transcript(wish) { miniAsked = miniTold = wish.open === true; await sendMini(miniAsked ? 'open' : 'closed'); void poll(); },
    async open(wish) {
      const what = wish.what === 'window' && shown.activity ? 'activity' : wish.what;
      open();
      try {
        if (what !== 'window' || text(wish.meeting)) await inPage({ do: 'show', what, meeting: text(wish.meeting) });
        else if (loaded) await api.request('/api/helper/status');
      } catch (error) { log(`Desktop hare, open: ${error.message}`); if (loaded) await leaving(); } // the window is there, and says what to do
      if (quitting) return; // it was just ending: the hare says it again to the next HearAlong
      if (['ready', 'problem'].includes(shown.mode)) shown = IDLE;
      hare?.send({ heard: true }); hare?.send({ state: shown });
    },
    quit: () => { hare?.send({ heard: true }); app.focus({ steal: true }); return requestQuit(); }, // its question must be in front
  };
  /** The engine may just be ending by itself, and with it HearAlong: waits for that, or goes on if the engine answers. */
  async function leaving() {
    for (const until = Date.now() + 5000; !quitting && Date.now() < until; await delay(150)) { try { await api.request('/api/helper/status'); return; } catch { /* Closing. */ } }
  }
  async function hearHare(message) {
    if (message.place) {
      const before = JSON.stringify(place), size = message.place.above !== place?.above; place = message.place;
      // A hare of another size: an open transcript stays above its ears. One the user has moved is left there, now and when it opens again.
      if (size && mini && stood) { if (!notMoved(stood, mini.getBounds())) { if (placed === before) placed = JSON.stringify(place); } else if (mini.isVisible()) placeMini(mini); }
    }
    if (message.settings) hareChoices = message.settings;
    if (quitting && message.do === 'quit') void hare?.quit();
    if (quitting || typeof message.do !== 'string' || !Object.hasOwn(wishes, message.do)) return; // a wish said now is said again to the next HearAlong
    if (message.do !== 'calls') listing = 0;
    try { await wishes[message.do](message); }
    catch (error) {
      log(`Desktop hare, ${message.do}: ${error.message}`);
      if (!['start', 'resume', 'notes', 'calls'].includes(message.do)) return;
      if (loaded && ['start', 'resume'].includes(message.do)) await leaving();
      if (quitting) return; // the hare says it again to the next HearAlong
      waiting = null; const problem = { mode: 'problem', note: 'Open HearAlong to go on', brief: true, ...(error.activity ? { activity: true } : {}), ...(text(message.meeting) ? { meeting: message.meeting } : {}) };
      show(problem); setTimeout(() => { if (shown === problem) { show(IDLE); void poll(); } }, 60000).unref();
    }
  }
  /** `sleep`: the engine had nothing left to do, so only the hare stays. Quitting takes the hare along. */
  async function stop(code = 0, sleep = false) {
    if (quitting) return;
    quitting = true; clearTimeout(timer); tray?.destroy(); tray = null; mini?.hide();
    if (blocker !== undefined) { powerSaveBlocker.stop(blocker); blocker = undefined; }
    try { if (!sleep) { await bringing; await hare?.quit(); } try { await capture?.stop(); } finally { await server?.stop(); } }
    finally {
      log('Helper quitting.'); finished = true;
      // Destroy after graceful server/page drain: no second beforeunload confirmation.
      main?.destroy(); mini?.destroy(); app.exit(code);
    }
  }
  async function fail(message) {
    if (failing || quitting) return;
    failing = true; log(`Helper error: ${message}`); if (hidden) app.focus({ steal: true });
    // Keep the log on disk; redact the internal address from user-visible diagnostics.
    const details = logTail(config).replace(/https?:\/\/127\.0\.0\.1(?::\d+)?\S*/g, 'HearAlong').replace(/\b(?:HearAlong Helper|Helper)\b/g, 'HearAlong');
    await dialog.showMessageBox({ type: 'error', title: 'HearAlong could not run', message,
      detail: `Last lines of launcher.log:\n${details}`, buttons: ['OK'] });
    await stop(1, true);
  }
  async function requestQuit() {
    if (quitting || askingQuit) return;
    if (!server || !loaded) { await stop(); return; } // Nothing has begun yet; and a port conflict must never contact its listener.
    askingQuit = true;
    try {
      // Do not rely on a stale 500 ms snapshot for destructive decisions.
      let status;
      try { status = await api.request('/api/helper/status'); }
      catch { status = background || { working: true }; }
      if (status.working) {
        const wording = backgroundQuitText(status);
        const answer = await dialog.showMessageBox({ type: 'question', title: wording.title, message: wording.title,
          detail: wording.text, buttons: ['Keep running', 'Quit'], defaultId: 0, cancelId: 0 });
        if (answer.response !== 1) return;
      }
      await stop();
    } finally { askingQuit = false; }
  }
  app.on('second-instance', open);
  app.on('activate', () => { if (!quitting) open(); });
  app.on('window-all-closed', () => {}); // The server owns idle stop, not Electron's last-window rule.
  app.on('before-quit', event => { if (!finished) { event.preventDefault(); void requestQuit(); } });
  process.on('SIGTERM', () => { void stop(); });
  process.on('SIGINT', () => { void stop(); });
  app.whenReady().then(async () => {
    if (config.testing && process.env.HEARALONG_DESKTOP_TEST_HIDE_DOCK === '1') app.dock?.hide();
    app.dock?.setIcon(config.icon);
    app.setAboutPanelOptions({ applicationName: 'HearAlong', applicationVersion: app.getVersion() });
    const ses = session.defaultSession;
    ses.setPermissionCheckHandler((wc, permission, origin, details) =>
      Boolean(wc && navigation(config.origin, wc.getURL()) === 'allow' && permissionAllowed(config.origin, permission, origin, details)));
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      let origin = '';
      try { origin = new URL(details.requestingUrl).origin; } catch { /* Deny malformed. */ }
      const allowed = navigation(config.origin, wc.getURL()) === 'allow' && permissionAllowed(config.origin, permission, origin, details);
      if (!allowed) { callback(false); return; }
      if (config.testing || process.platform !== 'darwin') callback(true);
      else systemPreferences.askForMediaAccess('microphone').then(callback, () => callback(false));
    });
    ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
    // Even subresources cannot load remote content; web links are handled by secure().
    ses.webRequest.onBeforeRequest((details, callback) => {
      let allowed = false;
      try { const url = new URL(details.url); allowed = url.protocol === 'file:' || url.origin === config.origin; } catch { /* Deny. */ }
      callback({ cancel: !allowed });
    });
    const trusted = event => event.senderFrame === event.sender.mainFrame && navigation(config.origin, event.senderFrame.url) === 'allow'
      && (event.sender === main?.webContents || event.sender === mini?.webContents);
    const trustedStartup = event => event.sender === main?.webContents && event.senderFrame === event.sender.mainFrame && isStarting(event.senderFrame.url);
    ipcMain.handle('hearalong:startup-status', event => {
      if (!trustedStartup(event)) throw new Error('Not allowed');
      return startupStatus();
    });
    ipcMain.handle('hearalong:startup-retry', async (event, quitOther) => {
      if (!trustedStartup(event)) throw new Error('Not allowed');
      if (!startupBusy && startupError && !loaded && !quitting) await bootServer(quitOther === true);
      return startupStatus();
    });
    ipcMain.handle('hearalong:microphone-status', event => {
      if (!trusted(event)) throw new Error('Not allowed');
      return config.testing ? 'granted' : process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('microphone') : 'not-determined';
    });
    ipcMain.handle('hearalong:allow-microphone', event => {
      if (!trusted(event)) throw new Error('Not allowed');
      return config.testing || process.platform !== 'darwin' ? true : systemPreferences.askForMediaAccess('microphone');
    });
    ipcMain.handle('hearalong:microphone-settings', event => {
      if (!trusted(event)) throw new Error('Not allowed');
      return shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone');
    });
    // Stop in the mini view brings HearAlong forward, unless it records in a window that is not shown: then the hare says "Saved".
    ipcMain.on('hearalong:activate', (event, why) => { if (trusted(event) && !(why === 'stop' && hidden && hare)) open(); });
    ipcMain.on('hearalong:recording-starts', event => { if (trusted(event)) { quickUntil = Date.now() + 10000; void poll(); } });
    // The hare's choices for Settings; it keeps them itself, as it also runs alone. Null: there is no hare here.
    ipcMain.handle('hearalong:hare', (event, change) => {
      if (!trusted(event)) throw new Error('Not allowed');
      const set = Object.fromEntries(['shown', 'keep'].filter(key => typeof change?.[key] === 'boolean').map(key => [key, change[key]]));
      if (Number.isInteger(change?.size) && change.size >= 1 && change.size <= 5) set.size = change.size;
      if (hare && Object.keys(set).length) { hare.send({ set }); hareChoices = { ...hareChoices, ...set }; }
      return hare ? { shown: hareChoices?.shown !== false, keep: hareChoices?.keep !== false, size: hareChoices?.size ?? 3 } : null;
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'HearAlong', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] },
      { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
      { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { label: 'Open HearAlong', click: open }] },
    ]));
    // A sleeping hare that opened HearAlong says what for: only a wish to see it shows the window.
    const early = await HareLine.open(config.hareSocket, app.getVersion()), wish = early?.greeting.wants;
    makeMain(Boolean(wish) && !opensWindow(wish)); log(wish ? `Opened by the desktop hare: ${wish.do}.` : 'Helper started directly.');
    if (early) takeHare(early);
    if (wish) void hearHare(wish);
    await bootServer();
  }).catch(error => { void fail(error.message); });
  async function bootServer(quitOther = false) {
    if (startupBusy || quitting || loaded) return;
    startupBusy = true;
    sendStartup();
    try {
      if (quitOther && startupError?.owner) await quitOtherCopy(config, startupError.owner, () => {
        startupError.message = 'The other copy is still finishing its work…';
        sendStartup();
      });
      await availablePort(config);
      if (quitting) return;
      startupError = null;
      server = startServer(config, log, (code) => {
        const decision = serverExit(code, quitting);
        if (decision === 'quit') void stop(0, true);
        if (decision === 'error') void fail('The server stopped unexpectedly.');
      });
      const deadline = Date.now() + 60000;
      while (!quitting && !failing && server.alive() && Date.now() < deadline) {
        try {
          if (await api.ready()) {
            const binary = await captureBinary(config, log);
            if (quitting || failing || !server.alive()) return;
            if (binary && !capture) capture = startCapture(binary, config, server.child.pid, log);
            loaded = true;
            if (main) await loadPage();
            if (shown.mode === 'problem') show(IDLE); // it has been put right
            started.resolve(); await poll(); void bringHare(); return;
          }
        } catch { /* Wait for owned server, never adopt another server. */ }
        await delay(100);
      }
      if (!quitting && !failing && server.alive()) await fail('The server did not answer within 60 s.');
    } catch (error) {
      if (error.portConflict || (quitOther && startupError)) {
        startupError = error.portConflict ? error : { ...startupError, message: error.message };
        // The window says what to do; a wish of the hare is not carried out long after it was made.
        started.reject(new Error(startupError.message)); startAgain(); if (hidden) open();
      } else await fail(`The server could not start: ${error.message}`);
    } finally { startupBusy = false; sendStartup(); }
  }
  // No renderer debug/test IPC. Playwright can inspect the main process only in development.
  if (config.testing) module.exports.state = () => ({ live, background, quitting, focusCount, loaded, serverPid: server?.child.pid, capturePid: capture?.pid(),
    miniVisible: mini?.isVisible() || false, frontmost: frontmost(), blocker, tray: Boolean(tray), hare: Boolean(hare), hareChoices, shown, place,
    main: main ? main.isVisible() ? 'shown' : 'hidden' : null, miniBounds: mini?.getBounds() });
}
