# HearAlong: setup and details

Local speech recognition, selectable transcript text, draft notes, a live board, project memory, and evidence-linked plans. The release is a macOS app; source checkouts can also run in Chrome. Fixtures are fictional; recordings, personal materials, model weights, runtime databases, and saved AI sessions are not distributed.

## Setup and start

For the one-command release installer, upgrades and uninstall instructions, see [Getting started](../README.md#getting-started). Installed releases keep the app in `~/Applications/HearAlong.app` and meetings in `~/Library/Application Support/HearAlong/data/`. The following instructions run from a source checkout.

Requirements:
- Node.js ≥ 22.19.0 and npm.
- Google Chrome for the app. Browser checks and rehearsals require `MEETING_TEST_CHROME` pointing to a disposable Chromium executable; they never default to the user's browser.
- FFmpeg and ffprobe on PATH only to import audio/video files. Recording and transcription of HearAlong recordings do not need them.
- Speech recognition: Apple Speech, compact Parakeet Ultra via Core ML, or a compatible `transcribe-cpp` GGUF model. Supported GGUF families are Whisper, Parakeet, buffered Parakeet, Moonshine and Voxtral. Only a streaming model shows a live preview.
- Optional AI: Ollama or LM Studio on this Mac, or explicit consent to cloud models through Pi. A pinned Pi 1.3.0 is included and always used for tool-using tasks. Other commands prefer `MEETING_PI`, then a `pi` on PATH, then the bundled executable, and do not check that an external Pi is 1.3.0. Set `MEETING_PI` to the absolute path of `app/node_modules/.bin/pi` when diagnosing local mode. Accounts and enabled user extensions retain their existing agent-directory configuration. Calculations run JavaScript on HearAlong's bundled Node with bundled mathjs; nothing is installed or downloaded for them. In Cloud mode, web lookups are available when Pi's web-search package is already set up in Pi. HearAlong does not install it; otherwise web-only actions are hidden and Plans/Explore continue without web.

```sh
git clone https://github.com/Zihao-Qi/HearAlong.git
cd HearAlong/app
npm ci --ignore-scripts
# Optional native helpers (already included in desktop builds):
npm run build:apple-speech  # macOS 26+ SDK
npm run build:ultra         # Swift 6.3+; no model download at build time
npm start
```

In **Settings › This Mac › Setup › Speech model › Change** (or **Other options**), choose Apple Speech for US English, Mandarin Chinese (Simplified), or **Mandarin + English · 中英双语** (beta). macOS may download missing language assets on selection. Changes during recording take effect afterwards. An explicit `MEETING_MODEL_PATH` takes precedence.

Bilingual mode runs both Apple recognizers locally. It uses Mandarin script boundaries and timed English phrases to combine the readings. Because Apple’s partial results lack consistent word times, bilingual previews reprocess the current window about every two seconds; the final pass uses the saved window. This uses more processing power and may miss short switches or misrecognize names. Prefer the single-language modes for monolingual meetings.

**Parakeet Ultra (Core ML)** is optional. **Download & use** fetches the 632 MB compact model from Hugging Face into `models/parakeet-ultra-coreml` under the data directory, verifies SHA-256 checksums and installs it atomically. Closing the picker during download cancels it. No Chinese support. Both native engines run locally and use a second recognition pass for saved lines. To free Ultra storage, switch to another model, quit and remove only that model folder.

[Ultra by Moondream](https://huggingface.co/moondream/parakeet-ultra) is a post-trained [NVIDIA Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), [converted by FluidInference](https://huggingface.co/FluidInference/parakeet-ultra-coreml) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). HearAlong uses the unmodified standard encoder, decoder, joint and vocabulary with [AnySpeechRecognizer](https://github.com/mattt/AnySpeechRecognizer).

The setup page finds or downloads a speech model, checks optional FFmpeg for imports, and offers optional AI and microphone setup. If meetings exist only in `prototype/data` and `app/data` does not, startup refuses to create a replacement store until you move that folder to `app/data`. The release installer keeps data in Application Support and does not migrate a source checkout.

Open **http://127.0.0.1:4318** (not `localhost`: the server validates host and origin). Starting the server does not start recording. Use the microphone button only with everyone's consent; Ctrl+C stops the server. The root-level `Start HearAlong.command` starts the same server and opens Chrome; set `MEETING_CLOUD=0` in its environment to force AI Off for that start.

If a speech model goes missing later, existing meetings remain readable; use Settings › This Mac › Setup to restore speech. Missing FFmpeg only prevents importing audio/video files; recording and transcription still work. Advanced options: `MEETING_MODEL_PATH=/path/to/model.gguf` overrides the saved speech choice; Pi Voice settings are also discovered read-only. The unit tests and `app-check` below need neither speech weights nor a cloud account.

## Run the app (development)

On macOS with Node 22, install the server dependencies above, then run from `app/`:

```sh
cd desktop
npm ci --ignore-scripts
node node_modules/electron/install.js
npm start
```

This opens one HearAlong window without Chrome. The shell starts and stops the server; closing the window leaves it running until its idle stop. `HEARALONG_NODE` selects Node 22 (otherwise PATH); `MEETING_DATA_DIR` and `PORT` keep their server defaults. Chromium settings live beside the meetings folder in `Electron/`; startup and shutdown append to `logs/launcher.log` in the meetings folder. macOS calls this development build Electron when asking for microphone access. Meeting-app capture uses a headless Swift process. The local fake-audio check is `npm run check` in `desktop/` (macOS only; uses the parent app’s Playwright).

## Use

- Create a meeting, start the microphone, or replay a recording you supply. **Microphone + online call** offers a Chrome tab in browser mode, or an app playing sound in the desktop app. The desktop app requires macOS 26.0; its audio-tap implementation requires macOS 14.4. Use headphones to keep the call out of your microphone. Me/Them labels identify capture channels, not individual people. Settings › Microphone chooses the input and shows its level. Room mode, for in-person meetings, turns off echo cancellation and noise suppression; online capture keeps echo cancellation.
- Attach project materials by path. The app reads them for glossary generation, answers, and plans; attach only material you intend to share with the configured AI provider. File tools may read only the paths attached for that task, plus the memory snapshot and scratch folder in the boundary below.
- Select transcript text for explanation, lookup, calculation, or another question. Evidence checks verify that quotes occur in the text that feature checks, not that the underlying claims are true.
- Review draft notes, board cards, project-memory changes, and plans before relying on them. Plans are optional. A new project leaves "Plan after the notes" off; you can plan by hand. A pass can defer items or leave some uncovered, and it can quote a file or, when web tools are available, a web page as well as the transcript. Plans can add steps to project to-dos.
- A timestamp on a line can play the saved recording from that moment. Download the transcript with timestamps (Markdown), without timestamps (plain text), or as raw speech recognition. Settings control model choices, automatic Board answers (on by default), mini-window behavior, and audio retention.

## Privacy and optional AI

Choose **On this Mac**, **Cloud** or **Off** in Settings › AI (also in Setup). Main and Quick choices are saved separately for local and cloud AI. Audio and speech recognition always stay local.

Recording a chosen meeting app asks macOS for **System Audio Recording Only**, managed under System Settings › Privacy & Security › Screen & System Audio Recording. The headless capture process records only the app you select, not other apps or your screen. Its audio stays on this Mac and uses the same local transcription as the microphone.

- **On this Mac:** a bundled Pi extension discovers Ollama (`127.0.0.1:11434`) and LM Studio (`127.0.0.1:1234`). No model client is added to the server. Transcript text, materials, memory and tool results stay on this Mac. Pi runs offline, without user extensions, skills or provider keys in its environment, using an app-owned agent directory rather than user endpoint overrides or credential commands. Web lookups are unavailable. While any recording is in progress, the Board and glossary corrections wait; other AI jobs remain available. Discovery and both inference methods use direct, loopback-only transport, without environment proxies or redirects. Notes and inference check the model's measured loaded context, not its trained maximum; an unloaded model gets a one-word, one-token local warm-up before measurement, never meeting text. The suggested Ollama model is `qwen3.5:4b` (about 4 GB). Set its context length to 32k in Ollama's settings to raise the usable budget; a long meeting can still be refused and may need a larger measured context. Cold loading may take up to five minutes. Unknown loaded context gives configuration guidance; failed loading names the model and server, and over-limit input is refused rather than sliced. Local model work uses one shared lane (including sequential notes parts); cloud notes stay parallel. Ollama requests ask for thinking off by default, using the existing output allowance. That request field is not a user setting, and it does not describe LM Studio. Cold runs on `qwen3.5:4b` found thinking slower and less reliable for notes. An internal notes-only opt-in remains in the code, currently off: up to 16384 output tokens after reserving input and a 512-token margin, falling back to thinking off below 6144 available tokens. LM Studio requests are unchanged. Each notes part retains its 600-second limit after lane admission. See [context admission and verification limits](../docs/local-ai-context.md). Plans and tool-using actions need a tool-capable model.
- **Cloud:** after explicit consent to the chosen provider set, glossary correction sends glossary terms and recent final lines. Board scans send title, glossary, open cards, memory and recent speech. Up to five times a meeting, a high-confidence materials question can automatically start an Answer (switch off in Settings › AI); that job sends the action input, not only the scan. Notes send the entire final transcript (corrected and as heard). Actions send selected lines, nearby transcript, files read from that task's allowed folders, and a read-only memory snapshot that can include the project brief, history and saved notes from other meetings in the same project; Compute sends locally generated JavaScript output. Glossary builds send attached materials as read. Memory work sends memory items, cited meeting outcomes, memory-file additions and recent commit subjects/paths. Rewriting the brief, "Tell the project" and the repo finished-work check send the extra inputs in the [data table](../docs/architecture.md#what-each-feature-sends). Plans send notes, their cited transcript lines, memory and files read from that task's allowed folders. When web tools are available, web queries and addresses go to Pi's search/page services; fetched page text goes to the model. Pi may refresh its model catalog and provider credentials, and user-enabled extensions may contact external services. Setup can store a provider API key in this Mac's Keychain; adding one checks it against that provider's model-list endpoint. Pi sign-in is separate. The Google key screen says that on Google's free tier, Google may use what you send to improve its products. That notice is not a promise about retention or training.
- **Off:** no AI jobs or model calls. Recording, transcription, listening and exports work as usual. `MEETING_CLOUD=0` forces Off for this start without replacing a saved mode. Metadata discovery is performed during initial setup or when explicitly choosing/rechecking a model mode, not as an AI job.

New installs start with local models if available, otherwise Off; cloud is never silently selected. An existing install that finished setup and still lists cloud models keeps cloud access with legacy consent and a one-time Change…/Keep cloud notice. New providers require fresh consent; changes to the consented provider set cancel all active/warm cloud work. Recording pauses preserve Board/correction pending work without consuming failure retries. Pi telemetry and its version check are disabled in all modes; Pi makes no automatic internet requests in local mode. Speech/local-model downloads are separate setup operations; calculations need no additional installation or downloads. Calculations run JavaScript in a network-blocked sandbox. The [architecture data table](../docs/architecture.md#what-each-feature-sends) gives precise feature bounds.

### AI file and calculation boundary

In either AI mode, file tools read only the task's current attached meeting/project materials, any supplied read-only memory snapshot, and its scratch folder. A linked repository is readable only when also attached as material. Action snapshots can include project brief/history and saved notes from other meetings in the same project. Detaching a material removes it from later follow-up/retry launches. Materials are read-only; edits and outputs belong in scratch. Realpath checks prevent symlink escapes; file tools refuse regular files with multiple hard links under every root, and calculation code cannot create symlinks or hard links. Hidden/credential components, Pi sign-ins, Keychains and other HearAlong data are excluded even beneath broad attachments. Private-key basenames (such as `id_rsa`, `id_ed25519` and `_sk` variants), `*.env`/`*.env.*`, names containing secret/credential/password/token, and `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`, `*.jks`, `*.kdbx` and `*.ovpn` are refused even when explicitly attached; public-key `.pub` suffixes are allowed unless another exclusion applies ([`material-exclusions.ts`](pi-extensions/material-exclusions.ts)). Recursive searches refuse trees containing excluded/sensitive descendants, symlinks, unreadable directories, or more than 20,000 entries: search a smaller permitted folder or read a permitted file. HearAlong's own Node search runs `grep` and `find` without downloading rg/fd. It never reads ancestor/global ignore files, so those rules do not filter results; a descendant `.gitignore` causes refusal like any hidden descendant ([`node-search.ts`](pi-extensions/node-search.ts)). Web tools require HTTP(S) URLs and reject direct localhost, loopback, unspecified, private and link-local destinations, including alternate IP spellings. A public-looking hostname can still resolve to a private address (DNS rebinding); the hook does not resolve DNS. Local-file fetches are blocked, and web tools' cloned repositories are not readable unless attached. Calculation roots whose real paths contain a quote, backslash or newline must be renamed or detached; ordinary file-tool attachment remains available.

Tool tasks use bundled Pi with an explicit tool list and ignore project-local Pi resources regardless of inherited trust. JavaScript calculation calls run sequentially in fresh Node processes and cannot start programs or workers, with no networking (including Unix sockets), and no clipboard, Spotlight, preferences, AppleEvents, Keychain or Pi-sign-in access, and no permission to signal other processes. Calculations use a Seatbelt profile with no read access to task scratch, materials, memory snapshots or home contents, except explicitly selected installed runtime files; no file writes are allowed except `/dev/null`. Only Node, its shared libraries, startup system locations, the runner and maths dependencies are readable. Calculation code gets no general allowance for `/opt/homebrew/Cellar`, `/private/etc` or `/dev`. The sandbox still allows other macOS system services by default apart from the named restrictions on clipboard, Spotlight, preferences, AppleEvents and Security. The sandbox is not around Pi itself: trusted user extensions retain account permissions, and a later extension hook can rewrite approved arguments. Enable only extensions you trust. In Cloud mode, file-tool results and JavaScript output can be sent to the consented provider.

Calculations use the bundled maths library without installation or downloads. Node's permission model additionally restricts filesystem APIs to runner/library reads, but native APIs such as Node 22 SQLite are confined by Seatbelt too. Node 22 permissions do not control networking: Seatbelt is the network and cross-process signal boundary. Read task materials through Pi's file tools, not calculation code. Child processes, workers, native addons, WASI and inspector access are disabled. Numbers are IEEE doubles unless using mathjs BigNumber or fractions. The child environment is allowlisted to `LANG`, `LC_*` and `TZ` only. V8 old space is capped at 256 MB; a parent-side watchdog samples macOS physical footprint against 512 MB, including compressed pages and Buffer/ArrayBuffer storage. Code waits for the first valid memory check. After each sample under the limit, the process group may run for up to 250 ms; it pauses if the next check is overdue and resumes only after another valid sample under the limit. Failed, missing or timed-out checks are retried while paused. Paused time counts toward the wall-clock limit; a timeout says memory could not be checked only if code was never sent or no valid sample arrived in the last 5 seconds. Otherwise it is an ordinary timeout. Excess memory kills the group. The watchdog is not a hard allocation quota: readings take time, so fast allocation can pass 512 MB before the next check stops it. File metadata outside the data folder can remain visible. This is not an OS container.

Cloud AI runs Pi from HearAlong's own folder (`<data>/pi-agent`), signed in with Sign in with ChatGPT or API keys, never from your own Pi sign-in. When listed, cloud defaults are `openai/gpt-6.1-sol` (Main/correction) and `openai/gpt-6-luna` (Quick), but do not authorize cloud use on their own. Advanced overrides `MEETING_HEAVY_MODEL`, `MEETING_CORRECTION_MODEL`, `MEETING_QUICK_MODEL`, `PLAN_MODEL` and `EXPLORE_MODEL` cannot bypass the active mode or cloud consent.

The app's runtime data lives in `data/`, or `MEETING_DATA_DIR`: SQLite records, live-recording audio, imports, notes, tool scratch, and AI session logs. The default `data/` directory is Git-ignored. A custom `MEETING_DATA_DIR` is not ignored unless you exclude it yourself. When a project is linked to a repository, rendered memory is also written to `project-memory/` in that repository (brief, items, source meeting titles and history). The app does not add a Git ignore rule there, so those files can be committed or synced. Audio retention defaults to one day after completed processing, or a week, a month, or always. It expires eligible `.f32` live-recording files under `data/audio/<meeting id>`, not imported media. Older recordings can wait for a one-time keep-or-remove choice before that timer applies. Transcripts and notes are retained. `npm run delete-meetings` prints a dry run until `--yes`, but always finishes previously committed pending deletions. It keeps project memory and its Undo, and it can leave saved notes copies inside other meetings' action snapshots. Shared imports that are still referenced, and imports nothing references, are not removed by that command. Do not publish runtime folders, repository memory, or logs.

Quote checks are counted locally in `data/metrics/quote-checks.json`: per feature (board, notes, plans, actions), model id and ISO week, how many model claims passed the evidence check and how many failed, by a fixed list of reasons (such as `quote_not_found` or `no_citation`). The file holds counts only, never quotes, text, meeting ids, paths or times finer than a week, and it never leaves the Mac. `node --experimental-strip-types scripts/quote-metrics.ts [file or data folder] [--json]` prints the share that failed per feature and model; it only reads.

## Public repository guard

Run `npm run guard:install` from `app/` to set the absolute main-tree `.githooks` path for every worktree, including older revisions (requires Git and Node.js).
Keep your ignored `private/public-denylist.txt` in the main working tree; linked worktrees share it, and missing/unreadable/empty lists block commits and pushes.
Hooks check identities, added lines/paths, refs, commit/tag messages, runtime/media/environment files and files over 2 MB; fix staged changes or rewrite offending commits/tags before pushing.

## Checks

Run from this directory:

```sh
npm test
npm run check                 # tsc --noEmit
npm run lint                  # browser JS, type-aware TS promise/import rules, and shell checks
MEETING_TEST_CHROME=/path/to/disposable/chromium node --experimental-strip-types scripts/app-check.ts
# Full isolated suite (Node, npm, FFmpeg/ffprobe and test Chromium must be installed):
MEETING_TEST_CHROME=/path/to/disposable/chromium npm run checks -- /path/to/new-output-dir
```

`npm run lint` also checks `src/`, `scripts/` and `test/` for promises nobody awaits or handles, and enforces import boundaries: browser code imports no server, script, test or `node:` modules; server code imports no scripts, tests or model SDKs; only the two speech workers load the native speech library; only the files named in `eslint.config.js` start processes. These are static checks of import statements, not a sandbox.

The full runner runs at most two suites at once, each under `nice -n 19` with a 20-minute timeout (`MEETING_CHECK_TIMEOUT_S=<seconds>` changes it; CI allows 30 minutes). Each suite has its own temporary directory; timeout cleanup finishes group escalation and removes only that suite's detached test browsers before reusing its slot. Suites start longest first, by the CI times in `run-checks.ts`; `MEETING_CHECKS_SHARD=k/n` runs only shard k of n (CI runs the browser suites as four shards, and plans-check as two tasks per window size), and `npm run checks -- --plan` prints the planned tasks without running them. Logs, screenshots and `summary.txt` stay in the output directory, including each suite's seconds and the leftover test-browser count. HOME, HF_HOME and temporary state are isolated there; npm is offline, Pi is a metadata-only stand-in, model calls fail, and Node fetch/browser requests are loopback-only (Node redirects are checked before each hop). The runner generates fictional WAV audio, so a fresh checkout needs no untracked recording or speech weights. Most of those browser checks import `./scripts/check-env.ts` themselves, so the same guards apply when the script is run directly. `scripts/plans-check.ts`, `scripts/progress-check.ts`, `scripts/progress-fix1-check.ts` and `scripts/progress-fix2-check.ts` do not. The full runner preloads the guard for those four. Run one alone as `MEETING_TEST_CHROME=/path/to/disposable/chromium node --experimental-strip-types --import ./scripts/check-env.ts scripts/plans-check.ts …` (the same import for the progress scripts). Without it, `plans-check.ts` can use the ordinary Playwright cache and start its server without this isolation boundary.

`app-check` uses headless Chrome with disposable profiles, a temporary database and a free port. It checks installability and service-worker recovery when the local server stops and restarts. It makes no model calls. `board-focus-check.ts` exercises mini-card reveal and keyboard focus across periodic refreshes.

Other included tools:
- `npm run smoke:stt`: creates a synthetic speech clip with macOS `say`, then checks real local recognition. Requires a model and FFmpeg.
- `npm run smoke:browser`: UI smoke check with generated fictional audio, scripted speech recognition and fake streaming drafts; requires `MEETING_TEST_CHROME`, not a model or prior speech-smoke run.
- `scripts/plans-fixtures-build.ts`: regenerates the fictional Plans page fixtures. The unit suite checks that generated data stays current.
- `scripts/plans-check.ts`, `plans-lifecycle-check.ts`, `notes-ui-check.ts`, `m9a-page-check.ts`, `transcript-notes-page-check.ts`, and `audio-retention-check.ts`: browser/domain checks using temporary or fictional data.
- Layout, mini, replay, and transcription tools document their required input arguments in their source. Supply only your own or synthetic recordings/stores; no private input is bundled.

Calculation regressions run offline with `node --experimental-strip-types --import ./scripts/check-isolation.ts --test test/calculate.test.ts test/calculate-split.test.ts`. The mathjs-specific checks skip explicitly until the pinned dependency has been installed as part of app packaging; other calculation checks need no additional packages.

Closing the window lets HearAlong finish its work, then quit by itself. While that background work runs, the app shows a waveform menu bar icon with the work's name, Open HearAlong, and Quit HearAlong (with confirmation before stopping work); the icon is hidden whenever a HearAlong page is open or no work remains.

App-audio checks (macOS, no real taps or permission prompts): `sh scripts/app-audio-swift-check.sh` and `MEETING_TEST_CHROME=/path/to/disposable/chromium node --experimental-strip-types scripts/app-audio-check.ts`. The browser check builds a temporary headless capture process with `APP_AUDIO_TESTING` and sets `HEARALONG_FAKE_APP_AUDIO=1`; both are required for synthetic input. The production builder never defines this flag, so an environment variable cannot accidentally enable fake audio in the installed app.

## Rehearse supplied audio

```sh
npm run rehearse -- /path/to/synthetic-mic.wav --from 0:00 --minutes 1
npm run rehearse -- /path/to/synthetic-mic.wav --them /path/to/synthetic-call.wav --from 0:00 --minutes .5
npm run rehearse -- --open /path/to/REPO_NAME/app/artifacts/rehearsal/runs/RUN_FOLDER
```

The visible Chrome session plays an uncompressed PCM or IEEE-float WAV as its microphone in real time; a new recording is started deliberately by this command. Cloud models are off unless `--with-models` is supplied. Each run uses a free port and a separate store under `artifacts/rehearsal/runs/`, never the ordinary app database. Profiles and trimmed WAVs are removed on exit; run data is kept so it can be reopened. Symlinks and hard-linked run files are refused.

`rehearsal-check.ts <mic.wav> [them.wav]` is an optional longer integration check using a 10-minute input offset; provide synthetic WAVs long enough for that offset and the subsequent minute. It is not part of `npm test`.

## Main modules and limits

`src/store.ts` owns SQLite state and durable audio; `live.ts`/`drafts.ts` manage capture and previews; `recognizer.ts` isolates native speech recognition in a child process. Notes, actions, board, projects, memory, and plans live in the corresponding `src/` modules. `public/` contains the browser UI; `launcher/` contains the headless Swift capture process and audio tests.

Meeting-app capture keeps the audio processes present at Start; if the app replaces or adds audio helper processes mid-call, stop and add the call again to include them (changes are logged locally, not retapped automatically). Imports are limited to 256 MiB; queued audio to 1,000 chunks. Material search is bounded and reports unreadable sources. Speech recognition and AI can mishear names, notation, conditions, and assignments. Verify important decisions against the recording and source materials.
