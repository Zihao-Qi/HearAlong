import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, readdir, open, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { numberInRange } from './config.ts';
import { dataDirectory, LEGACY_DATA_NOTICE } from './data-directory.ts';
import { lockDataDirectory } from './data-lock.ts';
import { sessionToken } from './session-token.ts';
import { CaptureConflict } from './capture-error.ts';
import { downloadDisposition } from './download.ts';
import { hareRecording } from './hare-facts.ts';
import { helperStatus, type HelperWork } from './helper-status.ts';
import { lifecycleLines, idleStopMessage, type IdleReason } from './lifecycle-log.ts';
import { CodeFingerprint, type FingerprintOptions } from './update-guard.ts';
import { SpeechSetup, type SetupOptions } from './setup/service.ts';
import { AiSetup } from './setup/ai.ts';
import { ChatGptSignIn, type ChatGptOptions } from './setup/chatgpt.ts';
import { isKeyProvider, RECOMMENDED_LOCAL_MODEL, setPiAdmission, stopPiRuns } from './pi-command.ts';
import { ApiKeys, Keychain } from './setup/api-keys.ts';
import { probeDuration, CHUNK_SECONDS } from './audio.ts';
import { serveMeetingAudio } from './listen.ts';
import { AudioRetention, isAudioRetention } from './audio-retention.ts';
import { isBoardModel, openSettings, type Settings } from './settings.ts';
import { MeetingStore, type Mode } from './store.ts';
import { finishPendingMeetingDeletions, inspectMeetingDeletion } from './delete-meeting.ts';
import { SwitchableRecognizer } from './setup/switchable-recognizer.ts';
import { JobManager, type Recognizer } from './jobs.ts';
import { LiveDrafts, ownsDisplayInterval, type Draft } from './drafts.ts';
import { miniPreviewWords, miniLog, midpoint, wordText } from '../public/preview-composition.js';
import { NOTICES, paragraphCachePrefix, partsOf } from '../public/live-shared.js';
import { VoiceNames } from './voice-names.ts';
import { VoiceJobs } from './voice-jobs.ts';
import { VoicesModel, type VoicesModelOptions } from './setup/voices-model.ts';
import { LiveCapture } from './live.ts';
import type { EchoOptions } from './echo-audio.ts';
import { captureDiscontinuities } from './capture-gaps.ts';
import { LiveView, type MiniAction } from './live-view.ts';
import { ROLE_LABEL, compareSegments, isRemote } from './speakers.ts';
import { callFinalsFromMs, filterPreviewEchoes } from './preview-echo.ts';
import { AppCaptureControl } from './app-capture.ts';
import { SegmentsTag } from './segments-tag.ts';
import { SAMPLE_ID, SampleMeeting } from './sample-meeting.ts';
import { searchMeetings } from './meeting-search.ts';
import { enough, wordsOf } from '../public/search.js';
import { searchRoots } from './materials.ts';
import { PdfText } from './pdf-text.ts';
import { Projects, meetingScope, projectScope } from './projects.ts';
import { Memory, transaction, type Change } from './memory.ts';
import { bulletTags, cardTags, itemsById, meetingLinks } from './links.ts';
import { Proposals } from './proposals.ts';
import { MemoryFiles, recentCommits, render as renderMemory } from './memory-files.ts';
import { ModelRpc } from './pi-rpc.ts';
import { runPiTask, extractJson } from './pi-task.ts';
import { CORRECTION_SYSTEM_PROMPT, Corrector, cleanGlossary, glossaryPrompt } from './correction.ts';
import { CARD_SECTION, NotesJobs, notesMarkdown, piNotesRunner, type NotesCard, type NotesRunner } from './notes.ts';
import { ActionJobs, piActionRunner, type ActionRunner } from './actions.ts';
import { Boards, type GateAsk } from './board.ts';
import { MeetingTitles, type TitleAsk } from './meeting-title.ts';
import { Cooldowns } from './quota.ts';
import { Explorations, recoverExplorations } from './explorations.ts';
import { AutoPlanning, PlanTodos, PlanVersions } from './plans/index.ts';
import { PlanJobs, planModel } from './plans/jobs.ts';
import { errorText, settleAll } from './settle.ts';
import { endLeftoverProcesses } from '../pi-extensions/process-groups.ts';

type Quick = { ask(prompt: string): Promise<{ text: string }>; close?(): Promise<void> };
type Heavy = (prompt: string, options: { cwd: string; readRoots: string[]; sessionDir: string; signal: AbortSignal }) => Promise<{ text: string; provider?: string; model?: string }>;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/**
 * Refuses only a nonsense start (over 11 days into a meeting). Positions add up each time a meeting is continued, and a refused
 * frame ends the recording, so this is no limit on how long a meeting may be.
 */
const MAX_AUDIO_START_MS = 1_000_000 * 1000;
class HttpError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
async function body(req: IncomingMessage, maxBytes: number) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new HttpError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function json(req: IncomingMessage) {
  try { return JSON.parse((await body(req, 16_384)).toString()); }
  catch (error) { if (error instanceof HttpError) throw error; throw new HttpError(400, 'Provide valid JSON.'); }
}
function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
/** Every step in order, each after the one before has settled; a failed one is logged and the rest still run. Returns the failures. */
async function runSteps(name: string, steps: (() => unknown)[]): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try { await step(); }
    catch (error) { failures.push(error); console.warn(`${name}: ${errorText(error)}`); }
  }
  return failures;
}

export async function startServer(options: {
  directory?: string; port?: number; recognizer?: Recognizer | null;
  /** Bounded discovery and injectable OS/network boundaries for setup tests. */
  setup?: SetupOptions;
  /** The voices model behind speaker names (tests: a stand-in helper). */
  voices?: VoicesModelOptions & { timing?: { pollMs?: number; retryMs?: number } };
  ai?: Omit<AiSetup['options'], 'cwd' | 'cloud' | 'keysReady' | 'chatgpt'>;
  /** Sign in with ChatGPT's network and browser boundaries (tests give stand-ins); null leaves it out. */
  chatgpt?: Omit<ChatGptOptions, 'directory' | 'onChange'>;
  /** The Keychain and the provider check behind saved API keys (tests give stand-ins; MEETING_SECURITY also replaces the tool). */
  keys?: { keychain?: Keychain; fetch?: typeof fetch };
  /** Live draft transcription; by default on with the local model, off when a test recognizer is injected. */
  drafts?: LiveDrafts | null;
  /** Injectable transport/configuration for isolated AEC checks; production defaults on when a call is present. */
  echo?: EchoOptions | null;
  /** Cloud model access through Pi; null disables it (MEETING_CLOUD=0 does the same). */
  quick?: Quick | null; heavy?: Heavy | null; notes?: NotesRunner | null; actions?: ActionRunner | null; board?: GateAsk | null; clock?: () => number; correctionTickMs?: number;
  /** Automatic meeting names: a stand-in for the board's model lane (tests); null turns them off. */
  titles?: TitleAsk | null; titleTickMs?: number;
  /** Pi for the plans (M7b): tests give a stand-in with runPiTask's shape; null turns making plans off (saved ones stay). */
  plans?: typeof runPiTask | null;
  /**
   * The installed app (M7): `onIdle` is called once no page has been open for `idleMs` (a closed window says goodbye at once) and
   * nothing is recording, transcribing or running. Off by default (npm start keeps running).
   */
  idleMs?: number; onIdle?: (reason: IdleReason) => void;
  /** Disposable roots and process boundary for update-guard checks; production always uses this checkout. */
  codeRoot?: string; publicRoot?: string; exit?: (code: number) => void; fingerprint?: FingerprintOptions;
} = {}) {
  const directory = dataDirectory(ROOT, options.directory ?? process.env.MEETING_DATA_DIR);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const release = lockDataDirectory(directory);
  let store: MeetingStore | undefined;
  let jobs: JobManager | undefined;
  let sweep: NodeJS.Timeout | undefined;
  let retentionLoop: NodeJS.Timeout | undefined;
  let retention: AudioRetention | undefined;
  let live: LiveCapture | undefined;
  let drafts: LiveDrafts | null = null;
  let setup: SpeechSetup | undefined;
  let aiSetup: AiSetup | undefined;
  let releasePiAdmission: (() => void) | undefined;
  let apiKeys: ApiKeys | undefined;
  // Failure can arrive before normal close exists. Keep ownership as each resource is acquired;
  // normal close below retains its existing order (including the HTTP drain and local-lane stop).
  const startupLoops = new Set<NodeJS.Timeout | undefined>();
  const correctionTicks = new Set<Promise<unknown>>();
  const startup: {
    pdfText?: PdfText; quick?: Quick | null; notes?: NotesJobs; proposals?: Proposals; files?: MemoryFiles;
    actions?: ActionJobs; gate?: ModelRpc | null; boards?: Boards; explorations?: Explorations; titles?: MeetingTitles;
    closeHttp?: () => Promise<void>; stopBuilds?: () => Promise<unknown>; stopAppCapture?: () => Promise<void>;
    settings?: () => Promise<unknown>; voiceJobs?: VoiceJobs; voicesModel?: VoicesModel;
  } = {};
  try {
    const publicRoot = options.publicRoot ?? join(options.codeRoot ?? ROOT, 'public');
    const staticFiles: Record<string, [string, string]> = {
      '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'],
      '/setup': ['setup.html', 'text/html'], '/setup.html': ['setup.html', 'text/html'],
      '/setup.js': ['setup.js', 'text/javascript'], '/setup.css': ['setup.css', 'text/css'], '/setup-ui.js': ['setup-ui.js', 'text/javascript'],
      '/page-session.js': ['page-session.js', 'text/javascript'],
      '/pcm-worklet.js': ['pcm-worklet.js', 'text/javascript'],
      // The mini view (M7): one page, shown by the helper's native window or in Chrome's Picture-in-Picture window.
      '/mini.html': ['mini.html', 'text/html'], '/mini.js': ['mini.js', 'text/javascript'], '/mini.css': ['mini.css', 'text/css'],
      '/live-shared.js': ['live-shared.js', 'text/javascript'],
      '/preview-composition.js': ['preview-composition.js', 'text/javascript'],
      '/transcript-view.js': ['transcript-view.js', 'text/javascript'],
      '/listen.js': ['listen.js', 'text/javascript'], '/names.js': ['names.js', 'text/javascript'],
      '/search.js': ['search.js', 'text/javascript'], '/meeting-search.js': ['meeting-search.js', 'text/javascript'],
      '/segments-poll.js': ['segments-poll.js', 'text/javascript'],
      '/sample.js': ['sample.js', 'text/javascript'],
      '/capture-clock.js': ['capture-clock.js', 'text/javascript'],
      '/upload-retry.js': ['upload-retry.js', 'text/javascript'],
      '/storage-error.js': ['storage-error.js', 'text/javascript'],
      '/recording-end.js': ['recording-end.js', 'text/javascript'],
      '/capture-gaps.js': ['capture-gaps.js', 'text/javascript'],
      // The Plans section (M7b); its fixtures load only with ?plans-fixture= in the page URL (a dev switch).
      '/plans.js': ['plans.js', 'text/javascript'], '/plans-fixtures.js': ['plans-fixtures.js', 'text/javascript'],
      '/plans-fixtures-data.js': ['plans-fixtures-data.js', 'text/javascript'],
      // The icon, and for source checkouts in a browser a service worker whose only job is the page that explains npm start
      // while the server is not running.
      '/sw.js': ['sw.js', 'text/javascript'], '/starting.html': ['starting.html', 'text/html'],
      '/starting.css': ['starting.css', 'text/css'], '/starting.js': ['starting.js', 'text/javascript'],
      '/icons/icon-192.png': ['icons/icon-192.png', 'image/png'],
      // Markdown rendering for answer cards; vendored so the app needs no network (public/vendor/README.md).
      '/vendor/marked-15.0.12.umd.js': ['vendor/marked-15.0.12.umd.js', 'text/javascript'],
      '/vendor/purify-3.2.6.min.js': ['vendor/purify-3.2.6.min.js', 'text/javascript'],
      '/vendor/katex-0.16.22.min.js': ['vendor/katex-0.16.22.min.js', 'text/javascript'],
    };
    const staticSnapshot = new Map<string, { bytes: Buffer } | { error: unknown }>();
    await Promise.all([...new Set(Object.values(staticFiles).map(([path]) => path))].map(async path => {
      try { staticSnapshot.set(path, { bytes: await readFile(join(publicRoot, path)) }); }
      catch (error) { staticSnapshot.set(path, { error }); } // Missing assets fail on request, not on startup.
    }));
    const fingerprint = await CodeFingerprint.start(options.codeRoot ?? ROOT, publicRoot, options.clock ?? Date.now, options.fingerprint);
    const canRestart = (options.idleMs ?? Number(process.env.MEETING_IDLE_EXIT_S ?? 0) * 1000) > 0;
    // Before anything else (M7b §4): what a crash left running ends. The Pi group of a run recorded as running and the groups
    // recorded in its process folder first (the run is marked interrupted), then any other task's recorded groups (actions).
    try {
      const { ended } = await recoverExplorations(directory, options.clock ?? Date.now);
      const others = await endLeftoverProcesses(join(directory, 'processes'));
      if (ended + others) console.warn(`Ended ${ended + others} process group(s) left running when the server last stopped.`);
    } catch (error) { console.warn(`Could not end the processes left by the last run: ${(error as Error).message}`); }
    store = new MeetingStore(directory);
    // A committed deletion must finish before recognition, notes/actions, boards or plans load their job records.
    finishPendingMeetingDeletions(store, message => console.log(message));
    // Audio files are never removed here for want of a row: the database may be missing or older than they are. Retention and
    // "Delete this meeting" remove a meeting's whole folder, files without a row included.
    const unknown = await store.audioWithoutMeeting().catch(error => { console.warn(`The recordings folder could not be read: ${errorText(error)}`); return null; });
    if (unknown?.length) console.warn(`${unknown.length} recording folder(s) belong to no meeting in the database; they are kept: ${unknown.join(', ')}`);
    const settingsFile = await openSettings(directory, { hasRecordings: store.meetings().length > 0 || unknown?.length !== 0 });
    let settings = settingsFile.current();
    startup.settings = settingsFile.settled;
    const saveSettings = async (change: Partial<Settings>) => { await settingsFile.save(change); settings = settingsFile.current(); };
    const speechSetup = new SpeechSetup(directory, () => settings, saveSettings, options.setup);
    setup = speechSetup;
    await speechSetup.initialize();
    const config = { ...speechSetup.scan.config };
    const switchable = options.recognizer === undefined ? new SwitchableRecognizer(config.available ? config.path : null, options.setup?.worker) : null;
    const recognizer: Recognizer = switchable ?? options.recognizer ?? { available: () => false,
      transcribe: async () => { throw new Error('No local model is available.'); }, close() {} };
    const modelAvailable = () => recognizer.available?.() ?? true;
    jobs = new JobManager(store, recognizer);
    jobs.kick();
    await store.removeSealedFrameFiles();
    drafts = options.drafts !== undefined ? options.drafts
      : new LiveDrafts({ modelPath: config.available ? config.path ?? '' : '', streaming: Boolean(switchable && config.streaming), log: message => console.warn(message) });
    // Never await the final-model preflight: the page, recording and model switches remain responsive.
    if (config.available && switchable) {
      void switchable.load().catch(error => console.warn(`Speech model warm-up failed; the first block will retry: ${(error as Error).message}`));
    }
    const liveJobs = jobs;
    // Set once the board exists: a window sealed later (also one recovered after a restart) gets its tail scanned.
    let onLiveChunk = (_meetingId: string) => {};
    const capture = new LiveCapture(store, { drafts, echo: options.echo, clock: options.clock, onChunk: id => { liveJobs?.kick(); onLiveChunk(id); }, log: message => console.warn(message) });
    live = capture;
    if (switchable) speechSetup.attachRuntime({
      // A recording keeps its speech engine until its last live blocks are sealed and transcribed (imports have no sample rate),
      // so a language switch chosen during a Mandarin meeting never transcribes that meeting's last seconds in English.
      // Only first tries the current engine can run hold it: with no engine loaded nothing would ever transcribe them, and a
      // block retrying after failures is better done by the newly chosen engine.
      recording: () => capture.recording() || capture.sealing() || (switchable.available() && store!.firstTryLivePending()),
      cancelSwitch: () => switchable.cancelSwitch(),
      switchTo: (path, applied, canApply) => switchable.switchTo(path, applied, canApply),
      applied: next => drafts?.setModel(next.path, Boolean(next.streaming)),
      kick: () => liveJobs.kick(),
    });
    // Who is speaking in a room, told apart by voice (src/voice-names.ts): on while the user has it switched on.
    const voicesModel = startup.voicesModel = new VoicesModel(directory, () => settings.speakerNames, options.voices);
    const voiceNames = new VoiceNames(store);
    const voiceJobs = startup.voiceJobs = new VoiceJobs(store, voiceNames, { command: () => voicesModel.command(),
      recording: () => capture.recordingNow()?.meetingId ?? null, log: message => console.warn(message), ...options.voices?.timing });
    voicesModel.apply();
    // Seals sources that went quiet, including frames saved before a restart.
    let onAudioSweep = () => {};
    sweep = setInterval(() => {
      // The periodic sweep must not hold the timer callback; capture.close() drains its source chains.
      capture.sweep().then(() => onAudioSweep()).catch(error => console.warn(`Audio sweep failed: ${(error as Error).message}`));
      try { voiceJobs.sweep(); } catch (error) { console.warn(`Voices: ${(error as Error).message}`); }
    }, 2000);
    sweep.unref();
    startupLoops.add(sweep);
    // Projects own materials and glossaries; a meeting sees its project's plus its own extra materials (M6, §8).
    const projects = new Projects(store, directory);
    await projects.migrate();
    const rootsFor = (meetingId: string) => projects.rootsFor(meetingId);
    // The text of PDF materials, kept in the data folder; extracted in the background at startup and when a root is attached.
    const pdfText = startup.pdfText = new PdfText(directory, { log: message => console.warn(message) });
    pdfText.warm([...projects.list().flatMap(p => projects.roots(projectScope(p.id))), ...store.meetings().flatMap(m => projects.roots(meetingScope(m.id)))]);
    const memory = new Memory(store, options.clock ?? Date.now);
    /** The board's view of memory (§7): open items, one line each, most recently changed first, about 3,000 tokens at most. */
    const memoryLines = (meetingId: string): string[] => {
      const projectId = projects.projectOf(meetingId);
      if (!projectId) return [];
      const label = { todo: 'to-do', decision: 'decision', question: 'question' } as const;
      const open = memory.items(projectId).filter(i => i.status === 'open' || i.status === 'in force').sort((a, b) => b.updatedAt - a.updatedAt);
      const lines: string[] = [];
      let size = 0;
      for (const item of open) {
        const line = `- ${item.id} [${label[item.type]}${item.confirmed ? '' : ', unconfirmed'}] ${item.text}`;
        if (size + line.length > 12_000) { lines.push(`- (${open.length - lines.length} older items not shown)`); break; }
        lines.push(line);
        size += line.length;
      }
      return lines;
    };
    const glossaryFor = async (meetingId: string) => projects.glossaryFor(meetingId);
    const clock = options.clock ?? Date.now;
    const cloud = process.env.MEETING_CLOUD !== '0';
    const scratchRoot = join(directory, 'scratch');
    await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
    let keysLoaded = Promise.resolve();
    let chatgptChanged = () => {};
    // Always with cloud: its folder is the only one cloud Pi runs from, signed in or not.
    const chatgpt = cloud ? new ChatGptSignIn({
      // The sign-in page opens in the user's browser; the Setup row also links to it.
      openUrl: url => { if (process.platform === 'darwin') execFile('/usr/bin/open', [url], () => {}); },
      ...options.chatgpt, directory, onChange: () => chatgptChanged() }) : undefined;
    const consented = () => JSON.stringify([...new Set(settings.cloudConsent?.providers ?? [])].sort());
    const ai = new AiSetup(() => settings, async change => {
      const previous = settings.aiMode;
      const providers = consented();
      await saveSettings(Object.fromEntries(Object.entries(change).filter(([key]) =>
        ['aiMode', 'mainModel', 'quickModel', 'localMainModel', 'localQuickModel', 'cloudMainModel', 'cloudQuickModel', 'cloudConsent', 'cloudNotice'].includes(key))));
      if (previous && (previous !== settings.aiMode || (previous === 'cloud' && providers !== consented()))) stopPiRuns();
    }, { ...options.ai, cwd: scratchRoot, cloud, keysReady: () => keysLoaded, chatgpt });
    aiSetup = ai;
    chatgptChanged = () => ai.chatgptChanged();
    releasePiAdmission = setPiAdmission(model => { ai.allow(model); return ai.mode(); });
    // Saved API keys reach every Pi child through its environment (pi-command.ts); with cloud models off nothing is read.
    const keys = new ApiKeys({ saved: () => settings, persist: change => saveSettings(change), reader: ai.reader,
      keychain: options.keys?.keychain, fetch: options.keys?.fetch, env: options.ai?.env, log: message => console.warn(message) });
    apiKeys = keys;
    let keysStarted = false;
    const loadCloudKeys = () => { if (!keysStarted) { keysStarted = true; keysLoaded = keys.load(); } return keysLoaded; };
    if (cloud && (settings.aiMode === 'cloud' || (!settings.aiMode && settings.setupSeen))) {
      // Key loading must not delay recording startup; AI admission waits on keysLoaded.
      loadCloudKeys().catch(error => console.warn(`Could not load cloud keys: ${(error as Error).message}`));
    }
    ai.start(); // Discovery, package detection and auth must never delay startup.
    const setupStatus = () => { const status = speechSetup.status(); return { ...status, rows: [...status.rows, ai.status()] }; };
    const quick: Quick | null = startup.quick = options.quick !== undefined ? options.quick
      : cloud ? new ModelRpc(() => ai.correction(), { cwd: scratchRoot, unavailable: () => localLiveUnavailable(), systemPrompt: CORRECTION_SYSTEM_PROMPT, log: message => console.log(`[pi correction] ${message}`) }) : null;
    const heavy: Heavy | null = options.heavy !== undefined ? options.heavy
      : cloud ? async (prompt, o) => runPiTask(prompt, { model: await ai.require('main'), cwd: o.cwd, readRoots: o.readRoots, sessionDir: o.sessionDir, signal: o.signal, tools: 'read,grep,find,ls', timeoutMs: 600_000 }) : null;
    // Notes: one no-tools call on sol; the transcript goes in as a file. Any tool use or non-normal stop is a failure.
    // An explicit `heavy: null` (tests, smoke runs) also disables notes unless a notes runner is injected.
    const notesRunner: NotesRunner | null = options.notes !== undefined ? options.notes
      : cloud && options.heavy !== null ? piNotesRunner(() => ai.require('main')) : null;
    // Always present: saved notes stay readable and exportable with cloud models off; only writing needs a runner.
    // After notes are written for a meeting in a project, memory proposes changes from them (M6 §4). Set below.
    let afterNotes = (_meetingId: string) => {};
    // The Board is made below; until then (and with no board) notes see no cards.
    let notesCards = async (_meetingId: string): Promise<NotesCard[]> => [];
    // One quota cooldown for every sol job (M7b §4): a rate-limit error in any of them pauses the others for as long.
    const cooldowns = new Cooldowns(clock);
    ai.quotaPaused = () => cooldowns.pausedUntil('model') !== null;
    const notesJobs = startup.notes = new NotesJobs({ store, directory, runner: notesRunner, clock, glossaryFor, onSaved: id => afterNotes(id), cooldowns,
      cardsFor: id => notesCards(id) });
    // Memory proposals use sol with no tools (as notes); "Tell the project…" uses the quick model for a sentence.
    const proposals = startup.proposals = new Proposals(store, memory, { runner: notesRunner, briefRunner: notesRunner, directory, clock,
      notesFor: id => notesJobs.forPrompt(id), projectOf: id => projects.projectOf(id), onChange: id => { files.resolveCaptures(id); files.touch(id); }, cooldowns });
    const tellRunner: NotesRunner | null = cloud && options.heavy !== null ? piNotesRunner(() => ai.require('quick')) : options.notes ?? null;
    // The memory files in each project's repo (§3.3, §6); the quick model reads agents' notes and guesses sources.
    const files: MemoryFiles = startup.files = new MemoryFiles(store, memory, proposals, { directory, clock, project: id => projects.get(id), projects: () => projects.list(),
      meetingTitle: id => { try { return store!.meeting(id).title; } catch { return 'a meeting'; } }, interpreter: tellRunner, guesser: tellRunner, log: message => console.warn(message) });
    // Suggestions an earlier version left that are no longer possible or already done go before the first look.
    for (const project of projects.list()) { proposals.withdrawStale(project.id); files.resolveCaptures(project.id); files.touch(project.id, 0); }
    const lastOpened = new Map<string, number>();
    /** The source an Accept records: 'suggested' (the guess), a commit the user picked from the repo (checked to exist), or the original. */
    const acceptSource = async (projectId: string, value: unknown): Promise<import('./proposals.ts').AcceptSource> => {
      if (value === 'suggested') return 'suggested';
      const hash = typeof value === 'object' && value && typeof (value as { commit?: unknown }).commit === 'string' ? (value as { commit: string }).commit : null;
      if (!hash) return 'original';
      const repo = projects.get(projectId).repoPath;
      const commit = repo ? (await recentCommits(repo, 200).catch(() => [])).find(c => c.hash === hash) : undefined;
      if (!commit) throw new HttpError(400, 'That commit is not in the repo.');
      return { kind: 'commit', hash: commit.hash, subject: commit.subject, paths: commit.paths.slice(0, 10) };
    };
    /** A cheap fingerprint of a project's memory, what waits for an OK, and the files' state. */
    const memoryStamp = (projectId: string) => {
      const db = store!.db;
      const value = (sql: string) => Object.values(db.prepare(sql).get(projectId) as Record<string, unknown>).join('/');
      return [value('SELECT count(*), max(at) FROM memory_batches WHERE project=?'),
        value("SELECT count(*), sum(status='pending'), max(createdAt), max(resolvedAt), group_concat(CASE WHEN status='pending' THEN id END), sum(CASE WHEN status='pending' THEN length(payload) END) FROM memory_proposals WHERE project=?"),
        value('SELECT max(version) FROM memory_brief WHERE project=?'), value("SELECT count(*), max(at) FROM memory_captures WHERE project=?"),
        value('SELECT count(*), max(at) FROM memory_inbox WHERE project=?'), files.state(projectId).state, proposals.revision].join(':');
    };
    /** After any change to a project's memory: edits read back can resolve, and the files are regenerated. */
    // After every committed change: suggestions it made impossible or already true are withdrawn (right-pane redesign §6.3).
    /** The meeting a suggestion came from, for the brief's summary; agent notes and files have none. */
    const meetingOfProposal = (projectId: string, id: string) => { const p = proposals.get(projectId, id); return p.source.kind === 'meeting' ? p.meetingId : null; };
    // Set once the plans exist (below).
    let syncAnswers = (_meetingId: string) => {};
    let settleAnswer = async (_projectId: string, _proposalId: string) => {};
    const meetingStore = store;
    const changed = (projectId: string) => {
      proposals.withdrawStale(projectId); files.resolveCaptures(projectId); files.touch(projectId);
      // A link confirmed (or undone) can make a published plan's answer a suggestion, or take one back (§6.4).
      for (const m of meetingStore.meetings()) if (projects.projectOf(m.id) === projectId) syncAnswers(m.id);
    };
    // Only notes written after the meeting update memory by themselves; drafts written while it is still being recorded,
    // replayed or transcribed wait for "Update memory from these notes" (or the next notes after Stop).
    afterNotes = id => {
      // Notes saved anywhere change which plan "plan ›" finds (plan tags read the notes): part of the memory stamp.
      planJobs.countPublication(id);
      // "Plan after the notes" (M7b), when the project has it on; the run waits for the memory update, which goes first.
      void planJobs.notesSaved(id).catch(error => console.warn(`Plan after the notes: ${(error as Error).message}`));
      if (!proposals.enabled || !projects.projectOf(id) || stillComing(id)) return;
      proposals.request(id).catch(error => console.warn(`Memory update: ${(error as Error).message}`));
    };
    // Select-text actions (M3): sol with per-action tools; an explicit `heavy: null` disables them unless a runner is injected.
    const actionRunner: ActionRunner | null = options.actions !== undefined ? options.actions
      : cloud && options.heavy !== null ? piActionRunner(() => ai.require('main')) : null;
    // Memory for actions (§7): a snapshot made from the database (never the repo files, which may hold unresolved edits),
    // with the notes of the project's other meetings, in a read-only folder per action so its citations stay checkable.
    const snapshotRoot = join(directory, 'scratch', 'memory-snapshots');
    const memorySnapshots = {
      async prepare(meetingId: string): Promise<{ root: import('./materials.ts').Material; pins: import('./actions.ts').MemoryPins } | null> {
        const projectId = projects.projectOf(meetingId);
        if (!projectId) return null;
        const id = `memory-${randomUUID()}`;
        const folder = join(snapshotRoot, meetingId, id);
        const title = (m: string) => { try { return appStoreRef.meeting(m).title; } catch { return 'a meeting'; } };
        // Render and pin synchronously: no edit can land between the text and its provenance.
        const contents = renderMemory(memory, projectId, clock(), title);
        const pins = { projectId, items: Object.fromEntries(memory.items(projectId).filter(i => i.status !== 'merged').map(i => [i.id, { version: i.version, type: i.type, status: i.status, text: i.text }])) };
        await mkdir(join(folder, 'past-notes'), { recursive: true, mode: 0o700 });
        for (const [file, content] of Object.entries(contents)) {
          if (file === 'README.md') continue; // that file tells outside agents how to write; these agents only read
          await mkdir(dirname(join(folder, file)), { recursive: true });
          await writeFile(join(folder, file), content, { mode: 0o600 });
        }
        for (const other of appStoreRef.meetings().filter(m => m.id !== meetingId && projects.projectOf(m.id) === projectId)) {
          const record = await notesJobs.forPrompt(other.id);
          if (record) await writeFile(join(folder, 'past-notes', `${new Date(other.createdAt).toISOString().slice(0, 10)}-${other.id.slice(0, 8)}.md`), notesMarkdown(record, false), { mode: 0o600 });
        }
        // Keep every snapshot an action of this meeting still refers to (its citations stay checkable), plus the latest 30.
        const used = new Set(actionJobs.list(meetingId).flatMap(job => job.context.roots.map(r => r.id)));
        const all = await Promise.all((await readdir(join(snapshotRoot, meetingId))).map(async name => ({ name, at: (await stat(join(snapshotRoot, meetingId, name))).mtimeMs })));
        for (const old of all.sort((a, b) => b.at - a.at).slice(30)) if (!used.has(old.name)) await rm(join(snapshotRoot, meetingId, old.name), { recursive: true, force: true });
        return { root: { id, scope: `project:${projectId}`, path: await realpath(folder), kind: 'folder', label: 'project memory (snapshot from the app; "unconfirmed" = AI-recorded)' }, pins };
      },
      root(meetingId: string, rootId: string) {
        if (!/^memory-[a-f0-9-]{36}$/.test(rootId)) return null;
        const projectId = projects.projectOf(meetingId);
        const path = join(snapshotRoot, meetingId, rootId);
        return projectId && existsSync(path) ? { id: rootId, scope: `project:${projectId}`, path: realpathSync(path), kind: 'folder' as const, label: 'project memory (snapshot)' } : null;
      },
    };
    const webUnavailable = () => ai.mode() === 'local' ? 'Web lookups are unavailable in On this Mac mode.' : null;
    const actionJobs = new ActionJobs({ store, directory, runner: actionRunner, clock, glossaryFor, memory: memorySnapshots,
      rootsFor, webAvailable: () => ai.web, webUnavailable, pdfText, cooldowns });
    startup.actions = actionJobs;
    await actionJobs.load();
    // Both warm lanes select at call time; old processes drain accepted work on a model change.
    const boardGates = options.board === undefined && cloud && options.heavy !== null;
    const gate = startup.gate = boardGates ? new ModelRpc(() => ai.require(settings.boardModel), {
      cwd: scratchRoot, unavailable: () => localLiveUnavailable(), timeoutMs: 90_000, log: message => console.log(`[pi board] ${message}`),
    }) : null;
    // The scan cadence follows the meeting's own time: the replay position during a replay (60 s of meeting, not of wall time).
    const boardStore = store;
    const meetingClock = (id: string) => { const replay = boardStore.replay(id); return replay ? boardStore.replayPositionMs(replay, clock()) + replay.baseMs : clock(); };
    const boards = startup.boards = new Boards({ store, directory, clock, meetingClock, actions: actionJobs, glossaryFor,
      ask: options.board !== undefined ? options.board : gate ? message => gate.ask(message) : null,
      hasMaterials: id => rootsFor(id).length > 0, memoryFor: id => memoryLines(id), autoAnswers: () => settings.autoAnswers });
    // Notes match bullets to the meeting's open question, decision and action cards (right-pane redesign §5); claims, other
    // cards, dismissed ones and those on non-project talk never match.
    notesCards = async id => (await boards.load(id)).cards
      .filter(c => !c.dismissed && !c.nonProject && Object.hasOwn(CARD_SECTION, c.type))
      .map(c => ({ id: c.id, type: c.type as NotesCard['type'], text: c.text, startMs: c.firstMs,
        lines: [...new Set(c.occurrences.flatMap(o => o.lines.map(l => l.id)))] }));
    // Only meetings being recorded or replayed (or explicitly asked for) are scanned: an old meeting never spends quota on its own.
    const boardActive = new Set<string>();
    onLiveChunk = id => { boardActive.add(id); };
    const corrector = quick ? new Corrector({ store, clock, ask: prompt => quick.ask(prompt), glossaryFor }) : null;
    // Glossary builds, keyed by glossary scope: two meetings of one project share one build.
    const building = new Map<string, { startedAt: number; error?: string }>();
    const builds = new Map<string, { controller: AbortController; done: Promise<void> }>();
    startup.stopBuilds = async () => {
      for (const build of builds.values()) build.controller.abort();
      await Promise.allSettled([...builds.values()].map(build => build.done));
    };
    const lastPcmAt = new Map<string, number>();
    // A recording session per meeting: the sources that sent audio and have not ended (Stop sends /pcm/end per source).
    const recording = new Map<string, Set<string>>();
    // Unvalidated bodies need a temporary guard, not a durable recording claim or a fresh activity timestamp.
    const receivingPcm = new Map<string, number>();
    const importing = new Set<string>();
    const recentAudio = (meetingId: string) => Boolean(recording.get(meetingId)?.size && clock() - (lastPcmAt.get(meetingId) ?? 0) < 60_000);
    const isRecording = (meetingId: string) => recentAudio(meetingId) || appStoreRef.hasHeldFrame(meetingId);
    const stillComing = (meetingId: string) => {
      const replay = appStoreRef.replay(meetingId);
      return receivingPcm.has(meetingId) || isRecording(meetingId) || Boolean(replay && appStoreRef.replayPositionMs(replay, clock()) < replay.durationMs)
        || appStoreRef.transcribing(meetingId);
    };
    // Explorations (M7b): the plan pass and Explore further, one at a time across the app, after any recording or replay and
    // after the meeting's own notes, memory update and actions. What a run computes comes with its request; this is its runtime.
    const replaying = () => appStoreRef.replaying(clock());
    // In-flight bodies count for admission immediately, but only accepted frames publish lasting recording activity.
    const recordingAnywhere = () => receivingPcm.size > 0 || capture.recording() || [...recording.keys()].some(id => isRecording(id));
    const localLiveUnavailable = () => ai.mode() === 'local' && recordingAnywhere() ? 'The local Board and corrections wait until recording stops.' : null;
    // The plans' Pi: the real one with cloud models on (an explicit `heavy: null` turns it off, as for notes), or a test's.
    const planPi = options.plans !== undefined ? options.plans : cloud && options.heavy !== null ? runPiTask : null;
    const explorations = startup.explorations = new Explorations({ directory, clock, cooldowns, runPi: planPi ?? undefined, usesWeb: () => ai.web, local: () => ai.mode() === 'local', onEnd: job => planJobs.ended(job),
      recording: () => recordingAnywhere() ? 'the recording to end' : replaying() ? 'the replay to end' : null,
      meetingWork: () => {
        const meetings = appStoreRef.meetings();
        return meetings.some(m => notesJobs.busy(m.id)) ? 'the notes' : meetings.some(m => proposals.busy(m.id)) ? 'the memory update'
          : meetings.some(m => actionJobs.busy(m.id)) ? 'the actions' : null;
      } });
    await explorations.load();
    // The plans of a meeting (M7b §2b): published versions in data/plans, their to-dos and automatic attempts in the database.
    /** The plan answers waiting as suggestions for a meeting, made and withdrawn as its plans and links change (§6.4). */
    // One sync at a time per meeting, each reading the state as it is when it starts (an older one never finishes after a newer
    // one); calls while one waits to start share it.
    const answerSyncs = new Map<string, { queued: boolean; done: Promise<void> }>();
    syncAnswers = (meetingId: string) => {
      const slot = answerSyncs.get(meetingId);
      if (slot?.queued) return;
      const run = async () => {
        next.queued = false;
        const projectId = projects.projectOf(meetingId);
        if (!projectId) return;
        const wanted = await planJobs.answerPlans(projectId, meetingId);
        if (projects.projectOf(meetingId) === projectId) proposals.syncPlanAnswers(projectId, meetingId, wanted);
      };
      const next = { queued: true, done: Promise.resolve() };
      next.done = (slot?.done ?? Promise.resolve()).then(run)
        .catch(error => console.warn(`Plan answers: ${(error as Error).message}`))
        .finally(() => { if (answerSyncs.get(meetingId) === next) answerSyncs.delete(meetingId); });
      answerSyncs.set(meetingId, next);
    };
    // Yes on a plan's answer reads the meeting's answers as they are now first: Plan again may have replaced that plan a moment
    // ago, before its sync withdrew the old answer. The caller accepts right after, with nothing awaited in between.
    settleAnswer = async (projectId: string, proposalId: string) => {
      const p = proposals.get(projectId, proposalId);
      if (p.source.kind !== 'planAnswer' || p.status !== 'pending') return;
      const meetingId = p.source.meetingId;
      await answerSyncs.get(meetingId)?.done;
      // Read again if a plan was being published or was published during the read (its answers may not be in what was read).
      for (let tries = 0; ; tries++) {
        if (tries >= 20) throw new HttpError(409, 'Plans are being published; try again in a moment.');
        if (projects.projectOf(meetingId) !== projectId) throw new HttpError(409, 'This meeting moved to another project, so its plan answers are no longer suggested here.');
        if (planJobs.publishingFor(meetingId)) { await new Promise(r => setTimeout(r, 100)); continue; }
        const published = planJobs.publicationsFor(meetingId);
        const wanted = await planJobs.answerPlans(projectId, meetingId);
        if (planJobs.publishingFor(meetingId) || planJobs.publicationsFor(meetingId) !== published || projects.projectOf(meetingId) !== projectId) continue;
        proposals.syncPlanAnswers(projectId, meetingId, wanted);
        break;
      }
      if (proposals.get(projectId, proposalId).status === 'withdrawn') throw new HttpError(409, 'The plan changed since this answer was offered, so it is no longer suggested.');
    };
    const planJobs = new PlanJobs({ store, directory, clock, explorations, cooldowns, memory, projects, notes: notesJobs, pdfText,
      versions: new PlanVersions(directory, clock), todos: new PlanTodos(store, memory, clock), auto: new AutoPlanning(store, clock),
      enabled: Boolean(planPi), web: () => ai.web, webUnavailable,
      models: async kind => ai.allow(await planModel(kind, () => ai.require('main'))),
      materialEvidence: (path, blocks) => files.evidenceAllowed(path, blocks),
      final: id => !stillComing(id), stale: id => notesJobs.status(id).then(s => s.stale), changed: id => changed(id), published: id => syncAnswers(id) });
    // A failed build stays listed with its error, so only a running one is worth looking up each meeting's glossary.
    const buildingNow = (meetingId: string) => {
      if (![...building.values()].some(build => !build.error)) return false;
      const build = building.get(projects.scope(meetingId).glossaryScope);
      return Boolean(build && !build.error);
    };
    /** The jobs running for a meeting, in words; all of it from memory unless a glossary is being built. */
    const jobsOf = (meetingId: string) => [
      ...(notesJobs.busy(meetingId) ? ['the notes'] : []),
      ...(proposals.busy(meetingId) ? ['the memory update'] : []),
      ...(actionJobs.busy(meetingId) ? ['an action'] : []),
      ...(explorations.busy(meetingId) ? ['the plans'] : []),
      ...(boards.busy(meetingId) ? ['a board scan'] : []),
      ...(corrector?.isBusy(meetingId) ? ['the glossary corrections'] : []),
      ...(buildingNow(meetingId) ? ['the glossary build'] : []),
    ];
    /** What is running for a meeting, in words; a move waits for all of it (§8.2). Synchronous, so the caller can move right after. */
    const busy = (meetingId: string) => [
      ...(isRecording(meetingId) || receivingPcm.has(meetingId) ? ['the recording'] : []),
      ...((() => { const replay = appStoreRef.replay(meetingId); return replay && appStoreRef.replayPositionMs(replay, clock()) < replay.durationMs; })() ? ['the replay'] : []),
      ...jobsOf(meetingId),
    ];
    /** Materials being added, by meeting: their row is written after a file-system check. */
    const addingMaterial = new Map<string, number>();
    store.registerDeletionGuard('server activity', id => busy(id).length > 0 || capture.active(id) || importing.has(id) || addingMaterial.has(id) || voiceJobs.busy(id));
    /** Why "Delete this meeting…" must wait, in the words Move uses; null when nothing named is running. */
    const deletionWait = (meetingId: string) => {
      const running = [...busy(meetingId), ...(importing.has(meetingId) ? ['the import'] : []),
        ...(capture.active(meetingId) && !busy(meetingId).includes('the recording') ? ['the recording'] : []),
        ...(addingMaterial.has(meetingId) ? ['the material being added'] : []), ...(voiceJobs.busy(meetingId) ? ['the speaker names'] : [])];
      return running.length ? `Wait for ${running.join(', ')} to finish before deleting this meeting.` : null;
    };
    /** The deletion engine's own refusals (409), in words; null for any other error. */
    const deletionRefusal = (error: unknown) => {
      if ((error as { status?: number }).status !== 409) return null;
      const message = (error as Error).message;
      if (/recording has not ended/.test(message)) return 'Wait for the recording to finish before deleting this meeting.';
      if (/replay is still playing/.test(message)) return 'Wait for the replay to finish before deleting this meeting.';
      if (/transcription is still running/.test(message)) return 'Wait for the transcription to finish before deleting this meeting.';
      if (/references planned path/.test(message)) return 'Another meeting still uses some of this meeting’s files, so it stays while that meeting exists.';
      return 'Wait for this meeting’s AI work to finish before deleting it.';
    };
    // Drain the tail once nothing more is coming: replay finished, or no audio for a minute and nothing queued.
    const finished = (meetingId: string) => {
      if (appStoreRef.transcribing(meetingId)) return false;
      if (appStoreRef.hasHeldFrame(meetingId)) return false; // Saved live audio not yet in a window.
      const replay = appStoreRef.replay(meetingId);
      if (replay) return appStoreRef.replayPositionMs(replay, clock()) >= replay.durationMs;
      return clock() - (lastPcmAt.get(meetingId) ?? 0) > 60_000;
    };
    const appStoreRef = store;
    const audioRetention = new AudioRetention(store, { setting: () => settings.audioRetention, clock,
      pending: id => receivingPcm.has(id) || voiceJobs.working(id),
      active: id => isRecording(id) || capture.active(id) || importing.has(id), log: message => console.warn(message) });
    retention = audioRetention;
    if (jobs) jobs.onSettled = () => audioRetention.observe();
    onAudioSweep = () => audioRetention.observe();
    retentionLoop = setInterval(() => { audioRetention.runInBackground(); }, 60 * 60_000);
    retentionLoop.unref();
    startupLoops.add(retentionLoop);
    const correctionLoop = corrector ? setInterval(() => {
      if ((options.quick === undefined && ai.mode() === 'off') || (ai.mode() === 'local' && recordingAnywhere())) return;
      for (const meeting of appStoreRef.meetings()) {
        const calls = corrector.state(meeting.id).stats.calls;
        const tick = corrector.tick(meeting.id, finished(meeting.id)).then(() => {
          const s = corrector.state(meeting.id).stats;
          if (s.calls !== calls) console.log(`Correction ${meeting.id.slice(0, 8)}: ${s.calls} calls, ${s.linesSent ?? 0} lines sent, ${s.linesSkipped ?? 0} filler lines skipped, tokens in ${s.tokensIn ?? 0} (cached ${s.tokensCached ?? 0}) out ${s.tokensOut ?? 0}${s.callsWithoutUsage ? `, ${s.callsWithoutUsage} calls without usage` : ''}`);
        }).catch(error => console.warn(`Correction failed: ${(error as Error).message}`)).finally(() => { correctionTicks.delete(tick); });
        correctionTicks.add(tick);
      }
    }, options.correctionTickMs ?? 5000) : undefined;
    correctionLoop?.unref();
    startupLoops.add(correctionLoop);
    // End of a meeting: the final scan waits for the tail to be transcribed, but at most 60 s after the speech ended. A meeting
    // stays watched for 10 minutes after that, so corrections finishing late are still scanned; later edits need "Scan this meeting".
    const endedAt = new Map<string, number>();
    const meetingIds = appStoreRef.db.prepare('SELECT id FROM meetings');
    // Before the loops below: a loop tick can run during a later await of startup (e.g. the session token).
    const liveView = new LiveView(clock);
    const pruneDeletedMeetingState = () => {
      const existing = new Set((meetingIds.all() as { id: string }[]).map(m => m.id));
      for (const state of [boardActive, endedAt, lastPcmAt, recording, receivingPcm, importing]) {
        for (const id of state.keys()) if (!existing.has(id)) state.delete(id);
      }
      // Active builds block deletion; failed meeting builds can linger. Project-scoped builds belong to the project.
      for (const state of [building, builds]) {
        for (const scope of state.keys()) if (scope.startsWith('meeting:') && !existing.has(scope.slice('meeting:'.length))) state.delete(scope);
      }
      capture.pruneMeetings(existing);
      liveView.pruneMeetings(existing);
      voiceNames.prune(existing); voiceJobs.prune(existing);
    };
    const boardLoop = setInterval(() => {
      pruneDeletedMeetingState();
      if ((options.board === undefined && ai.mode() === 'off') || (ai.mode() === 'local' && recordingAnywhere())) return;
      for (const meetingId of boardActive) {
        const replay = appStoreRef.replay(meetingId);
        // Saved live audio not yet in a window keeps a live meeting open.
        const ended = replay ? appStoreRef.replayPositionMs(replay, clock()) >= replay.durationMs
          : clock() - (lastPcmAt.get(meetingId) ?? 0) > 60_000 && !appStoreRef.hasHeldFrame(meetingId);
        if (ended && !endedAt.has(meetingId)) endedAt.set(meetingId, clock());
        if (!ended) endedAt.delete(meetingId);
        // "ended" already means 60 s without audio for a live meeting; a replay gets 60 s after its end for the tail.
        const done = finished(meetingId) || (ended && (!replay || clock() - endedAt.get(meetingId)! > 60_000));
        void boards.tick(meetingId, done).then(async () => {
          if (done && clock() - endedAt.get(meetingId)! > 10 * 60_000 && !(await boards.hasBacklog(meetingId))) { boardActive.delete(meetingId); endedAt.delete(meetingId); }
        }).catch(error => console.warn(`Board tick failed: ${(error as Error).message}`));
      }
    }, 5000);
    boardLoop.unref();
    startupLoops.add(boardLoop);
    // The destination scope, roots and starting version are fixed before the model call; the save is a compare-and-swap.
    const buildGlossary = async (meetingId: string, scope: string, signal: AbortSignal) => {
      const roots = rootsFor(meetingId).map(root => root.path);
      const before = projects.glossary(scope)?.version ?? null;
      const cwd = join(scratchRoot, meetingId);
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      // The PDFs' text, in this build's own view of it (only these roots' PDFs), removed when the build ends.
      const view = join(cwd, 'pdf-text');
      try {
        const pdfs = (await pdfText.prepare(rootsFor(meetingId), { waitMs: 60_000, view, signal })).filter(p => p.ready).map(p => p.text);
        await writeFile(join(cwd, 'AGENTS.md'), `Attached materials are READ-ONLY. Never create, edit or delete files in:\n${roots.map(r => `- ${r}`).join('\n')}\n`);
        signal.throwIfAborted();
        const result = await heavy!(glossaryPrompt(roots, pdfs), { cwd, readRoots: roots, sessionDir: join(directory, 'sessions', meetingId), signal });
        signal.throwIfAborted();
        projects.saveGlossary(scope, cleanGlossary(extractJson(result.text)), 'generated', result.provider && `${result.provider}/${result.model}`, before);
      } finally { await rm(view, { recursive: true, force: true }).catch(() => {}); }
    };
    const token = await sessionToken(directory);
    let origin = '';
    let uploading = false;
    let closing = false;
    let restarting = false;
    let admissions = 0; // Mutations count before their first await, including bodies/uploads not yet represented by jobs.
    const pages = new Map<string, number>(); // page id → last request
    // page id → the last request number its goodbye covered: a numbered request at or below it arrived late, after the
    // goodbye, and does not register the page again. Kept 3 min, as long as a silent page would count anyway.
    const departed = new Map<string, { seq: number; at: number }>();
    /** The page has closed: what it recorded is over. */
    const leave = async (id: string) => {
      const left = appStoreRef.openRecordings().filter(s => s.pageId === id);
      await capture.abandonPage(id);
      for (const s of left) recording.get(s.meetingId)?.delete(s.source);
      audioRetention.observe();
    };
    // The installed app's server stops by itself once its window is gone and nothing is in progress. A page silent for 3 min
    // (hidden and throttled, or closed without its goodbye) no longer counts. Until a first page has come, a minute's grace.
    let seenPage = false;
    const startedAt = Date.now();
    let idleSince: number | null = null;
    const working = () => admissions > 0 || uploading || importing.size > 0 || speechSetup.preparingSpeech || ['downloading', 'checking'].includes(speechSetup.download.state.state) || capture.recording()
      // Asked several times a second: what the database knows takes one small query over all meetings, never one per meeting.
      || appStoreRef.queuedCount() > 0 || appStoreRef.hasHeldFrame() || replaying()
      || (meetingIds.all() as { id: string }[]).some(({ id }) => receivingPcm.has(id) || recentAudio(id) || jobsOf(id).length > 0)
      || Boolean(startup.proposals?.briefPending()) || voiceJobs.working() || voicesModel.downloading;
    const helperWork = (): HelperWork | undefined => {
      // Reuse the same meeting activity as working(); an unclassified admission still gets the neutral fallback.
      for (const m of appStoreRef.meetings()) {
        const activity = importing.has(m.id) ? 'the import' : busy(m.id)[0] ?? (stillComing(m.id) ? 'the transcription' : undefined);
        if (activity) return { activity, title: m.title };
      }
      if (speechSetup.preparingSpeech || ['downloading', 'checking'].includes(speechSetup.download.state.state)) return { activity: 'the speech download' };
      if (uploading || importing.size) return { activity: 'the import' };
      if (capture.recording()) return { activity: 'the recording' };
      if (appStoreRef.queuedCount() > 0) return { activity: 'the transcription' };
      if (voiceJobs.working() || voicesModel.downloading) return { activity: 'the speaker names' };
      return undefined;
    };
    const pageOpen = () => [...pages.values()].some(at => Date.now() - at <= 180_000);
    const idleLoop = options.idleMs ? setInterval(() => {
      pruneDeletedMeetingState();
      const now = Date.now();
      for (const [id, at] of pages) if (now - at > 180_000) pages.delete(id);
      for (const [id, gone] of departed) if (now - gone.at > 180_000) departed.delete(id);
      if (pages.size || working() || closing || restarting || shuttingDown || (!seenPage && now - startedAt < 60_000)) { idleSince = null; return; }
      idleSince ??= now;
      if (now - idleSince >= options.idleMs!) { clearInterval(idleLoop); options.onIdle?.(seenPage ? 'last-page-closed' : 'no-page'); }
    }, 1000) : undefined;
    idleLoop?.unref();
    startupLoops.add(idleLoop);
    // Automatic meeting names (meeting-title.ts), after `closing` exists (a loop may tick as soon as it is scheduled): the board's
    // warm lane names a meeting that still has its made-up name from its first 1000 words, during the recording or replay once
    // they are in, else after it ends. Only meetings recorded or replayed from now on; local models wait while any recording
    // runs, as the board does.
    const titles = startup.titles = new MeetingTitles({ store: appStoreRef, since: clock(), now: clock, stillComing,
      // Accepted audio only (a request still being checked is no recording); an open session counts after 60 s of silence too
      // (a crashed tab never ends it), so its meeting is named once its words are in.
      recording: () => [...recording.keys()].filter(id => Boolean(recording.get(id)?.size) || isRecording(id)),
      ask: () => {
        if (closing) return null;
        if (options.titles !== undefined) return options.titles;
        if (!gate || ai.mode() === 'off' || (ai.mode() === 'local' && recordingAnywhere())) return null;
        return message => gate.ask(message);
      } });
    const titleLoop = setInterval(() => { titles.tick().catch(error => console.warn(`Meeting title: ${(error as Error).message}`)); }, options.titleTickMs ?? 4000);
    titleLoop.unref();
    startupLoops.add(titleLoop);
    let shuttingDown = false;
    // The mini view (M7 native mini window, docs/design/M7-native-mini.md): drawn from the server alone, so it stays current while
    // the app's page is hidden and throttled (another app in full screen); Stop and cards reach the page through frame replies.
    const appCapture = new AppCaptureControl(clock);
    let endingLostApp: Promise<void> | null = null;
    const endLostApp = async () => {
      if (endingLostApp) return endingLostApp;
      const s = appCapture.state;
      if (!s || !appCapture.lost()) return;
      endingLostApp = (async () => {
        const ended = await capture.endIfInactive(s.meetingId, s.source, () => appCapture.state === s && appCapture.lost());
        if (!ended || appCapture.state !== s || !appCapture.lost()) return;
        recording.get(s.meetingId)?.delete(s.source);
        liveView.ended(s.source, s.stopping);
        appCapture.ended(s.source, `${s.app.name} capture stopped because HearAlong's audio capture stopped; the microphone keeps recording.`);
        if (!s.stopping && s.message && liveView.has(s.source)) liveView.appMessage(s.message);
      })().catch(error => { console.warn(`Could not seal a disconnected app source: ${(error as Error).message}`); }).finally(() => { endingLostApp = null; });
      return endingLostApp;
    };
    const appCaptureSweep = setInterval(() => {
      // Helper-loss sealing runs on capture's chain without blocking the periodic callback.
      endLostApp().catch(error => console.warn(`Could not seal a disconnected app source: ${(error as Error).message}`));
    }, 1000);
    appCaptureSweep.unref();
    startupLoops.add(appCaptureSweep);
    startup.stopAppCapture = async () => { appCapture.stop(); await endingLostApp; };
    const segmentsTag = new SegmentsTag();
    /** The recording now, with only the sources of its own recording (a reloaded page's old sources are not). */
    const recordingNow = () => {
      return capture.recordingNow(source => liveView.has(source));
    };
    /** Speaker-labelled visible lines in the transcript's order, as the snapshot gives them. */
    const callSources = (meetingId: string) => capture.liveSources(meetingId).map(s => s.source).filter(isRemote);
    const labelledLines = (meetingId: string) => {
      const { speakers: { labelled, roleOf }, segments: visible, heldChunks } = appStore.displaySegments(meetingId,
        callSources(meetingId), clock());
      if (labelled) visible.sort(compareSegments);
      const speaker = (source: string, startMs: number, endMs: number) => { const role = roleOf(source, startMs, endMs); return role ? ROLE_LABEL[role] : null; };
      const paragraphBarriers = appStore.chunkParagraphBarriers(meetingId).map(({ startMs, speaker }) => ({ startMs, speaker }));
      return { labelled, roleOf, visible, heldChunks, speaker, paragraphBarriers };
    };
    /** For the page: how far the voices are and the people heard. Null for a meeting whose sound says nothing about voices. */
    const voicesOf = (meetingId: string) => {
      const view = voiceNames.view(meetingId), state = voiceJobs.state(meetingId);
      if (!view || !state) return { voices: voiceJobs.ready() && voiceJobs.possible(meetingId) ? { state: 'new' as const, show: false, people: [], reviewed: false, undo: false } : null, lines: undefined };
      return { voices: { state, show: view.show, people: view.people, reviewed: voiceNames.reviewed(meetingId), undo: voiceNames.canUndo(meetingId) }, lines: view.lines };
    };
    /** Display-only previews, annotated once for both response shapes. Retirement sees the finals in the same reply. */
    const displayPreviews = (meetingId: string, visible: ReturnType<typeof appStore.visibleSegments>, heldChunks: Set<string>, speaker: (source: string, startMs: number, endMs: number) => string | null) => {
      const annotate = <T extends Draft>(draft: T) => {
        const { meetingId: _meetingId, ...display } = draft;
        return { ...display, speaker: speaker(draft.source, draft.windowStartMs, Math.max(draft.coveredUntilMs, draft.windowStartMs + 1)) };
      };
      // A held mic final is not a terminal display outcome yet: keep its sealed grey tail alive.
      const chunks = drafts ? appStore.chunks(meetingId).map(c => heldChunks.has(c.id) ? { ...c, status: 'running' as const } : c) : [];
      // Decided hidden echoes, unlike held finals, own their audio interval and retire the preview.
      const rendered = new Set([...visible.map(s => s.chunkId),
        ...(!appStore.replay(meetingId) ? chunks.filter(c => c.status === 'completed').map(c => c.id) : [])]);
      const terminal = chunks.filter(c => ownsDisplayInterval(c, rendered));
      const display = {
        // A final may win even while sealWindow is finishing asynchronous frame cleanup, before the old stream is frozen.
        drafts: (drafts?.drafts(meetingId) ?? []).map(d => {
          const words = d.words.filter(w => !terminal.some(c => c.source === d.source && midpoint(w) >= c.startMs && midpoint(w) < c.startMs + c.seconds * 1000));
          return annotate({ ...d, words, text: wordText(words) });
        }),
        pending: (drafts?.pending(meetingId, chunks, rendered) ?? []).map(annotate),
      };
      const callSources = capture.liveSources(meetingId).map(s => s.source).filter(isRemote);
      if (!callSources.length) return display;
      const recording = capture.recordingNow();
      const clockMs = recording?.meetingId === meetingId ? recording.clockMs : appStore.audioEndMs(meetingId);
      const failed = new Set(chunks.filter(c => c.status === 'failed' || c.status === 'cancelled').map(c => c.id));
      const fromMs = callFinalsFromMs(display.drafts, display.pending.filter(p => !failed.has(p.chunkId)), clockMs);
      return filterPreviewEchoes(display.drafts, display.pending, callSources,
        appStore.recentCallWords(meetingId, new Set(callSources), fromMs), clockMs, failed);
    };
    /**
     * The recording now, for the mini view. `have` is the `paragraphsTag` of the page's last reply: the paragraphs it already holds
     * (the prefix before any paragraph that could join speech still awaiting a final). While they are unchanged, only the rest is sent, so a long
     * meeting's transcript is sent once and then only what changed at its end.
     */
    const liveModel = async (have: string | null = null) => {
      const now = recordingNow();
      if (!now) return { recording: null, mini: { native: liveView.native(), state: liveView.miniState() } };
      const { meetingId } = now;
      const { labelled, roleOf, visible, heldChunks, speaker, paragraphBarriers } = labelledLines(meetingId);
      // The whole meeting's paragraphs, grouped as the transcript groups them; the mini view scrolls back through them.
      const room = voiceNames.spokenBy(meetingId);
      const lines = visible.flatMap(s => {
        const line = { id: s.id, source: s.source, startMs: s.startMs, endMs: s.endMs, revision: s.revision, text: s.text, ...(labelled ? { speaker: speaker(s.source, s.startMs, s.endMs) } : {}) };
        return partsOf({ ...line, who: line.speaker ? undefined : room?.(s.id, false) });
      });
      const previews = displayPreviews(meetingId, visible, heldChunks, speaker);
      const { paragraphs: meeting, placements } = miniLog(lines, previews.drafts, previews.pending, appStore.captureGaps(meetingId), paragraphBarriers);
      // Names the first n paragraphs as they are now, in this recording: any change among them (a correction, a line hidden)
      // changes it, and so does a new recording, even of the same meeting (a page that held the last one starts afresh).
      const session = liveView.sessionId();
      const tag = (n: number) => `${session}.${n}.${createHash('sha1').update(meeting.slice(0, n).map(p => `${p.key}/${p.signature}`).join('\n')).digest('base64url').slice(0, 16)}`;
      // Preview barriers are temporary, and an inactive speaker's last paragraph is not open forever.
      // Include windows with no preview yet and held mic finals, not just the visible grey words.
      const awaiting = [
        ...previews.drafts.map(d => d.windowStartMs), ...previews.pending.map(p => p.windowStartMs),
        ...appStore.chunks(meetingId).filter(c => heldChunks.has(c.id) || c.status === 'queued' || c.status === 'running').map(c => c.startMs),
        ...appStore.heldFrames(meetingId).map(f => f.startMs),
      ];
      const horizon = awaiting.length ? awaiting.reduce((earliest, start) => Math.min(earliest, start)) : now.clockMs;
      const cacheable = paragraphCachePrefix(meeting, horizon);
      const held = Number((have ?? '').split('.')[1]);
      const from = Number.isInteger(held) && held >= 0 && held <= meeting.length && have === tag(held) ? held : 0;
      const paragraphs = meeting.slice(from).map(p => ({ key: p.key, signature: p.signature, speaker: p.speaker ?? null, text: p.segments.map(s => s.text).join(' ') }));
      // One preview slot per live source, the microphone first: its newest 20 words.
      const all = previews.drafts;
      const slots = now.sources.map(s => s.source).sort((a, b) => (a.startsWith('mic:') ? 0 : 1) - (b.startsWith('mic:') ? 0 : 1)).map(source => {
        const mine = all.filter(d => d.source === source);
        const text = miniPreviewWords(source, visible, all, previews.pending, 20, placements);
        const last = mine.at(-1);
        const role = labelled && last ? roleOf(source, last.windowStartMs, Math.max(last.coveredUntilMs, last.windowStartMs + 1)) : null;
        return { source, speaker: labelled ? (role ? ROLE_LABEL[role] : isRemote(source) ? 'Them' : 'Me') : null, text };
      });
      // The newest card not dismissed: a project card, or an other matter only when there is nothing else.
      const cards = (await boards.cards(meetingId)).filter(c => !c.dismissed).sort((a, b) => b.createdAt - a.createdAt);
      const newest = cards.find(c => c.type !== 'other') ?? cards[0];
      return {
        recording: { meetingId, session: liveView.sessionId(), clockMs: liveView.clockMs() ?? now.clockMs, stopping: liveView.stopping(), labelled: labelled || Boolean(room), room: Boolean(room),
          paragraphs, paragraphsFrom: from, paragraphsTag: tag(cacheable), drafts: slots, pending: previews.pending.map(p => ({ ...p,
            placements: placements.filter(r => r.chunkId === p.chunkId) })),
          card: newest ? { id: newest.id, type: newest.type, firstMs: newest.firstMs, text: newest.text } : null, notices: liveView.notices(now.sources) },
        mini: { native: liveView.native(), state: liveView.miniState() },
      };
    };
    const appStore = store;
    const appJobs = jobs;
    const speechRow = () => speechSetup.status().rows.find(row => row.id === 'speech')!;
    const speechReady = () => speechRow().state === 'ready' && !speechSetup.pending;
    /** For the top bar while no speech model runs yet: how far the download is, 0 to 100, or that it is paused or being checked. */
    const speechDownload = () => {
      const { state } = speechSetup.download;
      if (state.state === 'downloading') return { state: 'downloading', percent: Math.min(100, Math.floor(state.bytes / state.total * 100)) };
      return state.state === 'paused' || state.state === 'interrupted' ? { state: 'paused' } : state.state === 'checking' ? { state: 'checking' } : null;
    };
    const sample = new SampleMeeting(clock);
    /** Everything the page asks of the sample meeting. What is not here (recording, AI, files, deleting) does not exist for it. */
    const answerForSample = async (req: IncomingMessage, res: ServerResponse, action: string | undefined, params: URLSearchParams) => {
      const card = action?.match(/^board\/cards\/([a-f0-9-]{36})\/(dismiss|restore)$/);
      if (req.method === 'POST' && card) { send(res, 200, sample.setDismissed(card[1], card[2] === 'dismiss')); return; }
      if (req.method === 'POST' && action === 'actions') { send(res, 200, sample.ask(await json(req) ?? {})); return; }
      if (req.method !== 'GET') throw new HttpError(409, 'This is the sample meeting. Start a new recording for a meeting of your own.');
      switch (action) {
        case undefined: send(res, 200, sample.detail()); return;
        case 'segments': send(res, 200, { meetingId: SAMPLE_ID, captureGaps: [], paragraphBarriers: [], replay: null, drafts: [], pending: [], draftsAvailable: false, sources: [], shuttingDown,
          notices: [], stopSources: [], reveal: null, labelled: false, ...segmentsTag.delta(SAMPLE_ID, sample.segments(), params.get('have')),
          mini: { native: liveView.native(), state: liveView.miniState(), session: null, opensItself: settings.miniOpensItself },
          correction: { enabled: false, canBuild: null, glossary: null, building: null, state: null } }); return;
        case 'segment-location': {
          const id = params.get('id') ?? '';
          if (!sample.hasLine(id)) throw new HttpError(404, 'Line not found.');
          send(res, 200, { id }); return;
        }
        case 'notes': send(res, 200, sample.notes()); return;
        case 'notes.md':
          res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': downloadDisposition(sample.meeting().title, 'notes.md') });
          res.end(sample.notesMarkdown()); return;
        case 'actions': send(res, 200, sample.actions()); return;
        case 'board': send(res, 200, sample.board()); return;
        case 'plans': send(res, 200, sample.plans()); return;
        default: throw new HttpError(404, 'Not found.');
      }
    };
    const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
      let admitted = false;
      let releasePcm: (() => void) | undefined;
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
      try {
        if (`http://${req.headers.host}` !== origin) throw new HttpError(403, 'Unexpected host. Open the exact local URL printed by the server.');
        if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Cross-site requests are not allowed.');
        const url = new URL(req.url ?? '/', origin);
        if (req.method === 'GET' && staticFiles[url.pathname]) {
          const [path, type] = staticFiles[url.pathname];
          // The mini page also starts a session: the helper's web view opens it directly.
          if (['/', '/setup', '/setup.html', '/mini.html'].includes(url.pathname)) res.setHeader('Set-Cookie', `meeting_session=${token}; HttpOnly; SameSite=Strict; Path=/`);
          if (url.pathname === '/') {
            const neededReady = speechReady();
            // The sample can be opened while the speech model still downloads: then the app shows, not the setup page.
            if (!settings.sample && (!settings.setupSeen || (!neededReady && appStore.meetings().length === 0))) {
              res.writeHead(302, { Location: '/setup', 'Cache-Control': 'no-store' }).end(); return;
            }
          }
          // Chrome's Picture-in-Picture window holds the mini page in a frame of the app's own origin.
          if (url.pathname === '/mini.html') res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'");
          res.writeHead(200, { 'Content-Type': type.startsWith('image/') ? type : `${type}; charset=utf-8`, 'Cache-Control': 'no-store' });
          const snapshot = staticSnapshot.get(path)!;
          if ('error' in snapshot) throw snapshot.error;
          res.end(snapshot.bytes);
          return;
        }
        const cookies = (req.headers.cookie ?? '').split(';').map(value => value.trim());
        if (!cookies.includes(`meeting_session=${token}`)) throw new HttpError(403, 'Open the dashboard first to establish a local session.');
        if (req.method !== 'GET' && req.headers.origin !== origin) throw new HttpError(403, 'Mutations require the dashboard origin.');
        const restartRequest = req.method === 'POST' && url.pathname === '/api/restart';
        const mutation = req.method !== 'GET' && !restartRequest && url.pathname !== '/api/bye';
        // Reserve admission synchronously with restart: a body/preparation already in flight blocks acceptance, and no
        // mutation can slip in after acceptance. Reads and goodbye remain available during the graceful shutdown delay.
        if (restarting && mutation) { send(res, 503, { error: 'Restarting' }); return; }
        if (restarting && restartRequest) { send(res, 202, { restarting: true }); return; }
        if (closing) throw new HttpError(503, 'Server is shutting down.');
        if (mutation) { admissions++; admitted = true; }
        pruneDeletedMeetingState();
        // Open pages (the installed app's window, tabs): each says who it is with every request, and goodbye when it closes.
        const pageId = req.headers['x-page'];
        const pageSeq = Number(req.headers['x-page-seq']);
        // Without a number it is the capture program's, sent for that page: after the goodbye it does not open the page again.
        const late = () => typeof pageId === 'string' && (Number.isSafeInteger(pageSeq) ? pageSeq <= (departed.get(pageId)?.seq ?? -1) : departed.has(pageId));
        if (typeof pageId === 'string' && pageId.length <= 64 && !late()) {
          pages.set(pageId, Date.now()); seenPage = true;
          if (Number.isSafeInteger(pageSeq)) departed.delete(pageId);
          // Only an actual frame reclaims a recovering source; a page heartbeat does not prove it is still capturing.
        }
        if (req.method === 'POST' && url.pathname === '/api/bye') {
          const departedId = url.searchParams.get('page') ?? '';
          const lastSeq = Number(url.searchParams.get('seq') ?? NaN);
          pages.delete(departedId);
          if (departedId && departedId.length <= 64 && Number.isSafeInteger(lastSeq) && lastSeq >= 0) departed.set(departedId, { seq: lastSeq, at: Date.now() });
          if (appCapture.state?.pageId === departedId) {
            appCapture.stop();
            appCapture.ended(appCapture.state.source);
          }
          await leave(departedId);
          res.writeHead(204).end(); return;
        }
        if (req.method === 'GET' && url.pathname === '/api/setup') { send(res, 200, setupStatus()); return; }
        if (req.method === 'GET' && url.pathname === '/api/setup/ai/models') {
          const mode = url.searchParams.get('mode');
          if (mode !== null && mode !== 'local' && mode !== 'cloud' && mode !== 'off') throw new HttpError(400, 'Choose a valid AI mode.');
          if (cloud && mode === 'cloud') await loadCloudKeys();
          send(res, 200, { ...await ai.models(url.searchParams.get('refresh') === '1', mode ?? undefined), settings: { localMainModel: settings.localMainModel, localQuickModel: settings.localQuickModel, cloudMainModel: settings.cloudMainModel ?? settings.mainModel, cloudQuickModel: settings.cloudQuickModel ?? settings.quickModel }, recommended: RECOMMENDED_LOCAL_MODEL }); return;
        }
        if (req.method === 'POST' && url.pathname === '/api/setup/ai/notice') { await saveSettings({ cloudNotice: false }); send(res, 200, setupStatus()); return; }
        if (url.pathname === '/api/setup/ai/chatgpt') {
          if (req.method === 'POST') await ai.signIn();
          else if (req.method === 'DELETE') await ai.signOut();
          else throw new HttpError(405, 'Use POST or DELETE.');
          send(res, 200, setupStatus()); return;
        }
        if (req.method === 'POST' && url.pathname === '/api/setup/ai/chatgpt/cancel') { ai.cancelSignIn(); send(res, 200, setupStatus()); return; }
        if (req.method === 'PUT' && url.pathname === '/api/setup/ai') { const value = await json(req); if (cloud && value?.mode === 'cloud') await loadCloudKeys(); await ai.use(value); send(res, 200, setupStatus()); return; }
        if (url.pathname === '/api/setup/ai/keys' || url.pathname.startsWith('/api/setup/ai/keys/')) {
          if (!cloud) throw new HttpError(409, 'AI is off for this start.');
          await loadCloudKeys();
          if (req.method === 'GET' && url.pathname === '/api/setup/ai/keys') { send(res, 200, { keys: await keys.list(url.searchParams.get('fresh') === '1') }); return; }
          const provider = decodeURIComponent(url.pathname.slice('/api/setup/ai/keys/'.length));
          if (!isKeyProvider(provider)) throw new HttpError(404, 'Not found.');
          let reset: string[] = [];
          if (req.method === 'PUT') {
            const value = await json(req);
            await keys.add(provider, value && typeof value === 'object' ? value.key : undefined);
          } else if (req.method === 'DELETE') {
            await keys.remove(provider);
            reset = await ai.resetProvider(provider);
          } else throw new HttpError(405, 'Use PUT or DELETE.');
          // The new list goes back at once, so the dialog can offer the new models (or stop offering the removed ones).
          const models = await ai.models(true, 'cloud');
          send(res, 200, { keys: await keys.list(), models, reset }); return;
        }
        if (req.method === 'GET' && url.pathname === '/api/setup/speech-models') { send(res, 200, speechSetup.models()); return; }
        if (req.method === 'POST' && url.pathname.startsWith('/api/setup/')) {
          const action = url.pathname.slice('/api/setup/'.length);
          if (action === 'speech/use') {
            const value = await json(req);
            if (!value || typeof value !== 'object') throw new HttpError(400, 'Give the id of a speech model.');
            const disconnected = new AbortController();
            res.once('close', () => disconnected.abort());
            send(res, 200, await speechSetup.use(value.id, value.download === true, disconnected.signal)); return;
          }
          if (action === 'speech/choose-file') { send(res, 200, await speechSetup.chooseFile()); return; }
          if (action === 'speech/download') {
            const raw = await body(req, 16_384);
            let value;
            try { value = raw.length ? JSON.parse(raw.toString()) : {}; } catch { throw new HttpError(400, 'Provide valid JSON.'); }
            if (!value || typeof value !== 'object' || Array.isArray(value) || (value.use !== undefined && typeof value.use !== 'boolean')) throw new HttpError(400, 'use is true or false.');
            send(res, 200, await speechSetup.startDownload(value.use === true)); return;
          }
          if (action === 'speech/pause') { await speechSetup.download.pause(); send(res, 200, speechSetup.status()); return; }
          if (action === 'speech/cancel') { send(res, 200, await speechSetup.cancelDownload()); return; }
          if (action === 'recheck') { await Promise.all([speechSetup.recheck(), ai.recheck()]); send(res, 200, setupStatus()); return; }
          if (action === 'seen') { send(res, 200, await speechSetup.seen()); return; }
          throw new HttpError(404, 'Not found.');
        }
        if (url.pathname === '/api/setup/voices') {
          if (req.method === 'PUT') {
            const value = await json(req);
            if (typeof value?.on !== 'boolean') throw new HttpError(400, 'on is true or false.');
            await saveSettings({ speakerNames: value.on });
            voicesModel.apply();
          } else if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
          send(res, 200, voicesModel.status()); return;
        }
        if (url.pathname === '/api/settings') {
          if (req.method === 'PUT') {
            const value = await json(req);
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Give the settings to change.');
            // One setting or both; the others stay as they are.
            const change: Partial<typeof settings> = {};
            if (value.boardModel !== undefined) {
              if (!isBoardModel(value.boardModel)) throw new HttpError(400, 'boardModel is quick or main.');
              change.boardModel = value.boardModel;
            }
            if (value.autoAnswers !== undefined) {
              if (typeof value.autoAnswers !== 'boolean') throw new HttpError(400, 'autoAnswers is true or false.');
              change.autoAnswers = value.autoAnswers;
            }
            if (value.miniOpensItself !== undefined) {
              if (typeof value.miniOpensItself !== 'boolean') throw new HttpError(400, 'miniOpensItself is true or false.');
              change.miniOpensItself = value.miniOpensItself;
            }
            if (value.audioRetention !== undefined) {
              if (!isAudioRetention(value.audioRetention)) throw new HttpError(400, 'audioRetention is day, week, month or always.');
              change.audioRetention = value.audioRetention;
            }
            if ('mainModel' in value || 'quickModel' in value) throw new HttpError(400, 'Choose AI models through setup, not settings.');
            if ('speechModelPath' in value) throw new HttpError(400, 'Choose a speech model through setup, not settings.');
            if (value.setupSeen !== undefined) {
              if (typeof value.setupSeen !== 'boolean') throw new HttpError(400, 'setupSeen is true or false.');
              change.setupSeen = value.setupSeen;
            }
            if (!Object.keys(change).length) throw new HttpError(400, 'Give boardModel, autoAnswers, miniOpensItself, audioRetention or setupSeen.');
            // Saved one at a time, and applied only once saved: a failed save keeps the previous choice. Each change applies to
            // the settings as the save before it left them, so two changes made together both stay.
            await saveSettings(change);
            audioRetention.runInBackground();
          } else if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
          send(res, 200, { ...settings, boardModels: (['quick', 'main'] as const).map(id => ({ id, model: ai.current(id) })), aiMode: ai.mode(), aiForcedOff: !cloud, autoAnswersEnabled: ai.mode() !== 'off' && boards.enabled, boardEnabled: ai.mode() === 'cloud' && (boardGates || options.board != null) }); return;
        }
        if (url.pathname === '/api/audio-retention') {
          if (req.method === 'POST') {
            const value = await json(req);
            if (value.answer !== 'remove' && value.answer !== 'keep') throw new HttpError(400, 'Answer remove or keep.');
            audioRetention.answer(value.answer);
          } else if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
          send(res, 200, { notice: audioRetention.notice }); return;
        }
        if (url.pathname === '/api/live/apps' && req.method === 'GET') { send(res, 200, appCapture.requestList()); return; }
        if (url.pathname === '/api/live/app-capture' && req.method === 'GET') { await endLostApp(); send(res, 200, { state: appCapture.state, available: appCapture.available() }); return; }
        if (url.pathname === '/api/live/apps' && req.method === 'POST') {
          try { appCapture.report(await json(req)); } catch (error) { throw new HttpError(400, (error as Error).message); }
          send(res, 200, { ok: true }); return;
        }
        if (url.pathname === '/api/live/app-capture' && req.method === 'POST') {
          const value = await json(req);
          if (value?.pageId !== pageId) throw new HttpError(400, 'The app capture must belong to this page.');
          const now = recordingNow();
          const mic = now?.sources.find(s => s.source.startsWith('mic:'));
          const owner = mic && appStore.openRecordings().find(s => s.source === mic.source);
          let accepted;
          try { accepted = appCapture.start(value, now ? { meetingId: now.meetingId, recordingId: liveView.recordingId(), pageId: owner?.pageId ?? null, sources: now.sources.map(s => s.source), stopping: liveView.stopping() || shuttingDown } : null); }
          catch (error) {
            // The recording goes on with the microphone alone: the mini view and the hare say so, wherever the page is.
            if (now && liveView.recordingId() === value.recordingId && now.sources.every(s => s.source.startsWith('mic:'))) liveView.appMessage(`Recording the microphone only. ${(error as Error).message}`, 'microphone only');
            throw new HttpError(400, (error as Error).message);
          }
          if (accepted) {
            appStore.claimRecording(value.meetingId, value.source, value.pageId);
            liveView.frame(value.source, value.recordingId, 0, value.clockStart);
          }
          send(res, 200, { accepted }); return;
        }
        if (url.pathname === '/api/live/app-capture/stop' && req.method === 'POST') {
          const value = await json(req);
          if (typeof value.source !== 'string') throw new HttpError(400, 'Give the app source.');
          if (appCapture.state?.pageId === pageId) appCapture.stop(value.source);
          send(res, 200, { state: appCapture.state }); return;
        }
        if (url.pathname === '/api/live/app-capture/notice' && req.method === 'POST') {
          const value = await json(req);
          if (typeof value.source !== 'string' || typeof value.message !== 'string' || value.message.length > 600) throw new HttpError(400, 'Give source and message.');
          appCapture.notice(value.source, value.message);
          send(res, 200, { ok: true }); return;
        }
        if (url.pathname === '/api/live' && req.method === 'GET') { send(res, 200, await liveModel(url.searchParams.get('have'))); return; }
        if (url.pathname === '/api/live/capture' && req.method === 'GET') {
          // Only the capturing process renews this lease, never the Electron window poll.
          appCapture.heartbeat();
          const s = appCapture.state;
          if (s && !s.ended && (shuttingDown || liveView.stopping() || liveView.recordingId() !== s.recordingId || !appStore.openRecordings().some(r => r.source.startsWith('mic:') && r.meetingId === s.meetingId && r.pageId === s.pageId))) appCapture.stop();
          send(res, 200, { appList: appCapture.wantsList(), appCapture: appCapture.command() }); return;
        }
        if (url.pathname === '/api/live/window' && req.method === 'GET') {
          liveView.helperSeen();
          const now = recordingNow();
          // All the shell shows, in one reply: its small window, the hare, and the work that keeps it awake. Like /api/helper/status,
          // asking neither opens a page nor reserves work. `meeting` asks about one meeting's notes too.
          const asked = url.searchParams.get('meeting'), active = working();
          const about = asked && appStore.meetings().some(m => m.id === asked) ? asked : null;
          const written = about && !notesJobs.busy(about) ? await notesJobs.status(about) : null;
          send(res, 200, { show: Boolean(now) && liveView.miniState() === 'open', meetingId: now?.meetingId ?? null, session: now ? liveView.sessionId() : null,
            // After Stop the call's first sound may still be on its way when the microphone has ended: not over until the call is.
            saving: !now && liveView.stopping() && appCapture.command()?.recordingId === liveView.recordingId(), unsaved: liveView.unsaved(),
            recording: now ? { since: clock() - (liveView.clockMs() ?? now.clockMs), stopping: liveView.stopping(),
              call: appCapture.state && appCapture.state.recordingId === liveView.recordingId() ? appCapture.state.app : null,
              ...hareRecording(clock(), now.sources.map(s => ({ ...s, soundAt: capture.soundAt(s.source) })), liveView.callEnded(now.sources), liveView.notices(now.sources).includes(NOTICES.savingBehind)) } : null,
            writing: notesJobs.writing(), canWriteNotes: notesJobs.enabled && (options.notes !== undefined || ai.mode() !== 'off'),
            meeting: about ? { id: about, coming: stillComing(about), notes: !written ? 'running' : written.job ? 'failed' : written.notes ? 'written' : null } : null,
            work: helperStatus(pageOpen(), active, active ? helperWork() : undefined) }); return;
        }
        if (url.pathname.startsWith('/api/live/') && req.method === 'POST') {
          const value = await json(req);
          const now = recordingNow();
          const action = url.pathname.slice('/api/live/'.length);
          // Only for the recording now: a request about an earlier one, which may arrive late, does nothing.
          const current = Boolean(now) && liveView.current(value);
          if (action === 'stop') { if (current) { liveView.stop(now!.sources.map(s => s.source)); appCapture.stop(); } send(res, 200, { stopping: current }); return; }
          if (action === 'reveal') {
            if (typeof value.meetingId !== 'string' || typeof value.cardId !== 'string') throw new HttpError(400, 'Give meetingId and cardId.');
            liveView.reveal(value.meetingId, value.cardId); send(res, 200, { revealed: true }); return;
          }
          if (action === 'mini') {
            if (!['away', 'open', 'closed'].includes(value.action)) throw new HttpError(400, 'action is away, open or closed.');
            // Leaving the app opens the window by itself only when the user turned that on in Settings; by default only the
            // app's Mini view button opens it.
            if (current && (value.action !== 'away' || settings.miniOpensItself)) liveView.mini(value.action as MiniAction);
            send(res, 200, { state: liveView.miniState() }); return;
          }
          throw new HttpError(404, 'Not found.');
        }
        if (req.method === 'POST' && url.pathname === '/api/restart') {
          if (!canRestart) { send(res, 409, { error: 'Restart from Terminal' }); return; }
          if (working()) { send(res, 409, { error: 'Busy' }); return; }
          restarting = true; // Before 202 and before the response is flushed: another page cannot start new work.
          res.once('finish', () => {
            // Shutdown starts only after the restart response is flushed; HTTP does not await finish listeners.
            app.shutdown().then(() => (options.exit ?? process.exit)(0)).catch(error => {
              console.error(`Shutdown failed: ${(error as Error).message}`);
              (options.exit ?? process.exit)(1);
            });
          });
          send(res, 202, { restarting: true }); return;
        }
        if (req.method === 'GET' && url.pathname === '/api/helper/status') {
          // No X-Page from the helper: polling neither opens a page nor reserves a mutation admission.
          const active = working();
          send(res, 200, helperStatus(pageOpen(), active, active ? helperWork() : undefined)); return;
        }
        if (req.method === 'GET' && url.pathname === '/api/status') {
          const ready = fingerprint.ready();
          send(res, 200, { update: { ready, canRestart }, working: working(), config: speechSetup.runningConfig, speechDownload: speechDownload(), meetings: settings.sample ? [...appStore.meetings(), sample.meeting()] : appStore.meetings(), recording: capture.recording(), recordingAnywhere: recordingAnywhere(), shuttingDown, audioRetentionNotice: audioRetention.notice,
            queued: appStore.queuedCount(), transcriptionStorageError: appJobs.storageError, sttBackend: switchable ? switchable.backend : modelAvailable() ? 'test adapter' : 'unavailable',
            ai: ai.status(),
            capabilities: { microphone: true, systemAudio: false, cloudModels: ai.mode() !== 'off' && Boolean(quick), mainModel: ai.current('main'), correctionModel: quick ? ai.currentCorrection() : null, notesModel: notesRunner ? ai.current('main') : null, actionModel: actionRunner ? ai.current('main') : null, quickModel: quick ? ai.current('quick') : null, heavyModel: heavy ? ai.current('main') : null, participationScheduler: false, pdfExtraction: false },
          }); return;
        }
        // The sample meeting (sample-meeting.ts): "See a sample meeting" puts it in the list, "Remove the sample" takes it out.
        if (url.pathname === '/api/sample') {
          if (req.method === 'POST') {
            if (!settings.sample) { sample.reset(); await saveSettings({ sample: true }); }
            send(res, 200, { id: SAMPLE_ID }); return;
          }
          if (req.method === 'DELETE') {
            // Opened from the setup page and left there: with speech ready, or meetings of the user's own, setup is behind them.
            await saveSettings({ sample: false, ...(speechReady() || appStore.meetings().length ? { setupSeen: true } : {}) });
            sample.reset();
            send(res, 200, { removed: true }); return;
          }
          throw new HttpError(405, 'Method not allowed.');
        }
        if (req.method === 'GET' && url.pathname === '/api/search') {
          const query = (url.searchParams.get('q') ?? '').trim(), words = wordsOf(query);
          if (!enough(words) || query.length > 200) throw new HttpError(400, 'Search needs 2–200 characters.');
          const others = settings.sample ? [{ meeting: sample.meeting(), lines: sample.segments() }] : [];
          send(res, 200, { meetings: await searchMeetings(appStore, words, { others, callSources, now: clock, stopped: () => res.destroyed }) }); return;
        }
        if (req.method === 'POST' && url.pathname === '/api/meetings') {
          const value = await json(req);
          const title = typeof value.title === 'string' && value.title.trim() ? value.title.trim().slice(0, 120) : undefined;
          const projectId = typeof value.projectId === 'string' ? value.projectId : null;
          if (projectId) projects.get(projectId);
          // The page says when it made the name up (its dated name, autoTitle: true); a typed or older caller's name is the user's.
          const created = appStore.createMeeting(title, title === undefined || value.autoTitle === true);
          if (projectId) {
            projects.move(created.id, projectId, []);
            // A new meeting of the project: look for work finished in the repo since the last check (waits for an OK).
            if (projects.get(projectId).repoPath && tellRunner) files.finishedWork(projectId).then(() => changed(projectId), error => console.warn(`Repo check: ${(error as Error).message}`));
          }
          send(res, 201, { ...appStore.meeting(created.id) }); return;
        }
        if (url.pathname === '/api/projects') {
          if (req.method === 'GET') { send(res, 200, { projects: projects.list() }); return; }
          if (req.method === 'POST') {
            const value = await json(req);
            const repoPath = typeof value.repoPath === 'string' && value.repoPath.trim() ? value.repoPath.trim() : null;
            if (typeof value.fromMeetingId === 'string') {
              try { appStore.meeting(value.fromMeetingId); } catch { throw new HttpError(404, 'Meeting not found.'); }
              send(res, 201, await projects.createFromMeeting(value.fromMeetingId, value.name, repoPath, () => busy(value.fromMeetingId))); return;
            }
            send(res, 201, await projects.create(value.name, repoPath)); return;
          }
          throw new HttpError(405, 'Method not allowed.');
        }
        const memoryRoute = url.pathname.match(/^\/api\/projects\/([a-f0-9-]{36})\/(memory|memory\/undo|brief|tell|tell\/apply|files\/sync|repo\/check|captures\/[a-f0-9-]{36}\/dismiss|proposals|commits|proposals\/(?:accept-all|accept-each|reject-all)|proposals\/([a-f0-9-]{36})\/(accept|reject|reopen)|memory\/items\/([TDQ]-\d+)|inbox\/([a-f0-9]{64})\/(retry|dismiss))$/);
        if (memoryRoute) {
          const [, projectId, part, proposalId, verb, itemId, inboxHash, inboxVerb] = memoryRoute;
          projects.get(projectId);
          if (req.method === 'GET' && part === 'memory') {
            // Opening the Project tab reads outside edits and agents' notes, at most every 30 s (the file watcher covers the rest).
            if (clock() - (lastOpened.get(projectId) ?? 0) > 30_000) { lastOpened.set(projectId, clock()); files.touch(projectId, 0); }
            // Per item, for the Project tab: the meetings it came from, its unconfirmed "raised again" links, and the batch that made it (Undo).
            const info: Record<string, { meetings: string[]; unconfirmed: { event: string; batch: string; at: number; meetingId: string | null }[]; created: string | null; createdIn: string | null; createdUndone: boolean }> = {};
            for (const e of memory.events(projectId)) {
              const entry = info[e.item] ??= { meetings: [], unconfirmed: [], created: null, createdIn: null, createdUndone: false };
              if (e.source?.kind === 'meeting' && !e.undone && !entry.meetings.includes(e.source.meetingId)) entry.meetings.push(e.source.meetingId);
              if (e.op === 'create') { entry.created = e.batch; entry.createdIn = e.source?.kind === 'meeting' ? e.source.meetingId : null; entry.createdUndone = e.undone; }
              if (e.op === 'addSource' && !e.confirmed && !e.undone) entry.unconfirmed.push({ event: e.id, batch: e.batch, at: e.at, meetingId: e.source?.kind === 'meeting' ? e.source.meetingId : null });
              if (e.op === 'confirm' && e.ref) entry.unconfirmed = entry.unconfirmed.filter(u => u.event !== e.ref);
            }
            // The user's own changes of the last 15 s (not Accepts, which have their row's Undo), so a reload keeps their Undo.
            const accepted = new Set((appStore.db.prepare("SELECT batch FROM memory_proposals WHERE project=? AND batch IS NOT NULL").all(projectId) as { batch: string }[]).map(r => r.batch));
            // "plan ›": the newest plan linked to each item, from any meeting of the project.
            const plans = await planJobs.linkedPlans(projectId, appStore.meetings().filter(m => projects.projectOf(m.id) === projectId).map(m => m.id));
            send(res, 200, { items: memory.items(projectId), info, brief: memory.brief(projectId), proposals: proposals.list(projectId), files: files.state(projectId),
              captures: files.pendingCaptures(projectId), inbox: files.inboxNotices(projectId), stamp: memoryStamp(projectId),
              recent: memory.recentUserChanges(projectId, clock() - 15_000, accepted), plans }); return;
          }
          if (req.method === 'POST' && part === 'files/sync') { send(res, 200, await files.sync(projectId)); return; }
          if (req.method === 'POST' && part === 'repo/check') { const result = await files.finishedWork(projectId); changed(projectId); send(res, 200, result); return; }
          if (req.method === 'POST' && part.startsWith('captures/')) { files.dismissCapture(projectId, part.split('/')[1]); changed(projectId); send(res, 200, { dismissed: true }); return; }
          if (req.method === 'POST' && inboxHash) {
            if (inboxVerb === 'dismiss') files.dismissInbox(projectId, inboxHash); else { files.retryInbox(projectId, inboxHash); await files.sync(projectId); }
            send(res, 200, { inbox: files.inboxNotices(projectId) }); return;
          }
          if (req.method === 'GET' && itemId) {
            const item = memory.item(projectId, itemId);
            if (!item) throw new HttpError(404, 'No such item.');
            send(res, 200, { item, timeline: memory.timeline(projectId, itemId) }); return;
          }
          // The user's own changes in the app: recorded as the user's, confirmed, with the version check and a request id.
          if (req.method === 'POST' && part === 'memory') {
            const value = await json(req);
            if (!Array.isArray(value.changes)) throw new HttpError(400, 'Give a list of changes.');
            const changes = (value.changes as Change[]).map(c => c.op === 'confirm' ? c : { ...c, source: { kind: 'app' as const } }) as Change[];
            const result = memory.apply(projectId, { requestId: String(value.requestId ?? ''), actor: 'user', changes, expect: value.expect });
            changed(projectId);
            send(res, 200, result); return;
          }
          if (req.method === 'POST' && part === 'memory/undo') {
            const value = await json(req);
            // One transaction: an accepted proposal that is undone waits for an OK again.
            const result = transaction(appStore.db, () => {
              const undone = memory.undo(projectId, String(value.batch ?? ''), String(value.requestId ?? ''));
              return { ...undone, ...proposals.undone(projectId, String(value.batch)) };
            });
            changed(projectId);
            proposals.briefSoon(projectId, null);
            send(res, 200, result); return;
          }
          // The repo's recent commits, for "Source" on changes that came without one (read-only git log).
          if (req.method === 'GET' && part === 'commits') {
            const repo = projects.get(projectId).repoPath;
            send(res, 200, { commits: repo ? (await recentCommits(repo, 20).catch(() => [])).map(c => ({ hash: c.hash, subject: c.subject, at: c.at })) : [] }); return;
          }
          if (req.method === 'GET' && part === 'proposals') { send(res, 200, { proposals: proposals.list(projectId) }); return; }
          if (req.method === 'POST' && part === 'proposals/accept-all') {
            const value = await json(req);
            if (!Array.isArray(value.items) || !value.items.length) throw new HttpError(400, 'Give the proposals to accept.');
            const items = [];
            for (const i of value.items) items.push({ id: String(i.id), expect: i.expect, source: await acceptSource(projectId, i.source) });
            const batches = proposals.acceptAll(projectId, items, String(value.requestId ?? ''));
            changed(projectId);
            proposals.briefSoon(projectId, null);
            send(res, 200, { batches }); return;
          }
          // "Add all new" for one meeting: each new item on its own; stale ones are skipped (right-pane redesign §6.2).
          if (req.method === 'POST' && part === 'proposals/accept-each') {
            const value = await json(req);
            if (!Array.isArray(value.ids) || !value.ids.length) throw new HttpError(400, 'Give the suggestions to add.');
            const ids = value.ids.map(String);
            const cards = value.cards && typeof value.cards === 'object' ? Object.fromEntries(Object.entries(value.cards as Record<string, unknown>)
              .filter(([, list]) => Array.isArray(list)).map(([id, list]) => [id, (list as unknown[]).map(String)])) : {};
            const result = proposals.acceptEach(projectId, ids, String(value.requestId ?? ''), cards);
            changed(projectId);
            const first = Object.keys(result.batches)[0];
            if (first) proposals.briefSoon(projectId, meetingOfProposal(projectId, first));
            send(res, 200, result); return;
          }
          if (req.method === 'POST' && part === 'proposals/reject-all') {
            const value = await json(req);
            if (!Array.isArray(value.ids) || !value.ids.length) throw new HttpError(400, 'Give the proposals to reject.');
            proposals.rejectAll(projectId, value.ids.map(String));
            changed(projectId);
            send(res, 200, { rejected: value.ids.length }); return;
          }
          if (req.method === 'POST' && proposalId) {
            const value = await json(req);
            if (verb === 'accept') {
              const source = await acceptSource(projectId, value.source);
              await settleAnswer(projectId, proposalId);
              const result = proposals.accept(projectId, proposalId, { requestId: String(value.requestId ?? ''), changes: value.changes, expect: value.expect, source,
                ...(Array.isArray(value.cards) ? { cards: value.cards.map(String) } : {}) });
              changed(projectId);
              proposals.briefSoon(projectId, meetingOfProposal(projectId, proposalId));
              send(res, 200, result); return;
            }
            if (verb === 'reject') proposals.reject(projectId, proposalId); else proposals.reopen(projectId, proposalId);
            changed(projectId);
            send(res, 200, { proposal: proposals.get(projectId, proposalId) }); return;
          }
          if (req.method === 'POST' && part === 'tell') {
            if (!tellRunner) throw new HttpError(400, 'AI models are disabled (MEETING_CLOUD=0).');
            const value = await json(req);
            send(res, 200, await proposals.interpret(projectId, value.text, tellRunner)); return;
          }
          // Applying "Tell the project…": the user's own words, recorded as theirs with the sentence as the source.
          if (req.method === 'POST' && part === 'tell/apply') {
            const value = await json(req);
            const text = String(value.text ?? '').trim().slice(0, 1000);
            if (!text || !Array.isArray(value.changes)) throw new HttpError(400, 'Give the sentence and the changes to apply.');
            const changes = (value.changes as Change[]).map(c => c.op === 'confirm' ? c : { ...c, ...(c.op === 'create' || c.op === 'addSource' ? { confirmed: true } : {}), source: { kind: 'chat' as const, text } }) as Change[];
            const result = memory.apply(projectId, { requestId: String(value.requestId ?? ''), actor: 'user', changes, expect: value.expect });
            changed(projectId);
            send(res, 200, result); return;
          }
          if (req.method === 'GET' && part === 'brief') { send(res, 200, { brief: memory.brief(projectId), versions: memory.briefVersions(projectId) }); return; }
          if (req.method === 'PUT' && part === 'brief') {
            const value = await json(req);
            // Undo and "Use this one" bring back an earlier version as it was, with its own author (an AI text stays labelled AI).
            const brief = typeof value.restore === 'number' ? memory.restoreBrief(projectId, value.restore, value.basedOn ?? null)
              : memory.saveBrief(projectId, String(value.text ?? ''), 'user', { kind: 'app' }, value.basedOn ?? null);
            changed(projectId);
            send(res, 200, brief); return;
          }
          throw new HttpError(405, 'Method not allowed.');
        }
        const projectRoute = url.pathname.match(/^\/api\/projects\/([a-f0-9-]{36})$/);
        if (projectRoute && req.method === 'PATCH') {
          const value = await json(req);
          const project = await projects.update(projectRoute[1], { name: value.name, repoPath: value.repoPath === undefined ? undefined : value.repoPath || null, planAfterNotes: value.planAfterNotes });
          // Turning "Plan after the notes" off cancels only the waiting automatic runs; a running one and the user's own go on.
          if (value.planAfterNotes === false) await planJobs.settingOff(project.id);
          send(res, 200, project); return;
        }
        const match = url.pathname.match(/^\/api\/meetings\/([a-f0-9-]{36})(?:\/(.+))?$/);
        if (!match) throw new HttpError(404, 'Not found.');
        const [, meetingId, action] = match;
        if (meetingId === SAMPLE_ID && settings.sample) { await answerForSample(req, res, action, url.searchParams); return; }
        try { appStore.meeting(meetingId); } catch { throw new HttpError(404, 'Meeting not found.'); }
        if (req.method === 'GET' && action === 'audio') {
          await serveMeetingAudio(req, res, appStore, meetingId, url.searchParams.get('metadata') === '1', recordingAnywhere()); return;
        }
        if (req.method === 'GET' && !action) {
          const saved = appStore.chunks(meetingId);
          const retainedImport = saved.some(c => c.sampleRate === null && c.path);
          const chunks = saved.map(({ path: _path, hash: _hash, ...chunk }) => chunk);
          const projectId = projects.projectOf(meetingId);
          send(res, 200, { meeting: appStore.meeting(meetingId), chunks, retainedImport, audioEndMs: appStore.audioEndMs(meetingId), sourceSettings: appStore.sourceSettings(meetingId),
            project: projectId ? projects.get(projectId) : null, materials: rootsFor(meetingId),
            // Changes whenever the project's memory or what waits for an OK does, so the badge and pills update without the tab open.
            // Plans published and notes saved anywhere count too: Project's "plan ›" links may point elsewhere now.
            memoryStamp: projectId ? `${memoryStamp(projectId)}:${proposals.run(meetingId)?.id ?? ''}:${proposals.run(meetingId)?.state ?? ''}:${planJobs.publications}` : null }); return;
        }
        if (req.method === 'POST' && action === 'memory/update') { send(res, 202, await proposals.start(meetingId)); return; }
        if (req.method === 'GET' && action === 'memory/run') { send(res, 200, { run: proposals.run(meetingId), enabled: proposals.enabled }); return; }
        if (req.method === 'POST' && action === 'project') {
          const value = await json(req);
          const projectId = value.projectId === null ? null : typeof value.projectId === 'string' ? value.projectId : undefined;
          if (projectId === undefined) throw new HttpError(400, 'Give a projectId, or null for no project.');
          projects.move(meetingId, projectId, busy(meetingId), { useMeetingGlossary: value.useMeetingGlossary === true, also: () => proposals.withdrawMeeting(meetingId) });
          planJobs.publications++; // a meeting moved in or out changes which plans "plan ›" can open
          syncAnswers(meetingId); // its plan answers belong to the new project now (the old one's were withdrawn with the move)
          if (projectId) files.touch(projectId);
          send(res, 200, { project: projectId ? projects.get(projectId) : null }); return;
        }
        // "Delete this meeting…": what the confirmation names (and why it must wait, by the same checks as the deletion), then the
        // permanent deletion (delete-meeting.ts).
        if (req.method === 'GET' && action === 'deletion') {
          const segments = appStore.segments(meetingId);
          const cards = (await boards.load(meetingId)).cards.filter(c => !c.dismissed).length;
          let refusal = deletionWait(meetingId), copies = 0;
          if (!refusal) {
            try { copies = inspectMeetingDeletion(appStore, meetingId).evidenceCopiesElsewhere; }
            catch (error) { refusal = deletionRefusal(error); if (!refusal) throw error; }
          }
          send(res, 200, { durationMs: segments.reduce((end, s) => Math.max(end, s.endMs), 0), notes: Boolean((await notesJobs.status(meetingId)).notes),
            cards, refusal, copies }); return;
        }
        if (req.method === 'DELETE' && !action) {
          const wait = deletionWait(meetingId);
          if (wait) throw new HttpError(409, wait);
          try { appStore.deleteMeeting(meetingId); }
          catch (error) {
            const refusal = deletionRefusal(error);
            throw new HttpError(refusal ? 409 : (error as { status?: number }).status ?? 500, refusal ?? (error as Error).message);
          }
          boards.forget(meetingId);
          pruneDeletedMeetingState();
          audioRetention?.meetingDeleted(); // its older audio may have been counted in the keep-or-remove question
          planJobs.publications++; // "plan ›" links may have pointed at it
          send(res, 200, { deleted: meetingId }); return;
        }
        if (req.method === 'PATCH' && !action) {
          const value = await json(req);
          // A rename: { title } alone.
          if (value.title !== undefined && value.mode === undefined) {
            const title = typeof value.title === 'string' ? value.title.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120) : '';
            if (!title) throw new HttpError(400, 'A meeting needs a name.');
            appStore.rename(meetingId, title);
            send(res, 200, appStore.meeting(meetingId)); return;
          }
          if (!['periodic', 'manual', 'questions'].includes(value.mode)) throw new HttpError(400, 'Unknown participation mode.');
          const interval = numberInRange(value.intervalSeconds, 15, 600, 'Interval');
          appStore.updateMode(meetingId, value.mode as Mode, Math.round(interval));
          send(res, 200, appStore.meeting(meetingId)); return;
        }
        if (req.method === 'GET' && (action === 'transcript.md' || action === 'transcript.txt')) {
          const plain = action === 'transcript.txt';
          const raw = !plain && url.searchParams.get('mode') === 'raw';
          const suffix = plain ? 'transcript.txt' : raw ? 'transcript (raw).md' : 'transcript.md';
          res.writeHead(200, { 'Content-Type': `${plain ? 'text/plain' : 'text/markdown'}; charset=utf-8`,
            'Content-Disposition': downloadDisposition(appStore.meeting(meetingId).title, suffix) });
          let locale: string | undefined;
          try { locale = Intl.getCanonicalLocales(req.headers['accept-language']?.split(',')[0].split(';')[0] ?? [])[0]; } catch { /* use the Mac's locale */ }
          const room = voiceNames.spokenBy(meetingId);
          res.end(plain ? appStore.plainText(meetingId, room) : appStore.markdown(meetingId, raw ? 'raw' : 'corrected', locale, room)); return;
        }
        if (action === 'names') {
          if (req.method === 'POST') {
            const value = await json(req), id = (v: unknown): v is string => typeof v === 'string' && v.length <= 200;
            if (!value || typeof value !== 'object') throw new HttpError(400, 'Give a name to set.');
            if (value.action === 'name') {
              if (!id(value.who) || typeof value.name !== 'string') throw new HttpError(400, 'Give a person and their name.');
              send(res, 200, voiceNames.name(meetingId, value.who, value.name, Number.isInteger(value.join) ? value.join : undefined)); return;
            }
            if (value.action === 'said' || value.action === 'words') {
              const parts = Array.isArray(value.parts) ? value.parts.slice(0, 500) : [];
              const whole = (from: unknown, to: unknown) => Number.isInteger(from) && Number.isInteger(to) && (from as number) >= 0 && (to as number) > (from as number);
              const stretch = (p: any) => p && id(p.line) && ('first' in p ? whole(p.first, p.end === null ? p.first + 1 : p.end) : whole(p.from, p.to) && Number.isInteger(p.revision));
              if (!parts.length || !parts.every(stretch) || !(value.action === 'words' || value.who === null || id(value.who))) throw new HttpError(400, 'Give the words and who said them.');
              send(res, 200, value.action === 'words' ? { words: voiceNames.words(meetingId, parts) } : voiceNames.said(meetingId, parts, value.who)); return;
            }
            if (value.action === 'undo') { send(res, 200, { undone: voiceNames.undo(meetingId) }); return; }
            if (value.action === 'reviewed') { voiceNames.setReviewed(meetingId); send(res, 200, {}); return; }
            if (value.action === 'find') {
              if (!voiceJobs.want(meetingId)) throw new HttpError(409, 'The audio of this meeting is no longer here.');
              send(res, 202, {}); return;
            }
            throw new HttpError(400, 'Unknown action.');
          }
          if (req.method === 'GET') { send(res, 200, { earlier: voiceNames.earlier(meetingId) }); return; }
        }
        if (req.method === 'GET' && action === 'segment-location') {
          const id = appStore.citationSegment(meetingId, url.searchParams.get('id') ?? '');
          if (!id) throw new HttpError(404, 'Line not found.');
          send(res, 200, { id }); return;
        }
        if (req.method === 'GET' && action === 'segments') {
          // Only the transcript list is a delta; all live state still travels on every poll.
          const { labelled, visible, heldChunks, speaker, paragraphBarriers } = labelledLines(meetingId);
          const { voices, lines: spoken } = voicesOf(meetingId);
          const segments = visible.map(s => ({ id: s.id, startMs: s.startMs, endMs: s.endMs, text: s.text, originalText: s.originalText, edits: JSON.parse(s.edits),
            revision: s.revision, timing: s.timing, ...(labelled ? { source: s.source, speaker: speaker(s.source, s.startMs, s.endMs) } : {}),
            ...(spoken?.has(s.id) ? { who: spoken.get(s.id) } : {}) }));
          const delta = segmentsTag.delta(meetingId, segments, url.searchParams.get('have'));
          const replay = appStore.replay(meetingId);
          const now = clock();
          const glossary = projects.glossaryFor(meetingId);
          // Preserve the base segments wire response; the current UI translates its legacy disabled-runner hint to AI.
          const canBuild = options.heavy === undefined && ai.mode() === 'off' ? 'AI is off. Change it in AI settings.' : !heavy ? 'Needs cloud models (they are off).' : !rootsFor(meetingId).length ? 'Attach materials first.' : null;
          send(res, 200, {
            meetingId,
            captureGaps: appStore.captureGaps(meetingId), paragraphBarriers, voices,
            replay: replay ? { speed: replay.speed, positionMs: appStore.replayPositionMs(replay, now), durationMs: replay.durationMs, baseMs: replay.baseMs } : null,
            // Active recognizers and sealed display previews have separate lifetimes.
            ...displayPreviews(meetingId, visible, heldChunks, speaker),
            draftsAvailable: drafts?.available() ?? false,
            // Sources recording now, and whether each has been quiet for a minute (problem notices in the app and the mini view).
            sources: capture.liveSources(meetingId),
            // A quit has begun (the launcher's Quit, or SIGTERM): a recording page stops as if Stop were clicked.
            shuttingDown,
            // The mini view's state, the recording's problems (for the live chip) and a card asked for from the mini view.
            ...(() => {
              const now = recordingNow();
              const mine = now?.meetingId === meetingId;
              return { notices: mine ? liveView.notices(now.sources) : [], stopSources: mine ? liveView.stopped() : [],
                mini: { native: liveView.native(), state: liveView.miniState(), session: mine ? liveView.sessionId() : null, opensItself: settings.miniOpensItself },
                reveal: liveView.revealFor(meetingId) };
            })(),
            // Online meetings: speaker per line ("Me"/"Them", or null for unlabelled audio) and per draft source, in one fixed order.
            labelled,
            // While the transcript is empty, what its pane should say: whether the meeting has audio, and whether more text can still come.
            ...(visible.length ? {} : (() => {
              const chunks = appStore.chunks(meetingId); // read once; an import still uploading or probing has no pieces yet
              return { audio: { pieces: chunks.length, coming: importing.has(meetingId) || stillComing(meetingId), failed: chunks.some(c => c.status === 'failed') } };
            })()),
            ...delta,
            correction: { enabled: Boolean(corrector) && (options.quick !== undefined || ai.mode() !== 'off'), canBuild, glossary: glossary ? { version: glossary.version, origin: glossary.origin, terms: glossary.terms.length } : null,
              building: building.get(projects.scope(meetingId).glossaryScope) ?? null, state: corrector?.state(meetingId) ?? null },
          }); return;
        }
        if (req.method === 'POST' && action === 'notes') {
          if (options.notes === undefined && ai.mode() === 'off') throw new HttpError(409, 'AI is off. Change it in AI settings.');
          try { await notesJobs.start(meetingId); }
          catch (error) { throw new HttpError((error as { status?: number }).status ?? 500, (error as Error).message); }
          send(res, 202, { started: true }); return;
        }
        if (req.method === 'POST' && action === 'notes/cancel') {
          const value = await json(req);
          send(res, 200, await notesJobs.cancel(meetingId, value?.jobId)); return;
        }
        if (req.method === 'GET' && action === 'notes') {
          const status = await notesJobs.status(meetingId);
          // A tag beside each bullet linked to a project item (links.ts), read from memory as it is now; none without a project.
          const projectId = projects.projectOf(meetingId);
          const items = projectId ? itemsById(memory, projectId) : null;
          const tags = projectId && items && status.notes ? bulletTags(status.notes, meetingLinks(memory, projectId, meetingId, items), items) : {};
          send(res, 200, { ...status, tags, tagsProject: projectId, enabled: notesJobs.enabled && (options.notes !== undefined || ai.mode() !== 'off') }); return;
        }
        if (req.method === 'GET' && action === 'notes.md') {
          const status = await notesJobs.status(meetingId);
          if (!status.notes) throw new HttpError(404, 'No notes yet.');
          // The UI asks for the version it shows, so an export never silently carries different notes.
          const version = url.searchParams.get('version');
          if (version !== null && Number(version) !== status.notes.version) throw new HttpError(409, `These notes changed (now v${status.notes.version}); reload the Notes tab.`);
          res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': downloadDisposition(appStore.meeting(meetingId).title, 'notes.md') });
          res.end(notesMarkdown(status.notes, status.stale, status.coverage)); return;
        }
        if (req.method === 'GET' && action === 'actions') {
          send(res, 200, { jobs: actionJobs.list(meetingId), enabled: actionJobs.enabled && (options.actions !== undefined || ai.mode() !== 'off'), pausedUntil: actionJobs.paused(), web: ai.web,
            materials: rootsFor(meetingId).length > 0 }); return;
        }
        if (req.method === 'POST' && action === 'actions') {
          if (options.actions === undefined && ai.mode() === 'off') throw new HttpError(409, 'AI is off. Change it in AI settings.');
          const value = await json(req);
          // "Ask about this" / "Look into it" on a board card bind the job to that card (M4 decision 7).
          const bound = typeof value.cardId === 'string' && await boards.hasCard(meetingId, value.cardId) ? { origin: 'card' as const, cardId: value.cardId } : { origin: 'user' as const, cardId: undefined };
          try {
            // Card-bound selection actions cannot bypass the Board's revision guard (including Ask about this / Look into it).
            const selection = bound.cardId && !value.parentId && !value.retryOf ? await boards.selection(meetingId, bound.cardId) : value.selection;
            const { job, merged } = await actionJobs.submit(meetingId, { ...value, ...bound, selection }); send(res, merged ? 200 : 202, { job, merged });
          }
          catch (error) { throw new HttpError((error as { status?: number }).status ?? 500, (error as Error).message); }
          return;
        }
        const actionRoute = action?.match(/^actions\/([a-f0-9-]{36})\/(cancel|retry)$/);
        if (req.method === 'POST' && actionRoute) {
          try {
            if (actionRoute[2] === 'cancel') send(res, 200, { job: await actionJobs.cancel(meetingId, actionRoute[1]) });
            else { const { job } = await actionJobs.submit(meetingId, { retryOf: actionRoute[1] }); send(res, 202, { job }); }
          } catch (error) { throw new HttpError((error as { status?: number }).status ?? 500, (error as Error).message); }
          return;
        }
        // Plans (M7b): the page's view, Plan / Plan again, Cancel, Add to to-dos and its Undo, and Explore further.
        if (req.method === 'GET' && action === 'plans') { const page = await planJobs.page(meetingId); send(res, 200, { ...page, enabled: page.enabled && (options.plans !== undefined || ai.mode() !== 'off') }); return; }
        if (req.method === 'GET' && action === 'plans/runs') { send(res, 200, planJobs.submission(meetingId, url.searchParams.get('opId'))); return; }
        if (req.method === 'POST' && action === 'plans/runs') {
          if (options.plans === undefined && ai.mode() === 'off') throw new HttpError(409, 'AI is off. Change it in AI settings.');
          const started = await planJobs.start(meetingId, await json(req));
          send(res, started.replayed ? 200 : 202, started); return;
        }
        const planRunRoute = action?.match(/^plans\/runs\/([a-f0-9-]{36})\/cancel$/);
        if (req.method === 'POST' && planRunRoute) { send(res, 200, await planJobs.cancel(meetingId, planRunRoute[1])); return; }
        const planRoute = action?.match(/^plans\/(\d{1,6})\/(?:steps\/(p\d{1,2}\.s\d{1,2})\/(todo|undo)|plans\/(p\d{1,2})\/explore)$/);
        if (req.method === 'POST' && planRoute) {
          const [, version, step, verb, plan] = planRoute;
          const value = await json(req);
          if (plan) { const started = await planJobs.explore(meetingId, Number(version), plan, value); send(res, started.replayed ? 200 : 202, started); return; }
          send(res, 200, verb === 'todo' ? await planJobs.add(meetingId, Number(version), step, value) : await planJobs.undo(meetingId, Number(version), step, value)); return;
        }
        if (req.method === 'GET' && action === 'board') {
          const board = await boards.status(meetingId);
          // A tag on each card a confirmed link names (links.ts); none without a project.
          const projectId = projects.projectOf(meetingId);
          const items = projectId ? itemsById(memory, projectId) : null;
          const tags = projectId && items ? cardTags(meetingLinks(memory, projectId, meetingId, items), items) : {};
          send(res, 200, { ...board, tags, tagsProject: projectId, enabled: board.enabled && (options.board !== undefined || ai.mode() !== 'off') }); return;
        }
        if (req.method === 'POST' && action === 'board/scan') {
          if (options.board === undefined && ai.mode() === 'off') throw new HttpError(409, 'AI is off. Change it in AI settings.');
          if (!boards.enabled) throw new HttpError(400, 'AI models are disabled (MEETING_CLOUD=0).');
          if (ai.mode() === 'local' && recordingAnywhere()) throw new HttpError(409, 'The local Board waits until recording stops.');
          try { await boards.scanAll(meetingId); }
          catch (error) { throw new HttpError((error as { status?: number }).status ?? 500, (error as Error).message); }
          boardActive.add(meetingId); // keeps scanning until the backlog is covered
          send(res, 202, { started: true }); return;
        }
        if (req.method === 'PUT' && action === 'board/preset') {
          const value = await json(req);
          if (value.preset !== 'discussion' && value.preset !== 'lecture') throw new HttpError(400, 'Preset is discussion or lecture.');
          send(res, 200, { preset: await boards.setPreset(meetingId, value.preset) }); return;
        }
        const cardRoute = action?.match(/^board\/cards\/([a-f0-9-]{36})\/(investigate|dismiss|restore)$/);
        if (req.method === 'POST' && cardRoute) {
          try {
            if (cardRoute[2] === 'investigate') send(res, 202, { job: await boards.investigate(meetingId, cardRoute[1]) });
            else send(res, 200, { card: await boards.setDismissed(meetingId, cardRoute[1], cardRoute[2] === 'dismiss') });
          } catch (error) { throw new HttpError((error as { status?: number }).status ?? 500, (error as Error).message); }
          return;
        }
        if (req.method === 'GET' && action === 'materials/preview') {
          const p = url.searchParams;
          try { send(res, 200, await actionJobs.preview(meetingId, p.get('rootId') ?? '', p.get('path') ?? '', Number(p.get('from')), Number(p.get('to')))); }
          catch (error) { throw new HttpError((error as { status?: number }).status ?? 404, (error as Error).message); }
          return;
        }
        if (req.method === 'POST' && action === 'replay') {
          const value = await json(req);
          const speed = numberInRange(value.speed ?? 1, 1, 16, 'Speed');
          const sources = [...new Set(appStore.chunks(meetingId).map(c => c.source))];
          if (sources.length !== 1 || !sources[0].startsWith('file:')) throw new HttpError(400, 'Replay needs a meeting with exactly one imported file.');
          boardActive.add(meetingId);
          send(res, 200, appStore.startReplay(meetingId, sources[0], speed, clock())); return;
        }
        if (req.method === 'GET' && action === 'glossary') {
          const scope = projects.scope(meetingId).glossaryScope;
          send(res, 200, { glossary: projects.glossary(scope), scope: scope.startsWith('project:') ? 'project' : 'meeting', building: building.get(scope) ?? null }); return;
        }
        if (req.method === 'PUT' && action === 'glossary') {
          const value = await json(req);
          send(res, 200, projects.saveGlossary(projects.scope(meetingId).glossaryScope, cleanGlossary(value), 'user')); return;
        }
        if (req.method === 'POST' && action === 'glossary/build') {
          if (options.heavy === undefined && ai.mode() === 'off') throw new HttpError(409, 'AI is off. Change it in AI settings.');
          if (!heavy) throw new HttpError(400, 'AI models are disabled (MEETING_CLOUD=0).');
          if (!rootsFor(meetingId).length) throw new HttpError(400, 'Attach materials before building a glossary.');
          const scope = projects.scope(meetingId).glossaryScope;
          if (building.get(scope) && !building.get(scope)!.error) throw new HttpError(409, 'A glossary build is already running.');
          building.set(scope, { startedAt: clock() });
          const controller = new AbortController();
          const done = buildGlossary(meetingId, scope, controller.signal)
            .then(() => { building.delete(scope); }, error => { building.set(scope, { startedAt: clock(), error: (error as Error).message }); })
            .finally(() => { builds.delete(scope); });
          builds.set(scope, { controller, done });
          send(res, 202, { building: true }); return;
        }
        if (req.method === 'GET' && action === 'search') {
          const query = (url.searchParams.get('q') ?? '').trim();
          if (query.length < 2 || query.length > 200) throw new HttpError(400, 'Search needs 2–200 characters.');
          send(res, 200, await searchRoots(rootsFor(meetingId), query, pdfText)); return;
        }
        if (req.method === 'POST' && action === 'materials') {
          // Counted from the meeting check above (no await in between) until the row is written: deleting the meeting waits.
          addingMaterial.set(meetingId, (addingMaterial.get(meetingId) ?? 0) + 1);
          let root;
          try {
            const value = await json(req);
            if (typeof value.path !== 'string' || !value.path.trim()) throw new HttpError(400, 'Provide a file/folder path.');
            // "This project" materials by default when the meeting has a project; "This meeting" adds the meeting's own.
            const projectId = projects.projectOf(meetingId);
            const scope = value.scope === 'meeting' || !projectId ? meetingScope(meetingId) : projectScope(projectId);
            if (value.scope === 'project' && !projectId) throw new HttpError(400, 'This meeting is not in a project.');
            root = await projects.addRoot(scope, value.path.trim());
          } finally { const left = addingMaterial.get(meetingId)! - 1; if (left) addingMaterial.set(meetingId, left); else addingMaterial.delete(meetingId); }
          pdfText.warm([root]);
          send(res, 201, root); return;
        }
        if (req.method === 'DELETE' && action?.startsWith('materials/')) {
          projects.removeRoot(meetingId, action.slice('materials/'.length)); send(res, 200, { removed: true }); return;
        }
        if (req.method === 'POST' && action === 'retry') {
          appStore.assertAudioAvailable(meetingId);
          if (!modelAvailable()) throw new HttpError(400, 'No local model is available.');
          appStore.retryFailed(meetingId);
          appJobs.kick(); send(res, 200, { queued: appStore.queuedCount() }); return;
        }
        if (req.method === 'POST' && action === 'pcm') {
          if (!modelAvailable()) throw new HttpError(400, 'No local model is available.');
          // No queue limit here (imports have one): saving live audio must not depend on how far transcription has got.
          const source = String(req.headers['x-audio-source'] ?? '');
          if (!/^(mic|tab|app):[a-f0-9-]{36}$/.test(source)) throw new HttpError(400, 'Invalid audio source ID.');
          const appFrameAllowed = () => {
            const current = appCapture.command();
            return current?.source === source && current.meetingId === meetingId && current.recordingId === req.headers['x-recording'] && current.pageId === pageId && appStore.recordingSourceOpen(meetingId, source, current.pageId);
          };
          if (source.startsWith('app:') && !appFrameAllowed()) throw new HttpError(409, 'This call source has ended; start a new source.');
          if (source.startsWith('tab:') && appCapture.command()) throw new HttpError(409, 'An app is already recording the call.');
          if (source.startsWith('app:') && [...recording.get(meetingId) ?? []].some(other => other !== source && isRemote(other))) throw new HttpError(409, 'Only one call source can record at a time.');
          const sequence = numberInRange(req.headers['x-sequence'], 0, 1_000_000, 'Sequence');
          const sampleRate = numberInRange(req.headers['x-sample-rate'], 8000, 96000, 'Sample rate');
          const startMs = numberInRange(req.headers['x-start-ms'], 0, MAX_AUDIO_START_MS, 'Audio start');
          if (!Number.isInteger(sequence) || !Number.isInteger(sampleRate)) throw new HttpError(400, 'Sequence and sample rate must be integers.');
          if (sampleRate !== 16000) throw new HttpError(400, 'Live audio must be 16 kHz mono.');
          // Admitted headers prove the helper is alive even while its body or source queue is waiting.
          if (source.startsWith('app:')) appCapture.frame(source);
          // Protect in-flight bodies without reopening a source or clearing completion before validation/admission.
          receivingPcm.set(meetingId, (receivingPcm.get(meetingId) ?? 0) + 1);
          releasePcm = () => {
            const remaining = (receivingPcm.get(meetingId) ?? 1) - 1;
            if (remaining) receivingPcm.set(meetingId, remaining); else receivingPcm.delete(meetingId);
          };
          if (ai.mode() === 'local') { if (quick instanceof ModelRpc) quick.interrupt(); gate?.interrupt(); }
          const pcm = await body(req, 4 * 16000);
          if (!pcm.length || pcm.length % 4) throw new HttpError(400, 'A live frame holds at most 1 second of float32 audio.');
          for (let index = 0; index < pcm.length; index += 4) {
            const sample = pcm.readFloatLE(index);
            if (!Number.isFinite(sample) || Math.abs(sample) > 10) throw new HttpError(400, 'Invalid PCM sample.');
          }
          // A frame may update how the source is captured (for example, echo cancellation after adding a tab).
          const declared = String(req.headers['x-capture-settings'] ?? '');
          if (declared) {
            let parsed: unknown;
            // A 120-code-unit device label can occupy 720 ASCII bytes as JSON Unicode escapes.
            if (declared.length > 1024) throw new HttpError(400, 'Capture settings must be a small object.');
            try { parsed = JSON.parse(declared); } catch { throw new HttpError(400, 'Capture settings must be JSON.'); }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || JSON.stringify(parsed).length > 600) throw new HttpError(400, 'Capture settings must be a small object.');
            const clean = Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([k, v]) => /^[a-zA-Z]{1,40}$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v)).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 120) : v]));
            try { appStore.setSourceSettings(meetingId, source, clean); }
            catch (error) { throw new HttpError(503, (error as Error).message); }
          }
          // Optional metadata only: old pages still send exactly the same PCM body and need no capture clock.
          const captureWallMs = Number(req.headers['x-capture-wall-ms']);
          const fromWallMs = Number(req.headers['x-suspension-from']), toWallMs = Number(req.headers['x-suspension-to']);
          let discontinuities: unknown;
          const declaredDiscontinuities = String(req.headers['x-capture-discontinuities'] ?? '');
          try { if (declaredDiscontinuities.length <= 12000) discontinuities = JSON.parse(declaredDiscontinuities); } catch { /* optional metadata only */ }
          const timing = Number.isFinite(captureWallMs) && captureWallMs > 0 && captureWallMs < 8.64e15 ? { captureWallMs, discontinuities: captureDiscontinuities(discontinuities, pcm.length / 4),
            ...(Number.isFinite(fromWallMs) && Number.isFinite(toWallMs) && toWallMs >= fromWallMs
              ? { suspension: { fromWallMs, toWallMs } } : {}) } : undefined;
          let frame;
          try { frame = await capture.accept(meetingId, source, sequence, startMs, pcm, typeof pageId === 'string' && pageId.length <= 64 ? pageId : null, timing, source.startsWith('app:') ? appFrameAllowed : undefined); }
          catch (error) { throw new HttpError(error instanceof CaptureConflict ? 409 : 503, (error as Error).message); }
          lastPcmAt.set(meetingId, clock());
          recording.set(meetingId, (recording.get(meetingId) ?? new Set()).add(source));
          const left = late();
          if (left) await leave(pageId as string); // handled only after its page's goodbye: saved, and over again at once
          if (source.startsWith('app:')) appCapture.frame(source);
          boardActive.add(meetingId);
          const pending = Number(req.headers['x-pending']);
          const clockStart = Number(req.headers['x-clock-start']);
          const named = String(req.headers['x-recording'] ?? '');
          // A left recording's frame never takes the place of the one that may have begun since.
          if (!left) liveView.frame(source, /^[a-f0-9-]{36}$/.test(named) ? named : null, req.headers['x-pending'] !== undefined && Number.isInteger(pending) && pending >= 0 ? pending : null,
            req.headers['x-clock-start'] !== undefined && Number.isFinite(clockStart) ? clockStart : null);
          // A Stop asked from the mini view, and a quit, reach the page here: frames keep coming while a hidden page's timers are slowed.
          send(res, 201, { id: frame.id, sequence: frame.sequence, stop: liveView.stopFor(source), quit: shuttingDown }); return;
        }
        if (req.method === 'POST' && action === 'pcm/end') {
          const value = await json(req);
          const source = String(value.source ?? '');
          if (!/^(mic|tab|app):[a-f0-9-]{36}$/.test(source)) throw new HttpError(400, 'Invalid audio source ID.');
          const lastSequence = value.lastSequence === null ? null : numberInRange(value.lastSequence, 0, 1_000_000, 'Last sequence');
          if (value.unsaved === true && !capture.wasLeft(meetingId, source)) liveView.lost(source);
          let result;
          try { result = await capture.end(meetingId, source, lastSequence); }
          catch (error) { throw new HttpError(error instanceof CaptureConflict ? 409 : 503, (error as Error).message); }
          recording.get(meetingId)?.delete(source);
          if (!appStore.recordingUnended(meetingId)) appStore.recordingEnded(meetingId, clock());
          audioRetention.observe();
          liveView.ended(source, value.stopping === true);
          if (source.startsWith('app:')) {
            const message = typeof value.message === 'string' ? value.message.slice(0, 600) : undefined;
            appCapture.ended(source, message);
            if (message && value.stopping !== true && liveView.has(source)) liveView.appMessage(message);
          }
          send(res, 200, result); return;
        }
        if (req.method === 'POST' && action === 'upload') {
          if (!speechSetup.ffmpeg.found) throw new HttpError(400, 'Importing audio/video files needs FFmpeg. Open Settings › This Mac › Setup to check FFmpeg. Recording and transcription do not need it.');
          if (!modelAvailable()) throw new HttpError(400, 'No local model is available.');
          if (uploading) throw new HttpError(409, 'Another audio file is uploading.');
          importing.add(meetingId);
          appStore.recordingStarted(meetingId);
          uploading = true;
          const path = join(directory, 'imports', `${randomUUID()}.media`);
          let accepted = false;
          try {
            await mkdir(dirname(path), { recursive: true });
            const file = await open(path, 'wx', 0o600);
            let bytes = 0;
            try {
              for await (const chunk of req) {
                bytes += chunk.length;
                if (bytes > 256 * 1024 * 1024) throw new HttpError(413, 'Audio imports are limited to 256 MiB.');
                await file.writeFile(chunk);
              }
              await file.sync();
            } finally { await file.close(); }
            const duration = await probeDuration(path);
            if (appStore.queuedCount() + Math.ceil(duration / CHUNK_SECONDS) > 1000) throw new HttpError(429, 'Too much audio is queued; retry after processing.');
            const source = appStore.addMedia(meetingId, path, duration);
            accepted = true;
            appJobs.kick(); voiceJobs.want(meetingId); send(res, 201, { source, duration, chunkSeconds: CHUNK_SECONDS });
          } finally { uploading = false; importing.delete(meetingId); appStore.recordingEnded(meetingId, clock()); if (!accepted) await rm(path, { force: true }); }
          return;
        }
        throw new HttpError(404, 'Not found.');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Module errors may carry an HTTP status (e.g. 409 from projects); anything else is a bad request.
        const status = error instanceof HttpError ? error.status : typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 400;
        // A refusal the page can act on also says which (`code`), and a generation conflict what the page should show now (`current`).
        // Only the app's own errors (they carry a status) say this; a system error's code stays out of it.
        const { code, current, status: own } = (error ?? {}) as { code?: unknown; current?: unknown; status?: unknown };
        const detail = typeof own === 'number' ? { ...(typeof code === 'string' ? { code } : {}), ...(current !== undefined ? { current } : {}) } : {};
        const plansError = /^\/api\/meetings\/[^/]+\/plans(?:\/|$)/.test(req.url ?? '');
        if (!res.headersSent && !res.destroyed) send(res, status, { error: message, ...detail,
          ...(plansError ? { status, code: typeof detail.code === 'string' ? detail.code : status === 404 ? 'not found' : status === 409 ? 'conflict' : 'bad request' } : {}) });
        else if (!res.destroyed) res.end();
      } finally { releasePcm?.(); if (admitted) admissions--; }
    };
    const server = createServer((req, res) => {
      // Node HTTP does not await listeners; handleRequest owns the response and releases admissions in finally.
      handleRequest(req, res).catch(error => {
        console.error(`Request failed: ${(error as Error).message}`);
        res.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    });
    startup.closeHttp = async () => {
      closing = true;
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    };
    server.requestTimeout = 120_000;
    server.headersTimeout = 10_000;
    // Loopback: the page's 3 s refresh can reuse an idle socket at Node's default 6 s expiry.
    server.keepAliveTimeout = 65_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? Number(process.env.PORT ?? 4318), '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Cannot determine the local server address.');
    origin = `http://127.0.0.1:${address.port}`;
    const app = {
      url: origin, directory, store: appStore, jobs: appJobs, audioRetention, capture,
      /** The explorations' runtime and the shared quota cooldown, and the plans made with them (tests). */
      explorations, cooldowns, plans: planJobs, voiceNames, voiceJobs,
      /** What is running for a meeting, in words (a move waits for all of it). */
      busy,
      /**
       * A graceful quit: pages see `shuttingDown` and stop their recordings (uploads drain, sources end); after that, or after
       * `waitMs`, the server closes. A second call stops the waiting; the cleanup always completes.
       */
      async shutdown(waitMs = 20_000) {
        // A second request stops the waiting, never the cleanup: it gets the same close, which seals audio and ends workers.
        if (shuttingDown) { hurry = true; return app.close(); }
        shuttingDown = true;
        appCapture.stop();
        const until = Date.now() + waitMs;
        // Recording pages need time to see the flag and drain (including a first PCM body still arriving). Restarts also
        // retain their admission-guard grace; idle quits still run the full HTTP, save/seal, worker and write cleanup below.
        if (restarting || recordingAnywhere()) await new Promise(resolve => setTimeout(resolve, 2500));
        while (!hurry && capture.recording() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 250));
        await app.close();
      },
      /** One close, whoever asks and however often: every caller waits for the same complete cleanup. */
      close() {
        closed ??= closeOnce();
        return closed;
      },
    };
    let hurry = false;
    let closed: Promise<void> | undefined;
    async function closeOnce() {
      closing = true;
      clearInterval(appCaptureSweep);
      // Local scans/corrections waiting behind another job must defer before shutdown waits for their callers.
      const localRpcClosing = ai.mode() === 'local' ? settleAll([quick instanceof ModelRpc ? quick.close() : undefined, gate?.close()]) : undefined;
      localRpcClosing?.catch(() => {}); // Observe now; propagate below after the Board's callers have stopped.
      if (localRpcClosing) { if (correctionLoop) clearInterval(correctionLoop); clearInterval(boardLoop); }
      keys.seal(); // A key request still arriving is refused; the keys leave the Pi environment once admitted ones have finished.
      const aiClosing = ai.close(); // Abort probes before waiting for HTTP handlers that may be awaiting those probes.
      aiClosing.catch(() => {}); // Observe now; its own step below reports it.
      const failures = await runSteps('Shutdown', [
        () => {
          speechSetup.stopSwitches();
          return speechSetup.download.close().catch(error => console.warn(`Could not close speech download: ${(error as Error).message}`));
        },
        () => {
          audioRetention.close();
          clearInterval(retentionLoop);
          clearInterval(idleLoop);
          clearInterval(titleLoop); // a naming call in progress is joined below, before the model lane and the store close
        },
        // Requests in progress get 5 s to finish (an upload being saved); then their connections are closed.
        () => new Promise<void>(resolve => {
          const force = setTimeout(() => server.closeAllConnections(), 5000);
          server.close(() => { clearTimeout(force); resolve(); });
          server.closeIdleConnections();
        }),
        () => startup.stopBuilds?.(),
        () => { if (correctionLoop) clearInterval(correctionLoop); clearInterval(sweep); },
        // First, so that no waiting run is admitted as the jobs it waits for close; a running one is stopped (its process
        // groups ended) and keeps what it saved.
        () => explorations.close(),
        () => Promise.all([voiceJobs.close(), voicesModel.close()]), // before the store closes; an unfinished meeting goes on at the next start
        () => capture.close(), // waits for saves and seals in progress (also a lost call source's), before the store closes
        // Unended recordings stay durable and get the reconnect/abandonment protocol on the next start.
        () => { recording.clear(); audioRetention.observe(true); },
        () => drafts?.close(),
        () => notesJobs.close(),
        () => proposals.close(),
        () => files.close(),
        () => { clearInterval(boardLoop); return boards.close(); },
        () => titles.idle(),
        () => localRpcClosing,
        () => gate?.close(),
        () => aiClosing,
        () => keys.close(), // after the HTTP drain: an admitted key request has finished (a later one was refused)
        () => pdfText.close(), // waits for an extraction being stopped
        () => actionJobs.close(),
        () => quick?.close?.(),
        () => Promise.allSettled([...correctionTicks]), // the lane has answered or refused them; what they learned is saved first
        () => appJobs.close(),
        // Restore process-global decoder settings only after the existing audio work has stopped.
        () => speechSetup.close().catch(error => console.warn(`Could not close speech setup: ${(error as Error).message}`)),
        () => settingsFile.settled().catch(error => console.warn(`Could not save settings: ${(error as Error).message}`)),
        () => audioRetention.observe(true), // persist completed meetings' stop time, without scheduling any deletion
        () => appStore.close(),
        () => releasePiAdmission?.(),
        () => ai.releaseAgentDir(), // last: a Pi run still ending during shutdown kept HearAlong's folder
        release,
      ]);
      if (failures.length) throw failures[0]; // Everything is closed; the caller still learns that something went wrong.
    }
    audioRetention.runInBackground();
    return app;
  } catch (error) {
    // Stop every repeating loop before the first await, then join owned work before closing its store.
    // Unlike normal close there is no usable server to drain; preserve the startup error even if cleanup fails.
    for (const loop of startupLoops) clearInterval(loop);
    await runSteps('Startup cleanup', [
      () => startup.closeHttp?.(),
      () => setup?.stopSwitches(),
      () => aiSetup?.close(),
      () => apiKeys?.close(),
      () => setup?.download.close(),
      () => retention?.close(),
      () => startup.stopBuilds?.(),
      () => startup.explorations?.close(),
      () => startup.stopAppCapture?.(),
      () => startup.voiceJobs?.close(),
      () => startup.voicesModel?.close(),
      () => live?.close(),
      () => drafts?.close(),
      () => startup.notes?.close(),
      () => startup.proposals?.close(),
      () => startup.files?.close(),
      // Release queued local callers before joining board/correction work, as normal close does.
      () => startup.quick?.close?.(),
      () => startup.gate?.close(),
      () => Promise.allSettled([...correctionTicks]),
      () => startup.boards?.close(),
      () => startup.titles?.idle(),
      () => startup.pdfText?.close(),
      () => startup.actions?.close(),
      () => jobs?.close(),
      () => setup?.close(),
      () => startup.settings?.(),
      () => store?.close(),
      () => releasePiAdmission?.(),
      () => aiSetup?.releaseAgentDir(), // last: Pi runs still ending kept HearAlong's folder, as in normal close
      release,
    ]);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // Started by the installed app's helper: stop once its window has been gone for MEETING_IDLE_EXIT_S seconds and nothing runs.
  const idleSeconds = Number(process.env.MEETING_IDLE_EXIT_S ?? 0);
  const app = await startServer(idleSeconds > 0 ? { idleMs: idleSeconds * 1000, onIdle: reason => { console.log(lifecycleLines(idleStopMessage(reason))); stop(); } } : {}).catch(error => {
    if ((error as Error).message !== LEGACY_DATA_NOTICE) throw error;
    console.error(lifecycleLines(LEGACY_DATA_NOTICE));
    process.exit(1);
  });
  console.log(lifecycleLines(`HearAlong: ${app.url}\nData: ${app.directory}\nNo recording starts until you click Start microphone. No cloud model is connected.`));
  if (process.env.MEETING_OPEN_BROWSER === '1') {
    spawn('open', ['-a', 'Google Chrome', app.url], { stdio: 'ignore' }).on('error', error => console.warn(`Open ${app.url} manually: ${error.message}`));
  }
  function stop(signal?: string) {
    if (signal) console.log(lifecycleLines(`Received ${signal}: stopping.`));
    // Signal/idle callbacks cannot wait; shutdown drains recording work before the CLI exits.
    app.shutdown().then(() => process.exit(0)).catch(error => {
      console.error(lifecycleLines(`Shutdown failed: ${(error as Error).message}`));
      process.exit(1);
    });
  }
  // A quit lets a recording page stop first (up to 20 s); a second signal closes at once.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stop);
}
