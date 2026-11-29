# Benchmarks

Public measurements of HearAlong's local transcription. The method below is written by hand. The results section is regenerated from the raw JSON by `npm run bench:report`; do not edit it by hand.

## Method

### Corpus

The set is the AMI Meeting Corpus, the official Full-corpus-ASR **SC** (unseen evaluation) meetings:

`ES2004a` `ES2004b` `ES2004c` `ES2004d` `IS1009a` `IS1009b` `IS1009c` `IS1009d` `TS3003a` `TS3003b` `TS3003c` `TS3003d` `EN2002a` `EN2002b` `EN2002c` `EN2002d`

Two microphone conditions, both 16 kHz mono 16-bit WAV:

- **Mix-Headset** — the close-talk headset mix.
- **Array1-01** — one far-field array microphone, the published channel closest to a person sitting in the room.

AMI Meeting Corpus, CC BY 4.0. Carletta et al., "The AMI Meeting Corpus", 2005. Licence: https://creativecommons.org/licenses/by/4.0/

Annotations: `https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip`

Audio: `https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/<ID>/audio/<ID>.<Mix-Headset|Array1-01>.wav`

Files land in `app/artifacts/bench/ami/` (`download/`, `annotations/words/`, `audio/<ID>/`), which is git-ignored. Set `HEARALONG_BENCH_DIR` to replace `app/artifacts/bench` as the root (`$HEARALONG_BENCH_DIR/ami` and `$HEARALONG_BENCH_DIR/results`). SHA-256s are written to `ami/manifest.json`. A complete file, one whose hash is already recorded, is not downloaded again.

### Reference words

For each meeting, read `annotations/words/<ID>.<A-D>.words.xml` (NITE XML, ISO-8859-1 unless the declaration says UTF-8). The reference is every speaker's `<w>` element, ordered by start time, then speaker letter, then end time. Drop `punc="true"` tokens, `trunc="true"` (truncated) words, and every element that is not `<w>` (`vocalsound`, `disfmarker`, `gap`, and the rest). A time window is half-open on the AMI clock: keep a word whose start is `>= from` and `< to`.

### Custom-normalized WER

Accuracy is **custom-normalized WER**, not directly comparable to published Whisper/NIST scores. The policy below is custom, not a standard English equivalence normalizer; its implementation is identified by `normalizer` (`hearalong-2` currently; missing means `hearalong-1`) and the scoring commit. Re-scoring retains the original transcription commit, dirty state, model, machine, audio time and wall time, and adds `rescoredFrom`, `rescoredAt`, `scoringCommit` and `scoringDirty`.

WER = (substitutions + deletions + insertions) / N, where N is the number of reference words after normalization. A corpus figure sums the counts across sessions and divides once. It is not the mean of the per-session rates.

The same normalizer is applied to the reference and to the hypothesis:

1. Unicode NFKC. Curly apostrophes (U+2018, U+2019, U+201A, U+201B, U+2032, U+2035, U+02BC) become `'`. Hyphens U+2010 and U+2011 become `-` (NFKC does not fold them).
2. First join AMI letter-sequence tokens: only single letters each followed by `_`, optionally ending in a lowercase plural `s` (`T_V_` → `tv`, `L_C_D_` → `lcd`, `T_V_s` → `tvs`). Check the lowercase plural suffix before lowercasing the token; then lowercase and replace `-` and other `_` with a space, so `well-known`, `uh-huh`, and `uh_huh` still split.
3. Other characters that are not a letter, digit, or word-internal apostrophe become a space. An apostrophe with a letter or digit on both sides stays (`don't`). Neighbors split rather than glue (`3.14` becomes two tokens, and so does `2,000`).
4. Map lowercase tokens from British to American spelling using OpenAI Whisper's vendored `english.json` (`programme` → `program`, `colour` → `color`), plus explicit `recogniser(s)` → `recognizer(s)` entries absent from that dictionary. Unlisted words stay unchanged. Source commit and MIT licence are recorded in `app/scripts/bench/vendor/README.md`.
5. A token of only digits whose integer value is 0–9999 becomes English words with no "and" (`2` and `two` match, `101` is `one hundred one`, `0` is `zero`). Leading zeros use that integer (`007` is `seven`). A larger digit string stays as digits (`10000`).
6. Remove the fillers `uh`, `um`, `hmm`, `mm`, `mhm`, `ah`, `eh`, `oh`. After the hyphen split, the pairs `uh huh` and `mm hmm` are removed together, so `uh-huh` does not leave a `huh`. A lone `huh` stays.
7. Collapse whitespace.

Limits: ordinals (`2nd`) and decades (`1990s`) are not expanded; decimal and thousands punctuation splits numbers before expansion (`3.5` → `three five`, `2,000` → `two zero`). Years expand as cardinals, leading-zero sequences lose their zeros, and numbers above 9999 stay digits. British “and” and contraction variants are not equated. Filler removal is lossy (`oh no` matches `no`). Formatting differences can therefore count as recognition errors, and distinct utterances can normalize identically.

### File custom-normalized WER

`npm run bench:wer` transcribes each selected WAV with the same store, queue, and local recognizer as `scripts/transcribe-file.ts` (the original file is read in place). The hypothesis is the final segments' text, joined in time order. The reference is the whole meeting. Raw JSON is `app/artifacts/bench/results/wer-<timestamp>.json`: per-session counts, totals, requested sessions × mics, failed and unfinished chunk counts, wall time, and audio duration. Both runners record the selected model file's basename, SHA-256 and byte size (hashed once before measurement), git commit and dirty flag, Node version, macOS version, chip (`sysctl -n machdep.cpu.brand_string`), RAM (`hw.memsize`) and logical cores (`hw.logicalcpu`). The selected model path is fixed for the whole run. Dirty source is refused unless `--allow-dirty` is passed; that state is recorded and never pooled with clean runs.

Benchmark settlement waits for every chunk to become terminal, including scheduled automatic retries, with a 30-minute deadline after queueing the file (or stopping live capture). Exhausted failures, cancelled chunks, or unfinished chunks mark the run as an error, not a completed repetition. This is an opt-in benchmark path; `transcribe-file.ts`'s CLI output is unchanged.

### Single-speaker breakdown

Use the same word-level minimum-edit alignment as overall WER, with diagonal, deletion, then insertion tie-breaking. A normalized reference word is crosstalk if its time interval strictly overlaps any word from another speaker. Per speaker, gaps of at least 1.5 s split turns; turns of at most two normalized words are short. Single-speaker WER excludes both overlapping words and short turns. Insertions belong to the reference word before them; leading insertions belong to the first word (none for an empty reference). Each category stores S, D, I, hits and N per session. The diagnostic chunk-edge category marks words starting within 1 s, inclusive, of a 20 s boundary; it does not exclude words from single-speaker scoring. The crosstalk deletion share is overlapping deletions divided by all deletions. Categories are not disjoint.

### Individual-headset model-file check

`bench:fetch -- --mic Headset` fetches the individual channels for the same 16 SC meetings. `bench:ihm -- --allow-dirty` uses `annotations/corpusResources/meetings.xml` to map each speaker to a headset channel, and `annotations/segments/<ID>.<A-D>.segments.xml` for clips. Each clip uses that speaker's headset and reference words whose start falls in the half-open segment, with the same word filtering as above. A single loaded `LocalRecognizer` transcribes all clips directly, without 20 s chunking or stitching, through the existing STT worker (including its standard recovery policy). Saved `work/ihm/<stamp>/clips.jsonl` records hypotheses, segment bounds, both scores and recovery diagnostics. Corpus WER sums the clip counts, including empty-reference clips, rather than aligning across segment boundaries.

This is a check of the Q8 model file against NVIDIA's published **10.14% AMI WER** for `parakeet-unified-en-0.6b` (offline, Open ASR Leaderboard, whisper-normalizer 0.1.12), not an exact reproduction. Our normalizer is not whisper-normalizer: number formatting, filler removal and contraction handling differ. NVIDIA's segmentation may differ from AMI's segments file. The check reports both `hearalong-2` and the old `hearalong-1` WER in a separate `ihm` cohort.

### Preview lag and final lag

`npm run bench:live` plays one WAV excerpt in real time through the real page and server, using the rehearsal tool: a disposable headless Chromium (`MEETING_TEST_CHROME`), a temporary data folder under `app/artifacts/rehearsal/runs`, and an ephemeral port. It does not use the user's browser profile, the app's `data` folder, or port 4318.

The excerpt starts at `--from` (M:SS on the AMI clock) and lasts `--minutes` (default 10). The live reference is the same half-open window. The live custom-normalized WER compares the saved final transcript of that window with the AMI reference for the same window. A live run with no spoken-to-visible final samples is an error run.

The headline is spoken to visible. The report gives p50, p95, max, and the number of samples.

**When the audio was spoken.** The fake microphone plays the WAV in real time. Each PCM upload carries `X-Capture-Wall-Ms`, the wall time of that frame's first sample (`captureWallMs` in `public/pcm-worklet.js`, sent by `public/app.js`). `X-Start-Ms` is that sample's meeting time. A later position in the frame was spoken at `captureWallMs + (meetingMs - startMs)`, the sample offset the worklet already adds (`index * 1000 / sampleRate`). `spokenAt` in `scripts/bench/snapshot.ts` applies that sum. A position on a boundary between two frames uses the later frame. A position more than 1 ms past every frame, or in a gap between frames, is left unmapped, and that sight is left out of the lag. The unit test in `test/bench.test.ts` checks a fictional frame: the first sample, a sample 500 ms in, the frame's end, the next frame, the 1 ms rounding slack, a gap, and a missing, zero, or non-numeric capture header. That test is the check of the mapping. A discontinuity listed inside a frame stays linear; this rehearsal plays the file straight through.

**When the text is visible.** Before navigation, the harness installs a `MutationObserver` in the page. It reads `#transcript .para[data-kind="active"] .preview-text` for the grey draft and each `#transcript .para[data-kind="final"] span[data-id]` for one saved segment. Those are the nodes `scripts/m9a-page-check.ts` and `scripts/listen-check.ts` already use. The observer stamps `Date.now()` in the page, the same clock as `X-Capture-Wall-Ms`. A copy every 100 ms, and a push on each new sight, brings the stamps back to the runner. The JSON field `clockOffsetMs` is the page clock minus the Node clock, taken at the midpoint of one round trip. Both lag ends are page timestamps, so the subtraction leaves that offset unused.

- **Preview lag** — each time a grey draft row's `data-end` moves forward, the visible time minus the spoken time of that new end. The row is one `data-key`. A repeat, a retraction, or silence that leaves `data-end` where it is adds no sample. A jump across a silent stretch is timed to the new end, so the silence is not added on top. Pending rows stay in the pending layer and out of this draft.
- **Final lag** — the first time each saved segment's `span[data-id]` is visible, minus the spoken time of that segment's end. `segmentNode` in `public/app.js` sets `data-id` and does not set an end. The paragraph's `data-end` is the end of the whole paragraph, so a segment does not use it. When the span has no `data-end`, the harness maps the span id to `endMs` from the segments snapshot it already polls (the same response that feeds `LagMeter`; each poll's `segments` carry `id` and `endMs`). A later poll overwrites the same id. A segment the snapshot never listed is left out. A second segment that joins an existing paragraph is its own span, so it is its own sample, at the time that span first appears. A later redraw of the same id adds nothing. Headline final `n` counts segments, the same unit as the diagnostic final `n`.

`visibleLags` in `scripts/bench/snapshot.ts` turns the sights into those samples. The unit test in `test/bench.test.ts` feeds it fictional sights: a draft that grows, a repeat, a retraction, a jump across silence, the same sights out of order, a final segment, a second sight of that segment, a segment whose end has no frame, and a paragraph whose second segment appears later with no end on the span (the end comes from a fictional snapshot). Reversing those sights gives the same samples.

**Diagnostic: reached server to available on server.** The run still feeds `LagMeter` (`scripts/lag-meter.ts`). Zero is the PCM upload's HTTP 201. Appearance is the segments snapshot, polled every 250 ms. Preview samples are growth of a draft's `coveredUntilMs`. Final samples are the first time a segment id appears. The report places this table under the spoken-to-visible headline. It is the server path.

**Sanity check.** Spoken-to-visible includes framing and the page, so a headline median should not beat the matching diagnostic median. If the headline preview or final p50 is more than 250 ms below its diagnostic p50, the JSON field `warning` records that and the run prints it on stderr. The run still finishes and still writes the result. A side with no samples is not compared. The same unit test checks the 250 ms boundary, including a headline that is lower and one that is not.

### Resources

Every 1 s, `ps -axo pid=,ppid=,pcpu=,rss=,command=` samples the Node process that hosts the server, and every descendant whose command is `stt-worker.ts` or `stt-stream-worker.ts` plus processes those workers spawn (the decoder). Chrome is a descendant and is not counted as a speech worker. When both the final-text worker and the preview worker are alive, one sample sums them. CPU is sampled macOS `ps %cpu`: a **decaying average over up to a minute**, not instantaneous or one-second interval utilization. **100% = one core**; values can exceed 100% and are not normalized to the whole machine. Averaging history changes when workers restart. RSS from `ps` is kilobytes, stored as bytes. The report gives mean, p95, and sampled max for each role; one-second sampling can miss short-lived processes and true peaks. Sampling starts once recording is up and continues while the tail is still being transcribed.

### Calls through speakers

`npm run bench:call` measures a call heard through speakers, through the shipped live path: the real page and server, the server's echo cancellation worker (WebRTC AEC3 + far-end-gated DTLN-aec by default, with capture-time alignment and reference waiting), the read-time echo rule that hides doubled Me lines, and the Me and Them paragraphs. The app is not changed: the microphone is a file played in real time, and the native capture helper is replaced by a stand-in that speaks its protocol.

**Pairs.** Five fixed pairs of AMI individual-headset speakers (`bench:fetch -- --mic Headset`). In each pair the near speaker ("Me") and the far speaker ("Them") come from different meetings, so they share no headset bleed. The pairs, with the simulated echo delay and level:

| Pair | Near (Me) | Far (Them) | Echo delay | Echo level |
| --- | --- | --- | --- | --- |
| 1 | ES2004a B | IS1009a A | 30 ms | -6 dB |
| 2 | IS1009a D | TS3003a A | 50 ms | -8 dB |
| 3 | TS3003a D | EN2002a C | 70 ms | -9 dB |
| 4 | EN2002a B | ES2004b D | 100 ms | -10 dB |
| 5 | ES2004b A | IS1009b C | 120 ms | -12 dB |

**Talk states.** Each pair plays 6 s of silence, six 20 s blocks, then 4 s of silence (130 s). The blocks repeat far only (echo only), near only, and double talk. Each speaker's complete AMI segments (1 to 13 s, at least four words) are packed into their blocks in corpus order, 0.3 s after the block start, ending at least 0.6 s before its end, with 0.35 s gaps and 10 ms fades. Each speaker is scaled to the same speech level (0.06 RMS over 10 ms blocks with sound). Reference words move with their audio. The lead lets the call source start before anyone speaks.

**Simulated echo.** The microphone is the near speaker plus the far speaker as a speaker in a room would return it: a one-pole 3 kHz low-pass for the speaker, then a fixed room response (a direct path; reflections at 4, 9 and 17 ms with gains 0.4, -0.25 and 0.15; and one tap per millisecond from 20 to 80 ms, gain 0.06 decaying with a 20 ms time constant, signs from a fixed seed), delayed by the pair's echo delay. The echo is set to the pair's level below the near speaker (whole-file power), and white noise at -65 dBFS is added from a fixed seed. If any sample would pass 0.9, the microphone and the call audio are scaled down together. The room response and the pairs are the same in every run (`ROOM_VERSION` in `scripts/bench/call-mix.ts`, stored in each result).

**Control, AEC3-only and raw.** By default each pair is played twice (`--condition echo|aec3|control|raw|both|all`, default `both`, which runs `echo` and `control`; `all` runs `echo`, `aec3`, `control`, and `raw`; the order rotates across pairs so no condition always runs first). The **control** uses the same microphone without the echo: the same near speech, the same noise, the same common scale, and the same call source played through the same path, so echo cancellation still runs with nothing to cancel. The **aec3** condition uses the exact same microphone with the simulated echo and the same call source as `echo`, but disables DTLN-aec (`dtln: false`) so only WebRTC AEC3 runs. The **raw** condition uses the exact same microphone with the simulated echo and the same call source as `echo`, but the server runs with echo cancellation off (`echo: null`) while the read-time echo text rule stays on. Comparing the four conditions separates what the echo does from what AEC3 and gated DTLN-aec do:

- **echo vs control** — the residual echo left behind by the default canceller (AEC3 + gated DTLN-aec), any damage to the near speaker, and any near words the echo rule hides, with the difficulty of the near speech itself removed.
- **echo vs aec3** — the incremental gain of far-end-gated DTLN-aec over WebRTC AEC3 alone on the same echo-mixed microphone.
- **echo vs raw** — the canceller's net effect: how much better or worse Me is with echo cancellation on (`echo`) than with echo cancellation off (`raw`) on the same echo-mixed microphone.
- **raw vs control** — the echo itself: the effect of the simulated echo and read-time echo rule on Me when echo cancellation is off, relative to the no-echo control.

Each condition is its own result file and its own cohort, never pooled; the report places conditions from the same batch side by side.

**What is played.** The rehearsal tool plays the microphone file in real time as the page's fake microphone (a disposable headless Chromium, an ephemeral port, a fresh data folder per pair). A stand-in for the native meeting-app capture (`scripts/bench/call-helper.ts`) speaks the helper's HTTP protocol to the server: it announces one app, and the run starts recording through the real call menu (**Microphone + online call**, then that app). The helper then sends the far speaker's clean audio as the `app:` source in one-second float32 frames, each once its last sample has been played, with `X-Capture-Wall-Ms` set to when its first sample played (the moment the microphone file started, plus its position) and `X-Start-Ms` from the recording's clock start, as the native helper does. So the echo in the microphone trails the call audio by the pair's delay plus the browser's own capture latency.

**Scoring.** After the recording settles, the run reads every saved line (raw) and the lines the server still shows after the echo rule (shown). Each recognized word goes to the block holding its start time (a line without word times goes by its start); reference words go by their start. Meeting time is mapped to the file by the median offset of each source's frames. Per talk state, summed over blocks and pairs:

- **Me WER** — custom-normalized WER of the shown Me words against the near speaker's reference, for near-only and double-talk blocks.
- **Far words in Me** — far reference words matched in order in the Me words of the same block, as a count and a share of the far reference words. In echo-only blocks every Me word is a leak, so the count of Me words is also given. In double talk a near word can match a far word by chance, so that figure is an upper bound.
- **Them WER** — WER of the Them words against the far reference, for echo-only blocks (the far speaker alone) and double-talk blocks.
- **Genuine Me words hidden** — one alignment of the near reference against the raw Me words: correct words that sit in a line the echo rule hid, out of all correct raw Me words. Hidden lines are counted once each, in the first block that holds part of them.
- **Lag during a call** — spoken to visible, as in the live benchmark, for each source (the paragraph's Me or Them class; a saved line by its source). Two changes. Preview growth counts per source, not per paragraph key, because the Me and Them paragraphs regroup when a line lands and re-key text that was already visible. And after Stop the run waits until the server reports every chunk of both sources final and the page shows every final line of the segments view (bounded at 60 s; a line still missing makes the pair an error), so every final line is timed, including the tail. The live benchmark does not wait, and can miss tail lines. During a call that would miss more Me lines, because Me lines are held until the overlapping call audio is final, so more of them first appear after Stop. The report counts the finals first shown after Stop for each source. The diagnostic (reached server to available on server) is kept per source too.
- **Echo cancellation** — from the server's own counters: microphone frames processed by the AEC worker out of those uploaded, DTLN-aec frames processed, share of time gated on, DTLN compute time, and DTLN unavailable counts (when enabled), the share of their samples that had call audio to cancel against, the mean and largest wait for that audio, worker failures, and the notices the server logs when AEC passes raw audio or DTLN falls back for a recording.

A pair is an error pair (and contributes to no total) if the rehearsal did not end with the audio, any chunk failed or did not finish, the call source never started, either source has no saved line or no visible final, or a final line never appeared on the page after settling.

### How to rerun

From `app/`, with provider keys unset. Fetch needs network access; measurement needs a local speech model, downloaded corpus and (for live) disposable Chromium. The report command needs none of these. Point `MEETING_TEST_CHROME` at a disposable Chromium, not the Chrome you browse with. The model is the one HearAlong already uses (`MEETING_MODEL_PATH` or Pi's voice settings).

```sh
npm run bench:fetch
npm run bench:wer -- --run-label full
npm run bench:wer -- --sessions ES2004a --mic Mix-Headset --run-label pilot
npm run bench:live -- --session ES2004a --mic Mix-Headset --from 0:00 --minutes 10 --run-label live-es2004a
npm run bench:call -- --run-label call
npm run bench:call -- --smoke --allow-dirty
npm run bench:rescore -- --all
npm run bench:fetch -- --mic Headset
npm run bench:ihm -- --allow-dirty
npm run bench:report
```

`bench:call` takes `--pairs 1,3` to choose pairs, `--condition echo|aec3|control|raw|both|all`, and `--smoke` for a short check (one pair, one block of each talk state, not comparable to full runs). It writes `results/call-echo-<stamp>.json`, `results/call-aec3-<stamp>.json`, `results/call-control-<stamp>.json`, and `results/call-raw-<stamp>.json` (one per condition run) and keeps each pair's run folder, audio and detail beside them in `results/call-<stamp>/`. `bench:report` reads every `results/*.json`, or the files you pass. Call runs go to their own section below the other results. It emits one block per cohort, newest first (by newest run), with run and finished-run counts. Cohorts never pool normalizer versions (missing means `hearalong-1`) or differing scoring commits/dirty states. Cohorts match kind; model basename + SHA-256; chip, RAM and logical cores; app commit and dirty state; and exact condition: requested sessions × mics set for file accuracy, or session, mic, from and minutes for live, or condition (echo, aec3, control, or raw), pairs, blocks, smoke flag and room response for calls. Labels do not define cohorts. Different conditions are never pooled. Results missing the new provenance fields go in one inspection-only **Legacy** block, with no cross-run statistics.

Within each cohort it prints medians and min–max spreads from eligible finished repetitions only, including in the per-session table. Each metric reports its eligible run count; lag/resource summaries contribute only when their `n > 0` (accuracy requires reference N > 0). Missing is `n/a`, never zero. Errored runs remain visible with failed/unfinished chunk counts but contribute to no median. Three comparable finished runs are the intended spread; a single eligible run is explicitly counted as one, not repeatability evidence.

## Known limits

- **Measured before v0.3.0:** the file and live runs use the microphone path only. v0.3.0 loads the speech model when the app opens, which only shortens the first block after launch. Calls through speakers are measured separately by `npm run bench:call` (below).

- **Live tail visibility:** queue settlement does not wait for every saved final to reach the real DOM or the segment-end snapshot before closing Chromium. Tail samples can be censored; no expected/observed/unmapped coverage accounting yet. Lag is conditional on recognized, mapped, observed text, not all speech. The diagnostic warning is a heuristic, not validation.
- **Live input alignment:** fake-microphone playback can start before the capture graph is ready. Startup loss/offset and captured duration are not measured. WER still scores the requested interval; half-open reference selection by word start can include clipped boundary words.
- **Reference integrity:** extraction is not atomic or verified against the archive; partial XML and missing speaker files can be accepted. Extracted references are not fingerprinted in results. Blank/whitespace timestamp attributes can silently become zero; negative/reversed times are not validated.
- **Corpus trust:** fetch checks local hashes but can adopt preexisting nonempty files (trust on first use). Hashes do not establish official-source identity; approved corpus checksums and an immutable scored-input manifest are not pinned to runs.
- **Provenance beyond this minimum:** no versioned measurement schema, selected backend/config, Chromium/native-runtime versions, or source-diff identity. `--allow-dirty` records only a flag, not the dirty bytes; same-commit dirty runs are not uniquely reproducible. Do not modify model/source files during a run.
- **Calls are simulated:** the echo is a fixed synthetic room and speaker, not a real speaker, room, or microphone, and the near and far speakers never react to each other. The fake microphone has no browser echo cancellation, noise suppression or gain control, and the call audio comes from a stand-in for the native capture, not from a meeting app. Echo delays are 30 to 120 ms plus the browser's capture latency; clock drift and sleep are not exercised. Five pairs of two minutes each are a small sample.
- **Interpretation:** custom normalization has the numeric/lexical limits listed above; macOS CPU values have a decaying time base, and one-second resource sampling misses true peaks. No end-to-end browser/audio alignment or tail-observation validation is supplied by the offline unit tests.

## Results

<!-- bench:begin -->
AMI Meeting Corpus, CC BY 4.0. Carletta et al., "The AMI Meeting Corpus", 2005. https://creativecommons.org/licenses/by/4.0/

Accuracy is custom-normalized WER; not directly comparable to published Whisper/NIST scores.

### Cohort 1 — ihm

1 run; 1 finished.

Normalizer: hearalong-2. Scoring commit: ba788c8fb842977be1bf9d4e3cd3e601001c1c00; scoring dirty: false.

Condition: sessions EN2002a, EN2002b, EN2002c, EN2002d, ES2004a, ES2004b, ES2004c, ES2004d, IS1009a, IS1009b, IS1009c, IS1009d, TS3003a, TS3003b, TS3003c, TS3003d × mics Headset.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ihm | 2026-10-30T16:56:41.299Z | ami-segments-own-headsets | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | ba788c8fb842977be1bf9d4e3cd3e601001c1c00 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

Check of the Q8 model file against NVIDIA’s published AMI 10.14% (offline, Open ASR Leaderboard). Not an exact reproduction: our normalizer is not whisper-normalizer (numbers, fillers, contractions differ); NVIDIA’s segmentation may differ from AMI’s segments file.

| Run | hearalong-2 WER | hearalong-1 WER | NVIDIA published WER | Clips |
| --- | --- | --- | --- | --- |
| 1 | 9.87% | 10.71% | 10.14% | 8247 |

#### Accuracy: custom-normalized WER

| Run | Custom-normalized WER | S | D | I | N | Audio | Wall |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 9.87% | 3322 | 2011 | 2893 | 83328 | 33952.9 s | 1627.5 s |

Median custom-normalized WER across 1 eligible run: 9.87% (min 9.87%, max 9.87%).

##### Per session

| Session | Mic | Run 1 | Median | Eligible runs |
| --- | --- | --- | --- | --- |
| EN2002a | Headset-0 | 13.27% | 13.27% | 1 |
| EN2002a | Headset-1 | 16.68% | 16.68% | 1 |
| EN2002a | Headset-2 | 6.53% | 6.53% | 1 |
| EN2002a | Headset-3 | 19.93% | 19.93% | 1 |
| EN2002b | Headset-0 | 17.80% | 17.80% | 1 |
| EN2002b | Headset-1 | 19.11% | 19.11% | 1 |
| EN2002b | Headset-2 | 7.49% | 7.49% | 1 |
| EN2002b | Headset-3 | 10.64% | 10.64% | 1 |
| EN2002c | Headset-1 | 8.53% | 8.53% | 1 |
| EN2002c | Headset-2 | 15.09% | 15.09% | 1 |
| EN2002c | Headset-3 | 8.92% | 8.92% | 1 |
| EN2002d | Headset-0 | 24.81% | 24.81% | 1 |
| EN2002d | Headset-1 | 7.85% | 7.85% | 1 |
| EN2002d | Headset-2 | 16.60% | 16.60% | 1 |
| EN2002d | Headset-3 | 12.36% | 12.36% | 1 |
| ES2004a | Headset-0 | 11.68% | 11.68% | 1 |
| ES2004a | Headset-1 | 4.68% | 4.68% | 1 |
| ES2004a | Headset-2 | 11.89% | 11.89% | 1 |
| ES2004a | Headset-3 | 5.81% | 5.81% | 1 |
| ES2004b | Headset-0 | 11.28% | 11.28% | 1 |
| ES2004b | Headset-1 | 4.81% | 4.81% | 1 |
| ES2004b | Headset-2 | 9.43% | 9.43% | 1 |
| ES2004b | Headset-3 | 4.65% | 4.65% | 1 |
| ES2004c | Headset-0 | 11.89% | 11.89% | 1 |
| ES2004c | Headset-1 | 7.48% | 7.48% | 1 |
| ES2004c | Headset-2 | 6.65% | 6.65% | 1 |
| ES2004c | Headset-3 | 6.58% | 6.58% | 1 |
| ES2004d | Headset-0 | 22.03% | 22.03% | 1 |
| ES2004d | Headset-1 | 6.16% | 6.16% | 1 |
| ES2004d | Headset-2 | 9.68% | 9.68% | 1 |
| ES2004d | Headset-3 | 5.67% | 5.67% | 1 |
| IS1009a | Headset-0 | 6.98% | 6.98% | 1 |
| IS1009a | Headset-1 | 13.61% | 13.61% | 1 |
| IS1009a | Headset-2 | 32.76% | 32.76% | 1 |
| IS1009a | Headset-3 | 9.80% | 9.80% | 1 |
| IS1009b | Headset-0 | 6.01% | 6.01% | 1 |
| IS1009b | Headset-1 | 8.83% | 8.83% | 1 |
| IS1009b | Headset-2 | 12.66% | 12.66% | 1 |
| IS1009b | Headset-3 | 4.99% | 4.99% | 1 |
| IS1009c | Headset-0 | 5.24% | 5.24% | 1 |
| IS1009c | Headset-1 | 7.09% | 7.09% | 1 |
| IS1009c | Headset-2 | 8.57% | 8.57% | 1 |
| IS1009c | Headset-3 | 7.51% | 7.51% | 1 |
| IS1009d | Headset-0 | 6.53% | 6.53% | 1 |
| IS1009d | Headset-1 | 16.33% | 16.33% | 1 |
| IS1009d | Headset-2 | 27.01% | 27.01% | 1 |
| IS1009d | Headset-3 | 6.55% | 6.55% | 1 |
| TS3003a | Headset-0 | 8.46% | 8.46% | 1 |
| TS3003a | Headset-1 | 72.15% | 72.15% | 1 |
| TS3003a | Headset-2 | 30.36% | 30.36% | 1 |
| TS3003a | Headset-3 | 17.35% | 17.35% | 1 |
| TS3003b | Headset-0 | 6.87% | 6.87% | 1 |
| TS3003b | Headset-1 | 21.79% | 21.79% | 1 |
| TS3003b | Headset-2 | 5.17% | 5.17% | 1 |
| TS3003b | Headset-3 | 5.27% | 5.27% | 1 |
| TS3003c | Headset-0 | 6.27% | 6.27% | 1 |
| TS3003c | Headset-1 | 18.48% | 18.48% | 1 |
| TS3003c | Headset-2 | 5.29% | 5.29% | 1 |
| TS3003c | Headset-3 | 5.78% | 5.78% | 1 |
| TS3003d | Headset-0 | 6.83% | 6.83% | 1 |
| TS3003d | Headset-1 | 22.96% | 22.96% | 1 |
| TS3003d | Headset-2 | 9.59% | 9.59% | 1 |
| TS3003d | Headset-3 | 9.21% | 9.21% | 1 |

### Cohort 2 — live

3 runs; 3 finished.

Normalizer: hearalong-1. Scoring commit: c531d9161c845b49cabb796d910d97f6cd2621a3; scoring dirty: false.

Condition: ES2004a, Mix-Headset, from 300 s, 10 minutes.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | live | 2026-10-30T07:13:58.878Z | live run 3 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | live | 2026-10-30T07:03:56.595Z | live run 2 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | live | 2026-10-30T06:53:53.696Z | live run 1 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Live latency

Spoken to visible. Preview lag is each time the grey draft grows. Final lag is the first time each saved segment is shown.

| Run | Session | Mic | From | Audio | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n | Custom-normalized WER |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a | Mix-Headset | 5:00 | 600.0 s | 2.20 s | 3.01 s | 7.13 s | 452 | 13.89 s | 23.78 s | 24.53 s | 142 | 19.55% |
| 2 | ES2004a | Mix-Headset | 5:00 | 600.0 s | 2.19 s | 2.95 s | 7.27 s | 459 | 14.00 s | 23.36 s | 24.51 s | 139 | 17.26% |
| 3 | ES2004a | Mix-Headset | 5:00 | 600.0 s | 2.43 s | 3.21 s | 7.13 s | 394 | 12.86 s | 22.45 s | 24.05 s | 131 | 19.00% |

Median preview p50 across 3 eligible runs: 2.20 s (min 2.19 s, max 2.43 s).
Median final p50 across 3 eligible runs: 13.89 s (min 12.86 s, max 14.00 s).

Clock offset (page minus Node), recorded and not used in the lag: 0.5 ms, 0.0 ms, 0.0 ms.

##### Diagnostic: reached server to available on server

LagMeter on the segments snapshot, from the PCM upload HTTP 201. This table is the server path, under the spoken-to-visible headline.

| Run | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1.30 s | 2.03 s | 6.52 s | 610 | 12.74 s | 22.60 s | 23.78 s | 142 |
| 2 | 1.31 s | 1.96 s | 6.55 s | 608 | 12.75 s | 21.83 s | 23.83 s | 142 |
| 3 | 1.30 s | 1.97 s | 6.52 s | 607 | 11.75 s | 21.82 s | 22.87 s | 131 |

Median diagnostic preview p50 across 3 eligible runs: 1.30 s (min 1.30 s, max 1.31 s).
Median diagnostic final p50 across 3 eligible runs: 12.74 s (min 11.75 s, max 12.75 s).

#### Resources

CPU is sampled macOS ps %cpu: a decaying average over up to a minute, not instantaneous or one-second utilization; 100% = one core. Maxima are sampled maxima. RSS is the resident set. The speech-worker columns sum the STT processes and whatever they spawn.

| Run | Server CPU mean | Server CPU p95 | Server CPU max | Server RSS mean | Server RSS p95 | Server RSS max | Worker CPU mean | Worker CPU p95 | Worker CPU max | Worker RSS mean | Worker RSS p95 | Worker RSS max |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 14.0% | 21.5% | 60.3% | 314.8 MiB | 390.3 MiB | 402.0 MiB | 2.3% | 5.2% | 30.3% | 1819.2 MiB | 1872.7 MiB | 1881.3 MiB |
| 2 | 14.1% | 21.2% | 68.6% | 316.0 MiB | 395.7 MiB | 400.4 MiB | 2.5% | 6.1% | 98.3% | 1819.7 MiB | 1873.9 MiB | 1882.5 MiB |
| 3 | 13.2% | 19.0% | 67.9% | 318.0 MiB | 395.8 MiB | 404.9 MiB | 2.4% | 5.9% | 46.4% | 1819.0 MiB | 1871.4 MiB | 1879.6 MiB |

Median server CPU mean across 3 eligible runs: 14.0% (min 13.2%, max 14.1%).
Median server RSS mean across 3 eligible runs: 316.0 MiB (min 314.8 MiB, max 318.0 MiB).
Median worker CPU mean across 3 eligible runs: 2.4% (min 2.3%, max 2.5%).
Median worker RSS mean across 3 eligible runs: 1819.2 MiB (min 1819.0 MiB, max 1819.7 MiB).

### Cohort 3 — live

3 runs; 3 finished.

Normalizer: hearalong-2. Scoring commit: ba788c8fb842977be1bf9d4e3cd3e601001c1c00; scoring dirty: false.

Condition: ES2004a, Mix-Headset, from 300 s, 10 minutes.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | live | 2026-10-30T07:13:58.878Z | live run 3 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | live | 2026-10-30T07:03:56.595Z | live run 2 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | live | 2026-10-30T06:53:53.696Z | live run 1 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Live latency

Spoken to visible. Preview lag is each time the grey draft grows. Final lag is the first time each saved segment is shown.

| Run | Session | Mic | From | Audio | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n | Custom-normalized WER |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a | Mix-Headset | 5:00 | 600.0 s | 2.20 s | 3.01 s | 7.13 s | 452 | 13.89 s | 23.78 s | 24.53 s | 142 | 19.65% |
| 2 | ES2004a | Mix-Headset | 5:00 | 600.0 s | 2.19 s | 2.95 s | 7.27 s | 459 | 14.00 s | 23.36 s | 24.51 s | 139 | 17.41% |
| 3 | ES2004a | Mix-Headset | 5:00 | 600.0 s | 2.43 s | 3.21 s | 7.13 s | 394 | 12.86 s | 22.45 s | 24.05 s | 131 | 18.47% |

Median preview p50 across 3 eligible runs: 2.20 s (min 2.19 s, max 2.43 s).
Median final p50 across 3 eligible runs: 13.89 s (min 12.86 s, max 14.00 s).

Clock offset (page minus Node), recorded and not used in the lag: 0.5 ms, 0.0 ms, 0.0 ms.

##### Diagnostic: reached server to available on server

LagMeter on the segments snapshot, from the PCM upload HTTP 201. This table is the server path, under the spoken-to-visible headline.

| Run | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1.30 s | 2.03 s | 6.52 s | 610 | 12.74 s | 22.60 s | 23.78 s | 142 |
| 2 | 1.31 s | 1.96 s | 6.55 s | 608 | 12.75 s | 21.83 s | 23.83 s | 142 |
| 3 | 1.30 s | 1.97 s | 6.52 s | 607 | 11.75 s | 21.82 s | 22.87 s | 131 |

Median diagnostic preview p50 across 3 eligible runs: 1.30 s (min 1.30 s, max 1.31 s).
Median diagnostic final p50 across 3 eligible runs: 12.74 s (min 11.75 s, max 12.75 s).

#### Resources

CPU is sampled macOS ps %cpu: a decaying average over up to a minute, not instantaneous or one-second utilization; 100% = one core. Maxima are sampled maxima. RSS is the resident set. The speech-worker columns sum the STT processes and whatever they spawn.

| Run | Server CPU mean | Server CPU p95 | Server CPU max | Server RSS mean | Server RSS p95 | Server RSS max | Worker CPU mean | Worker CPU p95 | Worker CPU max | Worker RSS mean | Worker RSS p95 | Worker RSS max |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 14.0% | 21.5% | 60.3% | 314.8 MiB | 390.3 MiB | 402.0 MiB | 2.3% | 5.2% | 30.3% | 1819.2 MiB | 1872.7 MiB | 1881.3 MiB |
| 2 | 14.1% | 21.2% | 68.6% | 316.0 MiB | 395.7 MiB | 400.4 MiB | 2.5% | 6.1% | 98.3% | 1819.7 MiB | 1873.9 MiB | 1882.5 MiB |
| 3 | 13.2% | 19.0% | 67.9% | 318.0 MiB | 395.8 MiB | 404.9 MiB | 2.4% | 5.9% | 46.4% | 1819.0 MiB | 1871.4 MiB | 1879.6 MiB |

Median server CPU mean across 3 eligible runs: 14.0% (min 13.2%, max 14.1%).
Median server RSS mean across 3 eligible runs: 316.0 MiB (min 314.8 MiB, max 318.0 MiB).
Median worker CPU mean across 3 eligible runs: 2.4% (min 2.3%, max 2.5%).
Median worker RSS mean across 3 eligible runs: 1819.2 MiB (min 1819.0 MiB, max 1819.7 MiB).

### Cohort 4 — wer

3 runs; 3 finished.

Normalizer: hearalong-1. Scoring commit: c531d9161c845b49cabb796d910d97f6cd2621a3; scoring dirty: false.

Condition: sessions EN2002a, EN2002b, EN2002c, EN2002d, ES2004a, ES2004b, ES2004c, ES2004d, IS1009a, IS1009b, IS1009c, IS1009d, TS3003a, TS3003b, TS3003c, TS3003d × mics Array1-01, Mix-Headset.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | wer | 2026-10-30T06:19:36.877Z | wer run 3 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | wer | 2026-10-30T05:45:23.788Z | wer run 2 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | wer | 2026-10-30T05:15:22.716Z | wer run 1 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Accuracy: custom-normalized WER

| Run | Custom-normalized WER | S | D | I | N | Audio | Wall |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 25.70% | 7652 | 33070 | 2369 | 167674 | 65248.2 s | 2037.7 s |
| 2 | 25.70% | 7652 | 33070 | 2369 | 167674 | 65248.2 s | 2033.9 s |
| 3 | 25.70% | 7652 | 33070 | 2369 | 167674 | 65248.2 s | 1782.3 s |

Median custom-normalized WER across 3 eligible runs: 25.70% (min 25.70%, max 25.70%).

##### Per session

| Session | Mic | Run 1 | Run 2 | Run 3 | Median | Eligible runs |
| --- | --- | --- | --- | --- | --- | --- |
| EN2002a | Array1-01 | 38.77% | 38.77% | 38.77% | 38.77% | 3 |
| EN2002a | Mix-Headset | 34.74% | 34.74% | 34.74% | 34.74% | 3 |
| EN2002b | Array1-01 | 37.05% | 37.05% | 37.05% | 37.05% | 3 |
| EN2002b | Mix-Headset | 33.13% | 33.13% | 33.13% | 33.13% | 3 |
| EN2002c | Array1-01 | 32.42% | 32.42% | 32.42% | 32.42% | 3 |
| EN2002c | Mix-Headset | 27.16% | 27.16% | 27.16% | 27.16% | 3 |
| EN2002d | Array1-01 | 37.78% | 37.78% | 37.78% | 37.78% | 3 |
| EN2002d | Mix-Headset | 34.63% | 34.63% | 34.63% | 34.63% | 3 |
| ES2004a | Array1-01 | 26.86% | 26.86% | 26.86% | 26.86% | 3 |
| ES2004a | Mix-Headset | 17.73% | 17.73% | 17.73% | 17.73% | 3 |
| ES2004b | Array1-01 | 19.66% | 19.66% | 19.66% | 19.66% | 3 |
| ES2004b | Mix-Headset | 15.75% | 15.75% | 15.75% | 15.75% | 3 |
| ES2004c | Array1-01 | 20.93% | 20.93% | 20.93% | 20.93% | 3 |
| ES2004c | Mix-Headset | 17.28% | 17.28% | 17.28% | 17.28% | 3 |
| ES2004d | Array1-01 | 30.75% | 30.75% | 30.75% | 30.75% | 3 |
| ES2004d | Mix-Headset | 25.33% | 25.33% | 25.33% | 25.33% | 3 |
| IS1009a | Array1-01 | 26.15% | 26.15% | 26.15% | 26.15% | 3 |
| IS1009a | Mix-Headset | 23.90% | 23.90% | 23.90% | 23.90% | 3 |
| IS1009b | Array1-01 | 21.53% | 21.53% | 21.53% | 21.53% | 3 |
| IS1009b | Mix-Headset | 19.26% | 19.26% | 19.26% | 19.26% | 3 |
| IS1009c | Array1-01 | 14.73% | 14.73% | 14.73% | 14.73% | 3 |
| IS1009c | Mix-Headset | 13.98% | 13.98% | 13.98% | 13.98% | 3 |
| IS1009d | Array1-01 | 22.80% | 22.80% | 22.80% | 22.80% | 3 |
| IS1009d | Mix-Headset | 17.51% | 17.51% | 17.51% | 17.51% | 3 |
| TS3003a | Array1-01 | 32.88% | 32.88% | 32.88% | 32.88% | 3 |
| TS3003a | Mix-Headset | 19.76% | 19.76% | 19.76% | 19.76% | 3 |
| TS3003b | Array1-01 | 16.99% | 16.99% | 16.99% | 16.99% | 3 |
| TS3003b | Mix-Headset | 16.69% | 16.69% | 16.69% | 16.69% | 3 |
| TS3003c | Array1-01 | 19.50% | 19.50% | 19.50% | 19.50% | 3 |
| TS3003c | Mix-Headset | 15.58% | 15.58% | 15.58% | 15.58% | 3 |
| TS3003d | Array1-01 | 33.35% | 33.35% | 33.35% | 33.35% | 3 |
| TS3003d | Mix-Headset | 21.38% | 21.38% | 21.38% | 21.38% | 3 |

### Cohort 5 — wer

3 runs; 3 finished.

Normalizer: hearalong-2. Scoring commit: ba788c8fb842977be1bf9d4e3cd3e601001c1c00; scoring dirty: false.

Condition: sessions EN2002a, EN2002b, EN2002c, EN2002d, ES2004a, ES2004b, ES2004c, ES2004d, IS1009a, IS1009b, IS1009c, IS1009d, TS3003a, TS3003b, TS3003c, TS3003d × mics Array1-01, Mix-Headset.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | wer | 2026-10-30T06:19:36.877Z | wer run 3 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | wer | 2026-10-30T05:45:23.788Z | wer run 2 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | wer | 2026-10-30T05:15:22.716Z | wer run 1 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | c531d9161c845b49cabb796d910d97f6cd2621a3 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Accuracy: custom-normalized WER

| Run | Custom-normalized WER | S | D | I | N | Audio | Wall |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 25.07% | 7134 | 32170 | 2485 | 166658 | 65248.2 s | 2037.7 s |
| 2 | 25.07% | 7134 | 32170 | 2485 | 166658 | 65248.2 s | 2033.9 s |
| 3 | 25.07% | 7134 | 32170 | 2485 | 166658 | 65248.2 s | 1782.3 s |

Median custom-normalized WER across 3 eligible runs: 25.07% (min 25.07%, max 25.07%).

##### Per microphone

Corpus counts across eligible finished runs. Single-speaker excludes overlap and turns of at most two words. Insertions attach to the preceding reference word (leading insertions to the first).

| Mic | Overall WER | Single-speaker WER | Share of missed words that were crosstalk |
| --- | --- | --- | --- |
| Array1-01 | 27.47% | 15.79% | 64.58% |
| Mix-Headset | 22.68% | 10.64% | 75.02% |

##### Per session

| Session | Mic | Run 1 | Run 2 | Run 3 | Median | Eligible runs |
| --- | --- | --- | --- | --- | --- | --- |
| EN2002a | Array1-01 | 38.11% | 38.11% | 38.11% | 38.11% | 3 |
| EN2002a | Mix-Headset | 34.05% | 34.05% | 34.05% | 34.05% | 3 |
| EN2002b | Array1-01 | 36.34% | 36.34% | 36.34% | 36.34% | 3 |
| EN2002b | Mix-Headset | 32.41% | 32.41% | 32.41% | 32.41% | 3 |
| EN2002c | Array1-01 | 31.50% | 31.50% | 31.50% | 31.50% | 3 |
| EN2002c | Mix-Headset | 26.14% | 26.14% | 26.14% | 26.14% | 3 |
| EN2002d | Array1-01 | 37.16% | 37.16% | 37.16% | 37.16% | 3 |
| EN2002d | Mix-Headset | 34.08% | 34.08% | 34.08% | 34.08% | 3 |
| ES2004a | Array1-01 | 27.15% | 27.15% | 27.15% | 27.15% | 3 |
| ES2004a | Mix-Headset | 17.14% | 17.14% | 17.14% | 17.14% | 3 |
| ES2004b | Array1-01 | 19.21% | 19.21% | 19.21% | 19.21% | 3 |
| ES2004b | Mix-Headset | 14.74% | 14.74% | 14.74% | 14.74% | 3 |
| ES2004c | Array1-01 | 20.81% | 20.81% | 20.81% | 20.81% | 3 |
| ES2004c | Mix-Headset | 16.06% | 16.06% | 16.06% | 16.06% | 3 |
| ES2004d | Array1-01 | 30.67% | 30.67% | 30.67% | 30.67% | 3 |
| ES2004d | Mix-Headset | 24.86% | 24.86% | 24.86% | 24.86% | 3 |
| IS1009a | Array1-01 | 26.14% | 26.14% | 26.14% | 26.14% | 3 |
| IS1009a | Mix-Headset | 23.61% | 23.61% | 23.61% | 23.61% | 3 |
| IS1009b | Array1-01 | 20.87% | 20.87% | 20.87% | 20.87% | 3 |
| IS1009b | Mix-Headset | 18.82% | 18.82% | 18.82% | 18.82% | 3 |
| IS1009c | Array1-01 | 13.90% | 13.90% | 13.90% | 13.90% | 3 |
| IS1009c | Mix-Headset | 13.28% | 13.28% | 13.28% | 13.28% | 3 |
| IS1009d | Array1-01 | 22.20% | 22.20% | 22.20% | 22.20% | 3 |
| IS1009d | Mix-Headset | 17.04% | 17.04% | 17.04% | 17.04% | 3 |
| TS3003a | Array1-01 | 32.46% | 32.46% | 32.46% | 32.46% | 3 |
| TS3003a | Mix-Headset | 19.20% | 19.20% | 19.20% | 19.20% | 3 |
| TS3003b | Array1-01 | 16.24% | 16.24% | 16.24% | 16.24% | 3 |
| TS3003b | Mix-Headset | 15.63% | 15.63% | 15.63% | 15.63% | 3 |
| TS3003c | Array1-01 | 19.01% | 19.01% | 19.01% | 19.01% | 3 |
| TS3003c | Mix-Headset | 15.05% | 15.05% | 15.05% | 15.05% | 3 |
| TS3003d | Array1-01 | 33.19% | 33.19% | 33.19% | 33.19% | 3 |
| TS3003d | Mix-Headset | 20.89% | 20.89% | 20.89% | 20.89% | 3 |
<!-- bench:end -->

## Results: calls through speakers

<!-- bench-call:begin -->
AMI Meeting Corpus, CC BY 4.0. Carletta et al., "The AMI Meeting Corpus", 2005. https://creativecommons.org/licenses/by/4.0/

Accuracy is custom-normalized WER; not directly comparable to published Whisper/NIST scores. Echo is simulated (see Method).

### Call cohort 1 — with echo

3 runs; 3 finished.

Normalizer: hearalong-2. Scoring commit: 552bf3d82c4b061d5c0392a00d7d26a18b77fc97; scoring dirty: false.

Condition: 6 blocks of 20 s per pair; room lp3k-direct-3refl-diffuse20to80ms-tau20-seed7; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | call | 2026-11-29T08:12:07.846Z | call run 3 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | call | 2026-11-29T07:27:12.838Z | call run 2 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | call | 2026-11-29T06:42:19.368Z | call run 1 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Me (microphone)

Finished pairs only, counts summed. The shown view is what the transcript displays after the read-time echo rule.

| Run | Pairs | Near-only WER | Double-talk WER | Me words in echo-only blocks | Far words in Me, echo only | Far words in Me, double talk | Genuine Me words hidden |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 5 | 10.35% | 18.14% | 24 | 8 of 412 (1.94%) | 25 of 483 (5.18%) | 0 of 771 (0.00%) |
| 2 | 5 | 9.18% | 14.82% | 23 | 8 of 412 (1.94%) | 24 of 483 (4.97%) | 0 of 790 (0.00%) |
| 3 | 5 | 10.35% | 24.56% | 25 | 17 of 412 (4.13%) | 26 of 483 (5.38%) | 0 of 741 (0.00%) |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

Median Me near-only WER across 3 eligible runs: 10.35% (min 9.18%, max 10.35%).
Median Me double-talk WER across 3 eligible runs: 18.14% (min 14.82%, max 24.56%).
Median far-word rate in Me, echo only across 3 eligible runs: 1.94% (min 1.94%, max 4.13%).

#### Read-time echo rule

Raw is every saved Me line; shown is after the rule. Hidden genuine words are near-speaker reference words recognized correctly in a hidden Me line.

| Run | Talk state | Me lines hidden | Me words hidden | Far words in Me, raw | Far words in Me, shown | Genuine Me words hidden | Me WER raw | Me WER shown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Echo only | 1 | 6 | 14 of 412 (3.40%) | 8 of 412 (1.94%) | 0 | n/a | n/a |
| 1 | Near only | 0 | 0 | n/a | n/a | 0 of 394 (0.00%) | 10.35% | 10.35% |
| 1 | Double talk | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 377 (0.00%) | 18.14% | 18.14% |
| 2 | Echo only | 1 | 7 | 14 of 412 (3.40%) | 8 of 412 (1.94%) | 0 | n/a | n/a |
| 2 | Near only | 0 | 0 | n/a | n/a | 0 of 398 (0.00%) | 9.18% | 9.18% |
| 2 | Double talk | 0 | 0 | 24 of 483 (4.97%) | 24 of 483 (4.97%) | 0 of 392 (0.00%) | 14.82% | 14.82% |
| 3 | Echo only | 4 | 23 | 39 of 412 (9.47%) | 17 of 412 (4.13%) | 0 | n/a | n/a |
| 3 | Near only | 0 | 0 | n/a | n/a | 0 of 394 (0.00%) | 10.35% | 10.35% |
| 3 | Double talk | 3 | 13 | 38 of 483 (7.87%) | 26 of 483 (5.38%) | 0 of 347 (0.00%) | 25.22% | 24.56% |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Them (call source)

| Run | Far alone WER (echo-only blocks) | Double-talk WER |
| --- | --- | --- |
| 1 | 11.65% | 9.11% |
| 2 | 12.14% | 10.14% |
| 3 | 11.65% | 9.32% |

Median Them WER, far alone across 3 eligible runs: 11.65% (min 11.65%, max 12.14%).

#### Lag during a call

Spoken to visible, as in the live benchmark, per source, with preview growth counted per source. Samples pooled across finished pairs. The run waits after Stop until every chunk is final and the page shows every final line, so tail lines are included.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 3.35 s | 3.98 s | 4.27 s | 311 | 15.98 s | 28.35 s | 31.91 s | 131 |
| 1 | Them | 2.54 s | 3.33 s | 4.59 s | 269 | 13.16 s | 21.64 s | 23.83 s | 119 |
| 2 | Me | 3.37 s | 3.98 s | 4.30 s | 298 | 15.56 s | 28.02 s | 31.92 s | 137 |
| 2 | Them | 2.58 s | 3.30 s | 3.55 s | 281 | 13.07 s | 21.48 s | 23.74 s | 116 |
| 3 | Me | 3.40 s | 4.02 s | 5.34 s | 299 | 15.92 s | 27.75 s | 31.43 s | 133 |
| 3 | Them | 2.67 s | 3.42 s | 4.59 s | 283 | 13.18 s | 21.63 s | 23.82 s | 120 |

| Run | Me finals first shown after Stop | Them finals first shown after Stop |
| --- | --- | --- |
| 1 | 28 | 24 |
| 2 | 28 | 24 |
| 3 | 29 | 24 |

Median Me preview p50 across 3 eligible runs: 3.37 s (min 3.35 s, max 3.40 s).
Median Me final p50 across 3 eligible runs: 15.92 s (min 15.56 s, max 15.98 s).
Median Them preview p50 across 3 eligible runs: 2.58 s (min 2.54 s, max 2.67 s).
Median Them final p50 across 3 eligible runs: 13.16 s (min 13.07 s, max 13.18 s).

#### Echo cancellation

From the server: microphone frames processed by the AEC worker (`echoStats`), DTLN-aec frames/active share/compute/unavailable counts when enabled, the share of their samples that had call audio to cancel against, the wait for that audio, worker failures, and the once-per-recording notices that AEC passed raw audio or DTLN fell back.

| Run | Pair | Mic frames | Through AEC | Through DTLN | DTLN active | DTLN compute | DTLN unavailable | Reference covered | Mean wait | Max wait | Worker failures | Raw notices |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 131 | 129 | 128 | 57.92% | 13784 ms | 0 | 99.40% | 991 ms | 1022 ms | 0 | 0 |
| 1 | IS1009a.D+TS3003a.A | 131 | 129 | 128 | 54.88% | 13237 ms | 0 | 99.43% | 992 ms | 1020 ms | 0 | 0 |
| 1 | TS3003a.D+EN2002a.C | 131 | 129 | 128 | 52.16% | 12841 ms | 0 | 99.43% | 992 ms | 1047 ms | 0 | 0 |
| 1 | EN2002a.B+ES2004b.D | 131 | 129 | 128 | 52.00% | 12864 ms | 0 | 99.44% | 991 ms | 1024 ms | 0 | 0 |
| 1 | ES2004b.A+IS1009b.C | 131 | 129 | 128 | 58.70% | 14258 ms | 0 | 99.44% | 992 ms | 1044 ms | 0 | 0 |
| 2 | ES2004a.B+IS1009a.A | 131 | 128 | 128 | 57.60% | 13686 ms | 0 | 99.92% | 999 ms | 1022 ms | 0 | 0 |
| 2 | IS1009a.D+TS3003a.A | 131 | 129 | 128 | 54.92% | 13235 ms | 0 | 99.44% | 992 ms | 1059 ms | 0 | 0 |
| 2 | TS3003a.D+EN2002a.C | 131 | 129 | 128 | 52.17% | 12934 ms | 0 | 99.43% | 992 ms | 1052 ms | 0 | 0 |
| 2 | EN2002a.B+ES2004b.D | 131 | 129 | 128 | 52.02% | 12864 ms | 0 | 99.43% | 991 ms | 1034 ms | 0 | 0 |
| 2 | ES2004b.A+IS1009b.C | 131 | 129 | 128 | 58.69% | 14135 ms | 0 | 99.43% | 992 ms | 1025 ms | 0 | 0 |
| 3 | ES2004a.B+IS1009a.A | 130 | 128 | 127 | 57.69% | 13468 ms | 0 | 99.37% | 998 ms | 1516 ms | 0 | 0 |
| 3 | IS1009a.D+TS3003a.A | 131 | 129 | 128 | 55.12% | 13408 ms | 0 | 99.45% | 992 ms | 1026 ms | 0 | 0 |
| 3 | TS3003a.D+EN2002a.C | 131 | 129 | 128 | 52.00% | 12681 ms | 0 | 99.43% | 991 ms | 1019 ms | 0 | 0 |
| 3 | EN2002a.B+ES2004b.D | 131 | 129 | 128 | 51.83% | 12838 ms | 0 | 99.43% | 991 ms | 1021 ms | 0 | 0 |
| 3 | ES2004b.A+IS1009b.C | 131 | 129 | 128 | 58.70% | 14363 ms | 0 | 99.44% | 992 ms | 1022 ms | 0 | 0 |

#### Per pair

| Run | Pair | Echo | Me near-only WER | Me double-talk WER | Far words in Me, echo only | Them WER, far alone | Genuine Me words hidden | Me final p50 | Them final p50 | Error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 5.68% | 29.25% | 5 of 83 (6.02%) | 9.64% | 0 of 163 (0.00%) | 15.12 s | 14.42 s |  |
| 1 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 20.55% | 0 of 59 (0.00%) | 6.78% | 0 of 130 (0.00%) | 16.06 s | 12.51 s |  |
| 1 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 9.68% | 10.98% | 2 of 100 (2.00%) | 5.00% | 0 of 162 (0.00%) | 15.62 s | 13.08 s |  |
| 1 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 10.29% | 18.37% | 0 of 83 (0.00%) | 9.64% | 0 of 142 (0.00%) | 17.35 s | 12.23 s |  |
| 1 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 9.68% | 1 of 87 (1.15%) | 26.44% | 0 of 174 (0.00%) | 16.55 s | 13.35 s |  |
| 2 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 3.41% | 19.81% | 4 of 83 (4.82%) | 9.64% | 0 of 174 (0.00%) | 15.09 s | 13.90 s |  |
| 2 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 11.39% | 13.70% | 0 of 59 (0.00%) | 6.78% | 0 of 136 (0.00%) | 15.71 s | 12.47 s |  |
| 2 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 9.68% | 12.20% | 2 of 100 (2.00%) | 5.00% | 0 of 161 (0.00%) | 15.35 s | 13.08 s |  |
| 2 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 8.82% | 15.31% | 2 of 83 (2.41%) | 10.84% | 0 of 146 (0.00%) | 16.85 s | 12.23 s |  |
| 2 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 12.37% | 11.83% | 0 of 87 (0.00%) | 27.59% | 0 of 173 (0.00%) | 15.49 s | 13.12 s |  |
| 3 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 5.68% | 52.83% | 6 of 83 (7.23%) | 9.64% | 0 of 137 (0.00%) | 15.58 s | 14.40 s |  |
| 3 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 20.55% | 0 of 59 (0.00%) | 5.08% | 0 of 130 (0.00%) | 16.07 s | 12.46 s |  |
| 3 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 9.68% | 10.98% | 2 of 100 (2.00%) | 5.00% | 0 of 162 (0.00%) | 15.62 s | 13.07 s |  |
| 3 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 10.29% | 19.39% | 0 of 83 (0.00%) | 10.84% | 0 of 141 (0.00%) | 17.34 s | 12.22 s |  |
| 3 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 12.90% | 9 of 87 (10.34%) | 26.44% | 0 of 171 (0.00%) | 15.42 s | 13.34 s |  |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

##### Diagnostic: reached server to available on server

LagMeter on the segments snapshot, from each source's PCM upload HTTP 201, pooled across finished pairs. A final counts when the line reaches the snapshot, which can be before the page shows it.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 2.30 s | 2.42 s | 5.65 s | 596 | 14.83 s | 23.69 s | 26.32 s | 131 |
| 1 | Them | 1.31 s | 1.50 s | 6.50 s | 618 | 12.09 s | 20.89 s | 22.86 s | 119 |
| 2 | Me | 2.30 s | 2.42 s | 6.64 s | 597 | 14.34 s | 23.36 s | 26.32 s | 137 |
| 2 | Them | 1.30 s | 1.52 s | 6.53 s | 617 | 11.98 s | 20.91 s | 22.89 s | 116 |
| 3 | Me | 2.31 s | 2.43 s | 5.68 s | 594 | 14.85 s | 24.13 s | 26.08 s | 133 |
| 3 | Them | 1.31 s | 1.54 s | 6.55 s | 615 | 12.05 s | 20.83 s | 22.76 s | 120 |

### Call cohort 2 — with echo, AEC3 only

3 runs; 3 finished.

Normalizer: hearalong-2. Scoring commit: 552bf3d82c4b061d5c0392a00d7d26a18b77fc97; scoring dirty: false.

Condition: 6 blocks of 20 s per pair; room lp3k-direct-3refl-diffuse20to80ms-tau20-seed7; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | call | 2026-11-29T08:12:07.846Z | call run 3 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | call | 2026-11-29T07:27:12.838Z | call run 2 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | call | 2026-11-29T06:42:19.368Z | call run 1 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Me (microphone)

Finished pairs only, counts summed. The shown view is what the transcript displays after the read-time echo rule.

| Run | Pairs | Near-only WER | Double-talk WER | Me words in echo-only blocks | Far words in Me, echo only | Far words in Me, double talk | Genuine Me words hidden |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 5 | 8.71% | 18.36% | 6 | 0 of 412 (0.00%) | 25 of 483 (5.18%) | 0 of 775 (0.00%) |
| 2 | 5 | 8.71% | 17.92% | 5 | 1 of 412 (0.24%) | 25 of 483 (5.18%) | 0 of 776 (0.00%) |
| 3 | 5 | 9.18% | 19.03% | 9 | 3 of 412 (0.73%) | 24 of 483 (4.97%) | 0 of 771 (0.00%) |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

Median Me near-only WER across 3 eligible runs: 8.71% (min 8.71%, max 9.18%).
Median Me double-talk WER across 3 eligible runs: 18.36% (min 17.92%, max 19.03%).
Median far-word rate in Me, echo only across 3 eligible runs: 0.24% (min 0.00%, max 0.73%).

#### Read-time echo rule

Raw is every saved Me line; shown is after the rule. Hidden genuine words are near-speaker reference words recognized correctly in a hidden Me line.

| Run | Talk state | Me lines hidden | Me words hidden | Far words in Me, raw | Far words in Me, shown | Genuine Me words hidden | Me WER raw | Me WER shown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Echo only | 2 | 7 | 6 of 412 (1.46%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 1 | Near only | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 8.71% | 8.71% |
| 1 | Double talk | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 376 (0.00%) | 18.36% | 18.36% |
| 2 | Echo only | 2 | 7 | 8 of 412 (1.94%) | 1 of 412 (0.24%) | 0 | n/a | n/a |
| 2 | Near only | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 8.71% | 8.71% |
| 2 | Double talk | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 377 (0.00%) | 17.92% | 17.92% |
| 3 | Echo only | 1 | 3 | 6 of 412 (1.46%) | 3 of 412 (0.73%) | 0 | n/a | n/a |
| 3 | Near only | 0 | 0 | n/a | n/a | 0 of 398 (0.00%) | 9.18% | 9.18% |
| 3 | Double talk | 0 | 0 | 24 of 483 (4.97%) | 24 of 483 (4.97%) | 0 of 373 (0.00%) | 19.03% | 19.03% |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Them (call source)

| Run | Far alone WER (echo-only blocks) | Double-talk WER |
| --- | --- | --- |
| 1 | 11.89% | 8.07% |
| 2 | 11.65% | 10.14% |
| 3 | 11.17% | 8.70% |

Median Them WER, far alone across 3 eligible runs: 11.65% (min 11.17%, max 11.89%).

#### Lag during a call

Spoken to visible, as in the live benchmark, per source, with preview growth counted per source. Samples pooled across finished pairs. The run waits after Stop until every chunk is final and the page shows every final line, so tail lines are included.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 3.38 s | 3.99 s | 4.35 s | 300 | 15.87 s | 28.04 s | 31.94 s | 128 |
| 1 | Them | 2.67 s | 3.43 s | 4.61 s | 277 | 12.99 s | 21.66 s | 23.75 s | 120 |
| 2 | Me | 3.37 s | 3.99 s | 4.35 s | 296 | 15.49 s | 27.74 s | 31.93 s | 134 |
| 2 | Them | 2.67 s | 3.37 s | 4.59 s | 291 | 13.13 s | 21.72 s | 23.82 s | 118 |
| 3 | Me | 3.37 s | 3.99 s | 4.26 s | 296 | 15.93 s | 27.77 s | 31.93 s | 128 |
| 3 | Them | 2.72 s | 3.41 s | 4.59 s | 269 | 13.03 s | 21.61 s | 23.75 s | 121 |

| Run | Me finals first shown after Stop | Them finals first shown after Stop |
| --- | --- | --- |
| 1 | 28 | 24 |
| 2 | 31 | 24 |
| 3 | 29 | 24 |

Median Me preview p50 across 3 eligible runs: 3.37 s (min 3.37 s, max 3.38 s).
Median Me final p50 across 3 eligible runs: 15.87 s (min 15.49 s, max 15.93 s).
Median Them preview p50 across 3 eligible runs: 2.67 s (min 2.67 s, max 2.72 s).
Median Them final p50 across 3 eligible runs: 13.03 s (min 12.99 s, max 13.13 s).

#### Echo cancellation

From the server: microphone frames processed by the AEC worker (`echoStats`), DTLN-aec frames/active share/compute/unavailable counts when enabled, the share of their samples that had call audio to cancel against, the wait for that audio, worker failures, and the once-per-recording notices that AEC passed raw audio or DTLN fell back.

| Run | Pair | Mic frames | Through AEC | Through DTLN | DTLN active | DTLN compute | DTLN unavailable | Reference covered | Mean wait | Max wait | Worker failures | Raw notices |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 131 | 128 | off | off | off | off | 99.96% | 995 ms | 1017 ms | 0 | 0 |
| 1 | IS1009a.D+TS3003a.A | 131 | 129 | off | off | off | off | 99.45% | 987 ms | 1013 ms | 0 | 0 |
| 1 | TS3003a.D+EN2002a.C | 131 | 128 | off | off | off | off | 99.95% | 995 ms | 1010 ms | 0 | 0 |
| 1 | EN2002a.B+ES2004b.D | 131 | 128 | off | off | off | off | 99.94% | 994 ms | 1017 ms | 0 | 0 |
| 1 | ES2004b.A+IS1009b.C | 131 | 128 | off | off | off | off | 99.93% | 994 ms | 1012 ms | 0 | 0 |
| 2 | ES2004a.B+IS1009a.A | 131 | 128 | off | off | off | off | 99.93% | 994 ms | 1015 ms | 0 | 0 |
| 2 | IS1009a.D+TS3003a.A | 131 | 129 | off | off | off | off | 99.45% | 987 ms | 1018 ms | 0 | 0 |
| 2 | TS3003a.D+EN2002a.C | 131 | 129 | off | off | off | off | 99.41% | 987 ms | 1021 ms | 0 | 0 |
| 2 | EN2002a.B+ES2004b.D | 131 | 129 | off | off | off | off | 99.44% | 987 ms | 1016 ms | 0 | 0 |
| 2 | ES2004b.A+IS1009b.C | 131 | 129 | off | off | off | off | 99.43% | 987 ms | 1019 ms | 0 | 0 |
| 3 | ES2004a.B+IS1009a.A | 131 | 129 | off | off | off | off | 99.45% | 987 ms | 1015 ms | 0 | 0 |
| 3 | IS1009a.D+TS3003a.A | 131 | 129 | off | off | off | off | 99.94% | 987 ms | 1010 ms | 0 | 0 |
| 3 | TS3003a.D+EN2002a.C | 131 | 129 | off | off | off | off | 99.43% | 987 ms | 1028 ms | 0 | 0 |
| 3 | EN2002a.B+ES2004b.D | 131 | 129 | off | off | off | off | 99.44% | 987 ms | 1011 ms | 0 | 0 |
| 3 | ES2004b.A+IS1009b.C | 131 | 129 | off | off | off | off | 99.42% | 987 ms | 1018 ms | 0 | 0 |

#### Per pair

| Run | Pair | Echo | Me near-only WER | Me double-talk WER | Far words in Me, echo only | Them WER, far alone | Genuine Me words hidden | Me final p50 | Them final p50 | Error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 3.41% | 21.70% | 0 of 83 (0.00%) | 9.64% | 0 of 172 (0.00%) | 16.86 s | 13.75 s |  |
| 1 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 16.44% | 0 of 59 (0.00%) | 5.08% | 0 of 133 (0.00%) | 16.14 s | 12.47 s |  |
| 1 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 5.38% | 13.41% | 0 of 100 (0.00%) | 7.00% | 0 of 164 (0.00%) | 13.74 s | 12.78 s |  |
| 1 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 8.82% | 14.29% | 0 of 83 (0.00%) | 10.84% | 0 of 146 (0.00%) | 16.87 s | 12.29 s |  |
| 1 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 24.73% | 0 of 87 (0.00%) | 25.29% | 0 of 160 (0.00%) | 15.39 s | 13.03 s |  |
| 2 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 3.41% | 23.58% | 0 of 83 (0.00%) | 9.64% | 0 of 171 (0.00%) | 15.02 s | 13.90 s |  |
| 2 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 27.40% | 0 of 59 (0.00%) | 5.08% | 0 of 125 (0.00%) | 16.07 s | 12.54 s |  |
| 2 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 4.30% | 9.76% | 1 of 100 (1.00%) | 5.00% | 0 of 167 (0.00%) | 14.53 s | 13.04 s |  |
| 2 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 10.29% | 12.24% | 0 of 83 (0.00%) | 9.64% | 0 of 147 (0.00%) | 16.57 s | 12.23 s |  |
| 2 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 17.20% | 0 of 87 (0.00%) | 27.59% | 0 of 166 (0.00%) | 15.42 s | 13.25 s |  |
| 3 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 3.41% | 24.53% | 0 of 83 (0.00%) | 8.43% | 0 of 170 (0.00%) | 17.08 s | 13.74 s |  |
| 3 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 23.29% | 0 of 59 (0.00%) | 5.08% | 0 of 128 (0.00%) | 16.07 s | 12.48 s |  |
| 3 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 5.38% | 12.20% | 0 of 100 (0.00%) | 5.00% | 0 of 164 (0.00%) | 16.11 s | 13.09 s |  |
| 3 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 11.76% | 10.20% | 3 of 83 (3.61%) | 9.64% | 0 of 149 (0.00%) | 15.80 s | 12.22 s |  |
| 3 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 24.73% | 0 of 87 (0.00%) | 26.44% | 0 of 160 (0.00%) | 15.48 s | 13.14 s |  |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

##### Diagnostic: reached server to available on server

LagMeter on the segments snapshot, from each source's PCM upload HTTP 201, pooled across finished pairs. A final counts when the line reaches the snapshot, which can be before the page shows it.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 2.30 s | 2.42 s | 6.41 s | 596 | 14.87 s | 23.79 s | 26.08 s | 128 |
| 1 | Them | 1.31 s | 1.56 s | 6.51 s | 618 | 11.90 s | 20.83 s | 22.87 s | 120 |
| 2 | Me | 2.30 s | 2.42 s | 5.65 s | 595 | 14.54 s | 24.20 s | 26.30 s | 134 |
| 2 | Them | 1.30 s | 1.54 s | 6.55 s | 618 | 12.04 s | 20.87 s | 22.78 s | 118 |
| 3 | Me | 2.30 s | 2.42 s | 5.69 s | 595 | 14.88 s | 24.15 s | 26.33 s | 128 |
| 3 | Them | 1.31 s | 1.54 s | 6.53 s | 616 | 11.87 s | 20.95 s | 22.88 s | 121 |

### Call cohort 3 — control, no echo

3 runs; 3 finished.

Normalizer: hearalong-2. Scoring commit: 552bf3d82c4b061d5c0392a00d7d26a18b77fc97; scoring dirty: false.

Condition: 6 blocks of 20 s per pair; room lp3k-direct-3refl-diffuse20to80ms-tau20-seed7; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | call | 2026-11-29T08:12:07.846Z | call run 3 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | call | 2026-11-29T07:27:12.838Z | call run 2 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | call | 2026-11-29T06:42:19.368Z | call run 1 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Me (microphone)

Finished pairs only, counts summed. The shown view is what the transcript displays after the read-time echo rule.

| Run | Pairs | Near-only WER | Double-talk WER | Me words in echo-only blocks | Far words in Me, echo only | Far words in Me, double talk | Genuine Me words hidden |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 5 | 9.41% | 7.52% | 5 | 1 of 412 (0.24%) | 23 of 483 (4.76%) | 0 of 818 (0.00%) |
| 2 | 5 | 9.65% | 6.64% | 0 | 0 of 412 (0.00%) | 24 of 483 (4.97%) | 0 of 821 (0.00%) |
| 3 | 5 | 11.06% | 7.74% | 0 | 0 of 412 (0.00%) | 23 of 483 (4.76%) | 0 of 810 (0.00%) |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

Median Me near-only WER across 3 eligible runs: 9.65% (min 9.41%, max 11.06%).
Median Me double-talk WER across 3 eligible runs: 7.52% (min 6.64%, max 7.74%).
Median far-word rate in Me, echo only across 3 eligible runs: 0.00% (min 0.00%, max 0.24%).

#### Read-time echo rule

Raw is every saved Me line; shown is after the rule. Hidden genuine words are near-speaker reference words recognized correctly in a hidden Me line.

| Run | Talk state | Me lines hidden | Me words hidden | Far words in Me, raw | Far words in Me, shown | Genuine Me words hidden | Me WER raw | Me WER shown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Echo only | 0 | 0 | 1 of 412 (0.24%) | 1 of 412 (0.24%) | 0 | n/a | n/a |
| 1 | Near only | 0 | 0 | n/a | n/a | 0 of 397 (0.00%) | 9.41% | 9.41% |
| 1 | Double talk | 0 | 0 | 23 of 483 (4.76%) | 23 of 483 (4.76%) | 0 of 421 (0.00%) | 7.52% | 7.52% |
| 2 | Echo only | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 2 | Near only | 0 | 0 | n/a | n/a | 0 of 396 (0.00%) | 9.65% | 9.65% |
| 2 | Double talk | 0 | 0 | 24 of 483 (4.97%) | 24 of 483 (4.97%) | 0 of 425 (0.00%) | 6.64% | 6.64% |
| 3 | Echo only | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 3 | Near only | 0 | 0 | n/a | n/a | 0 of 389 (0.00%) | 11.06% | 11.06% |
| 3 | Double talk | 0 | 0 | 23 of 483 (4.76%) | 23 of 483 (4.76%) | 0 of 421 (0.00%) | 7.74% | 7.74% |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Them (call source)

| Run | Far alone WER (echo-only blocks) | Double-talk WER |
| --- | --- | --- |
| 1 | 12.86% | 9.11% |
| 2 | 11.89% | 8.70% |
| 3 | 11.89% | 9.94% |

Median Them WER, far alone across 3 eligible runs: 11.89% (min 11.89%, max 12.86%).

#### Lag during a call

Spoken to visible, as in the live benchmark, per source, with preview growth counted per source. Samples pooled across finished pairs. The run waits after Stop until every chunk is final and the page shows every final line, so tail lines are included.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 3.35 s | 3.93 s | 6.74 s | 295 | 15.42 s | 28.11 s | 30.79 s | 131 |
| 1 | Them | 2.67 s | 3.43 s | 3.83 s | 271 | 13.07 s | 21.46 s | 23.83 s | 120 |
| 2 | Me | 3.35 s | 3.94 s | 4.24 s | 295 | 15.38 s | 27.50 s | 30.81 s | 132 |
| 2 | Them | 2.74 s | 3.44 s | 3.86 s | 270 | 13.19 s | 21.69 s | 23.82 s | 121 |
| 3 | Me | 3.35 s | 3.98 s | 5.05 s | 298 | 16.07 s | 28.12 s | 30.78 s | 128 |
| 3 | Them | 2.69 s | 3.42 s | 4.59 s | 283 | 13.08 s | 21.68 s | 23.85 s | 116 |

| Run | Me finals first shown after Stop | Them finals first shown after Stop |
| --- | --- | --- |
| 1 | 33 | 24 |
| 2 | 34 | 24 |
| 3 | 32 | 24 |

Median Me preview p50 across 3 eligible runs: 3.35 s (min 3.35 s, max 3.35 s).
Median Me final p50 across 3 eligible runs: 15.42 s (min 15.38 s, max 16.07 s).
Median Them preview p50 across 3 eligible runs: 2.69 s (min 2.67 s, max 2.74 s).
Median Them final p50 across 3 eligible runs: 13.08 s (min 13.07 s, max 13.19 s).

#### Echo cancellation

From the server: microphone frames processed by the AEC worker (`echoStats`), DTLN-aec frames/active share/compute/unavailable counts when enabled, the share of their samples that had call audio to cancel against, the wait for that audio, worker failures, and the once-per-recording notices that AEC passed raw audio or DTLN fell back.

| Run | Pair | Mic frames | Through AEC | Through DTLN | DTLN active | DTLN compute | DTLN unavailable | Reference covered | Mean wait | Max wait | Worker failures | Raw notices |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 131 | 129 | 128 | 57.86% | 13779 ms | 0 | 99.44% | 992 ms | 1026 ms | 0 | 0 |
| 1 | IS1009a.D+TS3003a.A | 131 | 128 | 128 | 54.66% | 13238 ms | 0 | 99.96% | 1000 ms | 1017 ms | 0 | 0 |
| 1 | TS3003a.D+EN2002a.C | 131 | 129 | 128 | 52.01% | 12763 ms | 0 | 99.43% | 992 ms | 1024 ms | 0 | 0 |
| 1 | EN2002a.B+ES2004b.D | 131 | 129 | 128 | 52.00% | 12965 ms | 0 | 99.44% | 991 ms | 1019 ms | 0 | 0 |
| 1 | ES2004b.A+IS1009b.C | 131 | 129 | 128 | 58.71% | 14230 ms | 0 | 99.44% | 992 ms | 1021 ms | 0 | 0 |
| 2 | ES2004a.B+IS1009a.A | 131 | 129 | 128 | 57.88% | 13821 ms | 0 | 99.43% | 991 ms | 1027 ms | 0 | 0 |
| 2 | IS1009a.D+TS3003a.A | 131 | 129 | 128 | 55.12% | 13407 ms | 0 | 99.41% | 992 ms | 1021 ms | 0 | 0 |
| 2 | TS3003a.D+EN2002a.C | 131 | 129 | 128 | 51.90% | 12797 ms | 0 | 99.95% | 992 ms | 1022 ms | 0 | 0 |
| 2 | EN2002a.B+ES2004b.D | 131 | 129 | 128 | 51.82% | 12844 ms | 0 | 99.45% | 991 ms | 1020 ms | 0 | 0 |
| 2 | ES2004b.A+IS1009b.C | 131 | 129 | 128 | 58.69% | 14209 ms | 0 | 99.44% | 992 ms | 1162 ms | 0 | 0 |
| 3 | ES2004a.B+IS1009a.A | 131 | 129 | 128 | 57.88% | 13915 ms | 0 | 99.45% | 992 ms | 1024 ms | 0 | 0 |
| 3 | IS1009a.D+TS3003a.A | 131 | 129 | 128 | 54.81% | 13222 ms | 0 | 99.96% | 992 ms | 1037 ms | 0 | 0 |
| 3 | TS3003a.D+EN2002a.C | 131 | 129 | 128 | 52.14% | 12836 ms | 0 | 99.43% | 991 ms | 1026 ms | 0 | 0 |
| 3 | EN2002a.B+ES2004b.D | 131 | 129 | 128 | 52.04% | 12871 ms | 0 | 99.44% | 991 ms | 1019 ms | 0 | 0 |
| 3 | ES2004b.A+IS1009b.C | 131 | 128 | 128 | 58.42% | 14252 ms | 0 | 99.94% | 1000 ms | 1020 ms | 0 | 0 |

#### Per pair

| Run | Pair | Echo | Me near-only WER | Me double-talk WER | Far words in Me, echo only | Them WER, far alone | Genuine Me words hidden | Me final p50 | Them final p50 | Error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | none | 6.82% | 7.55% | 0 of 83 (0.00%) | 9.64% | 0 of 181 (0.00%) | 16.66 s | 13.59 s |  |
| 1 | IS1009a.D+TS3003a.A | none | 11.39% | 12.33% | 0 of 59 (0.00%) | 5.08% | 0 of 137 (0.00%) | 16.06 s | 12.55 s |  |
| 1 | TS3003a.D+EN2002a.C | none | 6.45% | 6.10% | 1 of 100 (1.00%) | 5.00% | 0 of 169 (0.00%) | 14.62 s | 13.09 s |  |
| 1 | EN2002a.B+ES2004b.D | none | 10.29% | 6.12% | 0 of 83 (0.00%) | 9.64% | 0 of 154 (0.00%) | 15.02 s | 12.22 s |  |
| 1 | ES2004b.A+IS1009b.C | none | 12.37% | 6.45% | 0 of 87 (0.00%) | 33.33% | 0 of 177 (0.00%) | 15.01 s | 13.25 s |  |
| 2 | ES2004a.B+IS1009a.A | none | 6.82% | 6.60% | 0 of 83 (0.00%) | 9.64% | 0 of 182 (0.00%) | 18.45 s | 14.46 s |  |
| 2 | IS1009a.D+TS3003a.A | none | 12.66% | 12.33% | 0 of 59 (0.00%) | 5.08% | 0 of 136 (0.00%) | 16.09 s | 12.46 s |  |
| 2 | TS3003a.D+EN2002a.C | none | 6.45% | 4.88% | 0 of 100 (0.00%) | 5.00% | 0 of 170 (0.00%) | 14.70 s | 13.08 s |  |
| 2 | EN2002a.B+ES2004b.D | none | 10.29% | 5.10% | 0 of 83 (0.00%) | 12.05% | 0 of 155 (0.00%) | 15.04 s | 12.34 s |  |
| 2 | ES2004b.A+IS1009b.C | none | 12.37% | 5.38% | 0 of 87 (0.00%) | 26.44% | 0 of 178 (0.00%) | 15.01 s | 13.35 s |  |
| 3 | ES2004a.B+IS1009a.A | none | 5.68% | 6.60% | 0 of 83 (0.00%) | 8.43% | 0 of 184 (0.00%) | 16.86 s | 13.73 s |  |
| 3 | IS1009a.D+TS3003a.A | none | 12.66% | 12.33% | 0 of 59 (0.00%) | 6.78% | 0 of 136 (0.00%) | 16.14 s | 12.50 s |  |
| 3 | TS3003a.D+EN2002a.C | none | 13.98% | 8.54% | 0 of 100 (0.00%) | 5.00% | 0 of 159 (0.00%) | 17.26 s | 13.04 s |  |
| 3 | EN2002a.B+ES2004b.D | none | 10.29% | 6.12% | 0 of 83 (0.00%) | 10.84% | 0 of 154 (0.00%) | 15.34 s | 12.23 s |  |
| 3 | ES2004b.A+IS1009b.C | none | 12.37% | 6.45% | 0 of 87 (0.00%) | 27.59% | 0 of 177 (0.00%) | 15.03 s | 13.27 s |  |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

##### Diagnostic: reached server to available on server

LagMeter on the segments snapshot, from each source's PCM upload HTTP 201, pooled across finished pairs. A final counts when the line reaches the snapshot, which can be before the page shows it.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 2.32 s | 2.44 s | 6.59 s | 603 | 14.10 s | 23.09 s | 27.10 s | 131 |
| 1 | Them | 1.30 s | 1.52 s | 5.79 s | 616 | 11.99 s | 20.90 s | 22.78 s | 120 |
| 2 | Me | 2.31 s | 2.43 s | 6.59 s | 603 | 14.12 s | 23.09 s | 27.23 s | 132 |
| 2 | Them | 1.30 s | 1.55 s | 6.55 s | 618 | 12.70 s | 21.02 s | 22.78 s | 121 |
| 3 | Me | 2.31 s | 2.44 s | 6.59 s | 612 | 14.87 s | 23.77 s | 29.00 s | 128 |
| 3 | Them | 1.31 s | 1.54 s | 6.58 s | 617 | 12.07 s | 20.91 s | 22.80 s | 116 |

### Call cohort 4 — raw, with echo, AEC off

3 runs; 3 finished.

Normalizer: hearalong-2. Scoring commit: 552bf3d82c4b061d5c0392a00d7d26a18b77fc97; scoring dirty: false.

Condition: 6 blocks of 20 s per pair; room lp3k-direct-3refl-diffuse20to80ms-tau20-seed7; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | call | 2026-11-29T08:12:07.846Z | call run 3 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | call | 2026-11-29T07:27:12.838Z | call run 2 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | call | 2026-11-29T06:42:19.368Z | call run 1 (4 conditions, DTLN) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 552bf3d82c4b061d5c0392a00d7d26a18b77fc97 | false | v22.22.2 | 27.2.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Me (microphone)

Finished pairs only, counts summed. The shown view is what the transcript displays after the read-time echo rule.

| Run | Pairs | Near-only WER | Double-talk WER | Me words in echo-only blocks | Far words in Me, echo only | Far words in Me, double talk | Genuine Me words hidden |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 5 | 8.94% | 35.40% | 38 | 32 of 412 (7.77%) | 30 of 483 (6.21%) | 0 of 702 (0.00%) |
| 2 | 5 | 9.65% | 38.94% | 36 | 31 of 412 (7.52%) | 28 of 483 (5.80%) | 1 of 684 (0.15%) |
| 3 | 5 | 8.47% | 35.40% | 52 | 41 of 412 (9.95%) | 30 of 483 (6.21%) | 1 of 703 (0.14%) |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

Median Me near-only WER across 3 eligible runs: 8.94% (min 8.47%, max 9.65%).
Median Me double-talk WER across 3 eligible runs: 35.40% (min 35.40%, max 38.94%).
Median far-word rate in Me, echo only across 3 eligible runs: 7.77% (min 7.52%, max 9.95%).

#### Read-time echo rule

Raw is every saved Me line; shown is after the rule. Hidden genuine words are near-speaker reference words recognized correctly in a hidden Me line.

| Run | Talk state | Me lines hidden | Me words hidden | Far words in Me, raw | Far words in Me, shown | Genuine Me words hidden | Me WER raw | Me WER shown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Echo only | 51 | 318 | 335 of 412 (81.31%) | 32 of 412 (7.77%) | 0 | n/a | n/a |
| 1 | Near only | 0 | 0 | n/a | n/a | 0 of 400 (0.00%) | 8.94% | 8.94% |
| 1 | Double talk | 10 | 59 | 79 of 483 (16.36%) | 30 of 483 (6.21%) | 0 of 302 (0.00%) | 37.39% | 35.40% |
| 2 | Echo only | 52 | 321 | 337 of 412 (81.80%) | 31 of 412 (7.52%) | 0 | n/a | n/a |
| 2 | Near only | 0 | 0 | n/a | n/a | 0 of 397 (0.00%) | 9.65% | 9.65% |
| 2 | Double talk | 11 | 63 | 80 of 483 (16.56%) | 28 of 483 (5.80%) | 1 of 287 (0.35%) | 40.71% | 38.94% |
| 3 | Echo only | 51 | 310 | 338 of 412 (82.04%) | 41 of 412 (9.95%) | 0 | n/a | n/a |
| 3 | Near only | 0 | 0 | n/a | n/a | 0 of 401 (0.00%) | 8.47% | 8.47% |
| 3 | Double talk | 11 | 62 | 81 of 483 (16.77%) | 30 of 483 (6.21%) | 1 of 302 (0.33%) | 36.95% | 35.40% |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Them (call source)

| Run | Far alone WER (echo-only blocks) | Double-talk WER |
| --- | --- | --- |
| 1 | 12.14% | 10.35% |
| 2 | 11.89% | 8.90% |
| 3 | 13.35% | 9.32% |

Median Them WER, far alone across 3 eligible runs: 12.14% (min 11.89%, max 13.35%).

#### Lag during a call

Spoken to visible, as in the live benchmark, per source, with preview growth counted per source. Samples pooled across finished pairs. The run waits after Stop until every chunk is final and the page shows every final line, so tail lines are included.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 2.33 s | 2.97 s | 14.16 s | 341 | 15.90 s | 26.37 s | 31.92 s | 128 |
| 1 | Them | 2.79 s | 3.45 s | 4.59 s | 287 | 13.10 s | 21.47 s | 23.74 s | 117 |
| 2 | Me | 2.33 s | 3.01 s | 19.17 s | 331 | 16.00 s | 26.24 s | 31.94 s | 125 |
| 2 | Them | 2.79 s | 3.46 s | 4.59 s | 290 | 12.91 s | 21.46 s | 23.82 s | 118 |
| 3 | Me | 2.32 s | 2.94 s | 10.99 s | 333 | 16.09 s | 26.10 s | 32.06 s | 130 |
| 3 | Them | 2.74 s | 3.41 s | 3.81 s | 273 | 13.13 s | 21.42 s | 23.83 s | 122 |

| Run | Me finals first shown after Stop | Them finals first shown after Stop |
| --- | --- | --- |
| 1 | 21 | 24 |
| 2 | 21 | 24 |
| 3 | 22 | 24 |

Median Me preview p50 across 3 eligible runs: 2.33 s (min 2.32 s, max 2.33 s).
Median Me final p50 across 3 eligible runs: 16.00 s (min 15.90 s, max 16.09 s).
Median Them preview p50 across 3 eligible runs: 2.79 s (min 2.74 s, max 2.79 s).
Median Them final p50 across 3 eligible runs: 13.10 s (min 12.91 s, max 13.13 s).

#### Echo cancellation

From the server: microphone frames processed by the AEC worker (`echoStats`), DTLN-aec frames/active share/compute/unavailable counts when enabled, the share of their samples that had call audio to cancel against, the wait for that audio, worker failures, and the once-per-recording notices that AEC passed raw audio or DTLN fell back.

| Run | Pair | Mic frames | Through AEC | Through DTLN | DTLN active | DTLN compute | DTLN unavailable | Reference covered | Mean wait | Max wait | Worker failures | Raw notices |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 131 | off | off | off | off | off | off | off | off | off | off |
| 1 | IS1009a.D+TS3003a.A | 131 | off | off | off | off | off | off | off | off | off | off |
| 1 | TS3003a.D+EN2002a.C | 131 | off | off | off | off | off | off | off | off | off | off |
| 1 | EN2002a.B+ES2004b.D | 131 | off | off | off | off | off | off | off | off | off | off |
| 1 | ES2004b.A+IS1009b.C | 131 | off | off | off | off | off | off | off | off | off | off |
| 2 | ES2004a.B+IS1009a.A | 131 | off | off | off | off | off | off | off | off | off | off |
| 2 | IS1009a.D+TS3003a.A | 131 | off | off | off | off | off | off | off | off | off | off |
| 2 | TS3003a.D+EN2002a.C | 131 | off | off | off | off | off | off | off | off | off | off |
| 2 | EN2002a.B+ES2004b.D | 131 | off | off | off | off | off | off | off | off | off | off |
| 2 | ES2004b.A+IS1009b.C | 131 | off | off | off | off | off | off | off | off | off | off |
| 3 | ES2004a.B+IS1009a.A | 131 | off | off | off | off | off | off | off | off | off | off |
| 3 | IS1009a.D+TS3003a.A | 131 | off | off | off | off | off | off | off | off | off | off |
| 3 | TS3003a.D+EN2002a.C | 131 | off | off | off | off | off | off | off | off | off | off |
| 3 | EN2002a.B+ES2004b.D | 131 | off | off | off | off | off | off | off | off | off | off |
| 3 | ES2004b.A+IS1009b.C | 131 | off | off | off | off | off | off | off | off | off | off |

#### Per pair

| Run | Pair | Echo | Me near-only WER | Me double-talk WER | Far words in Me, echo only | Them WER, far alone | Genuine Me words hidden | Me final p50 | Them final p50 | Error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 3.41% | 67.92% | 0 of 83 (0.00%) | 9.64% | 0 of 123 (0.00%) | 16.53 s | 14.46 s |  |
| 1 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 10.13% | 23.29% | 8 of 59 (13.56%) | 8.47% | 0 of 130 (0.00%) | 16.05 s | 12.46 s |  |
| 1 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 6.45% | 21.95% | 0 of 100 (0.00%) | 5.00% | 0 of 156 (0.00%) | 13.75 s | 13.08 s |  |
| 1 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 11.76% | 21.43% | 5 of 83 (6.02%) | 9.64% | 0 of 141 (0.00%) | 17.18 s | 12.23 s |  |
| 1 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 34.41% | 19 of 87 (21.84%) | 27.59% | 0 of 152 (0.00%) | 15.81 s | 13.13 s |  |
| 2 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 4.55% | 67.92% | 0 of 83 (0.00%) | 9.64% | 1 of 123 (0.81%) | 16.66 s | 13.56 s |  |
| 2 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 38.36% | 8 of 59 (13.56%) | 5.08% | 0 of 117 (0.00%) | 16.12 s | 12.46 s |  |
| 2 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 6.45% | 28.05% | 0 of 100 (0.00%) | 6.00% | 0 of 150 (0.00%) | 13.74 s | 13.08 s |  |
| 2 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 11.76% | 21.43% | 5 of 83 (6.02%) | 9.64% | 0 of 141 (0.00%) | 17.19 s | 12.23 s |  |
| 2 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 34.41% | 18 of 87 (20.69%) | 27.59% | 0 of 153 (0.00%) | 15.78 s | 13.07 s |  |
| 3 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 2.27% | 65.09% | 3 of 83 (3.61%) | 8.43% | 1 of 129 (0.78%) | 17.20 s | 13.73 s |  |
| 3 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 10.13% | 23.29% | 8 of 59 (13.56%) | 8.47% | 0 of 130 (0.00%) | 16.07 s | 12.48 s |  |
| 3 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 5.38% | 28.05% | 0 of 100 (0.00%) | 5.00% | 0 of 150 (0.00%) | 13.72 s | 13.04 s |  |
| 3 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 11.76% | 19.39% | 2 of 83 (2.41%) | 10.84% | 0 of 142 (0.00%) | 17.44 s | 12.29 s |  |
| 3 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 34.41% | 28 of 87 (32.18%) | 33.33% | 0 of 152 (0.00%) | 15.70 s | 13.25 s |  |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

##### Diagnostic: reached server to available on server

LagMeter on the segments snapshot, from each source's PCM upload HTTP 201, pooled across finished pairs. A final counts when the line reaches the snapshot, which can be before the page shows it.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 1.31 s | 1.44 s | 5.70 s | 623 | 14.81 s | 23.24 s | 25.26 s | 128 |
| 1 | Them | 1.32 s | 1.55 s | 6.51 s | 619 | 12.01 s | 20.81 s | 22.86 s | 117 |
| 2 | Me | 1.32 s | 1.43 s | 5.69 s | 624 | 14.87 s | 23.19 s | 25.27 s | 125 |
| 2 | Them | 1.32 s | 1.57 s | 6.52 s | 618 | 11.85 s | 20.74 s | 22.89 s | 118 |
| 3 | Me | 1.30 s | 1.44 s | 6.66 s | 626 | 14.96 s | 23.11 s | 25.22 s | 130 |
| 3 | Them | 1.31 s | 1.57 s | 6.53 s | 619 | 12.04 s | 20.72 s | 22.88 s | 122 |

### Call cohort 5 — with echo

3 runs; 3 finished.

Normalizer: hearalong-2. Scoring commit: d63570d70f475b7ad3644d1d885b543c0a97810e; scoring dirty: false.

Condition: 6 blocks of 20 s per pair; room lp3k-direct-3refl-diffuse20to80ms-tau20-seed7; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | call | 2026-11-28T07:23:45.980Z | call run 3 (3 conditions) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | d63570d70f475b7ad3644d1d885b543c0a97810e | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | call | 2026-11-28T06:49:33.956Z | call run 2 (3 conditions) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | d63570d70f475b7ad3644d1d885b543c0a97810e | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | call | 2026-11-28T06:15:51.816Z | call run 1 (3 conditions) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | d63570d70f475b7ad3644d1d885b543c0a97810e | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Me (microphone)

Finished pairs only, counts summed. The shown view is what the transcript displays after the read-time echo rule.

| Run | Pairs | Near-only WER | Double-talk WER | Me words in echo-only blocks | Far words in Me, echo only | Far words in Me, double talk | Genuine Me words hidden |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 5 | 8.94% | 22.12% | 14 | 5 of 412 (1.21%) | 27 of 483 (5.59%) | 0 of 757 (0.00%) |
| 2 | 5 | 9.18% | 20.13% | 11 | 5 of 412 (1.21%) | 25 of 483 (5.18%) | 0 of 765 (0.00%) |
| 3 | 5 | 8.94% | 17.48% | 12 | 4 of 412 (0.97%) | 26 of 483 (5.38%) | 0 of 779 (0.00%) |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

Median Me near-only WER across 3 eligible runs: 8.94% (min 8.94%, max 9.18%).
Median Me double-talk WER across 3 eligible runs: 20.13% (min 17.48%, max 22.12%).
Median far-word rate in Me, echo only across 3 eligible runs: 1.21% (min 0.97%, max 1.21%).

#### Read-time echo rule

Raw is every saved Me line; shown is after the rule. Hidden genuine words are near-speaker reference words recognized correctly in a hidden Me line.

| Run | Talk state | Me lines hidden | Me words hidden | Far words in Me, raw | Far words in Me, shown | Genuine Me words hidden | Me WER raw | Me WER shown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Echo only | 2 | 7 | 11 of 412 (2.67%) | 5 of 412 (1.21%) | 0 | n/a | n/a |
| 1 | Near only | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 8.94% | 8.94% |
| 1 | Double talk | 0 | 0 | 27 of 483 (5.59%) | 27 of 483 (5.59%) | 0 of 358 (0.00%) | 22.12% | 22.12% |
| 2 | Echo only | 1 | 3 | 8 of 412 (1.94%) | 5 of 412 (1.21%) | 0 | n/a | n/a |
| 2 | Near only | 0 | 0 | n/a | n/a | 0 of 398 (0.00%) | 9.18% | 9.18% |
| 2 | Double talk | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 367 (0.00%) | 20.13% | 20.13% |
| 3 | Echo only | 1 | 3 | 7 of 412 (1.70%) | 4 of 412 (0.97%) | 0 | n/a | n/a |
| 3 | Near only | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 8.94% | 8.94% |
| 3 | Double talk | 0 | 0 | 26 of 483 (5.38%) | 26 of 483 (5.38%) | 0 of 380 (0.00%) | 17.48% | 17.48% |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Them (call source)

| Run | Far alone WER (echo-only blocks) | Double-talk WER |
| --- | --- | --- |
| 1 | 12.14% | 10.35% |
| 2 | 13.83% | 8.90% |
| 3 | 12.62% | 10.97% |

Median Them WER, far alone across 3 eligible runs: 12.62% (min 12.14%, max 13.83%).

#### Lag during a call

Spoken to visible, as in the live benchmark, per source, with preview growth counted per source. Samples pooled across finished pairs. The run waits after Stop until every chunk is final and the page shows every final line, so tail lines are included.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 3.38 s | 3.97 s | 4.34 s | 297 | 15.49 s | 27.73 s | 31.94 s | 134 |
| 1 | Them | 2.67 s | 3.34 s | 3.55 s | 284 | 13.03 s | 21.49 s | 23.82 s | 115 |
| 2 | Me | 3.38 s | 3.98 s | 4.33 s | 292 | 15.66 s | 27.66 s | 31.92 s | 127 |
| 2 | Them | 2.74 s | 3.46 s | 4.58 s | 283 | 13.14 s | 21.74 s | 23.81 s | 115 |
| 3 | Me | 3.37 s | 3.99 s | 4.35 s | 296 | 15.43 s | 28.05 s | 31.93 s | 130 |
| 3 | Them | 2.70 s | 3.42 s | 3.59 s | 287 | 13.29 s | 21.73 s | 23.83 s | 116 |

| Run | Me finals first shown after Stop | Them finals first shown after Stop |
| --- | --- | --- |
| 1 | 31 | 24 |
| 2 | 27 | 24 |
| 3 | 28 | 24 |

Median Me preview p50 across 3 eligible runs: 3.38 s (min 3.37 s, max 3.38 s).
Median Me final p50 across 3 eligible runs: 15.49 s (min 15.43 s, max 15.66 s).
Median Them preview p50 across 3 eligible runs: 2.70 s (min 2.67 s, max 2.74 s).
Median Them final p50 across 3 eligible runs: 13.14 s (min 13.03 s, max 13.29 s).

#### Echo cancellation

From the server: microphone frames processed by the AEC worker (`echoStats`), DTLN-aec frames/active share/compute/unavailable counts when enabled, the share of their samples that had call audio to cancel against, the wait for that audio, worker failures, and the once-per-recording notices that AEC passed raw audio or DTLN fell back.

| Run | Pair | Mic frames | Through AEC | Reference covered | Mean wait | Max wait | Worker failures | Raw notices |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 131 | 128 | 99.94% | 1005 ms | 1030 ms | 0 | 0 |
| 1 | IS1009a.D+TS3003a.A | 131 | 129 | 99.44% | 999 ms | 1033 ms | 0 | 0 |
| 1 | TS3003a.D+EN2002a.C | 131 | 129 | 99.44% | 999 ms | 1026 ms | 0 | 0 |
| 1 | EN2002a.B+ES2004b.D | 131 | 128 | 99.94% | 1005 ms | 1023 ms | 0 | 0 |
| 1 | ES2004b.A+IS1009b.C | 131 | 129 | 99.43% | 999 ms | 1025 ms | 0 | 0 |
| 2 | ES2004a.B+IS1009a.A | 131 | 128 | 99.94% | 1005 ms | 1026 ms | 0 | 0 |
| 2 | IS1009a.D+TS3003a.A | 131 | 129 | 99.45% | 999 ms | 1027 ms | 0 | 0 |
| 2 | TS3003a.D+EN2002a.C | 131 | 129 | 99.44% | 998 ms | 1026 ms | 0 | 0 |
| 2 | EN2002a.B+ES2004b.D | 131 | 129 | 99.44% | 999 ms | 1026 ms | 0 | 0 |
| 2 | ES2004b.A+IS1009b.C | 131 | 129 | 99.44% | 999 ms | 1027 ms | 0 | 0 |
| 3 | ES2004a.B+IS1009a.A | 131 | 129 | 99.41% | 997 ms | 1022 ms | 0 | 0 |
| 3 | IS1009a.D+TS3003a.A | 131 | 128 | 99.94% | 1007 ms | 1024 ms | 0 | 0 |
| 3 | TS3003a.D+EN2002a.C | 131 | 128 | 99.96% | 1007 ms | 1029 ms | 0 | 0 |
| 3 | EN2002a.B+ES2004b.D | 130 | 128 | 99.45% | 1006 ms | 1022 ms | 0 | 0 |
| 3 | ES2004b.A+IS1009b.C | 131 | 129 | 99.44% | 999 ms | 1024 ms | 0 | 0 |

#### Per pair

| Run | Pair | Echo | Me near-only WER | Me double-talk WER | Far words in Me, echo only | Them WER, far alone | Genuine Me words hidden | Me final p50 | Them final p50 | Error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 3.41% | 25.47% | 0 of 83 (0.00%) | 9.64% | 0 of 168 (0.00%) | 14.87 s | 14.40 s |  |
| 1 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 27.40% | 0 of 59 (0.00%) | 5.08% | 0 of 125 (0.00%) | 16.06 s | 12.54 s |  |
| 1 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 4.30% | 14.63% | 1 of 100 (1.00%) | 6.00% | 0 of 163 (0.00%) | 14.93 s | 12.78 s |  |
| 1 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 11.76% | 18.37% | 4 of 83 (4.82%) | 10.84% | 0 of 141 (0.00%) | 16.26 s | 12.24 s |  |
| 1 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 24.73% | 0 of 87 (0.00%) | 27.59% | 0 of 160 (0.00%) | 15.41 s | 13.10 s |  |
| 2 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 3.41% | 33.02% | 0 of 83 (0.00%) | 9.64% | 0 of 160 (0.00%) | 16.21 s | 14.39 s |  |
| 2 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 24.66% | 0 of 59 (0.00%) | 5.08% | 0 of 127 (0.00%) | 16.14 s | 12.66 s |  |
| 2 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 5.38% | 6.10% | 1 of 100 (1.00%) | 5.00% | 0 of 169 (0.00%) | 13.74 s | 13.07 s |  |
| 2 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 11.76% | 15.31% | 4 of 83 (4.82%) | 9.64% | 0 of 144 (0.00%) | 16.27 s | 12.22 s |  |
| 2 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 19.35% | 0 of 87 (0.00%) | 37.93% | 0 of 165 (0.00%) | 15.50 s | 13.14 s |  |
| 3 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 3.41% | 22.64% | 0 of 83 (0.00%) | 9.64% | 0 of 171 (0.00%) | 15.03 s | 14.41 s |  |
| 3 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 11.39% | 17.81% | 0 of 59 (0.00%) | 5.08% | 0 of 133 (0.00%) | 15.70 s | 12.46 s |  |
| 3 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 5.38% | 9.76% | 0 of 100 (0.00%) | 5.00% | 0 of 167 (0.00%) | 13.75 s | 13.11 s |  |
| 3 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 11.76% | 14.29% | 4 of 83 (4.82%) | 9.64% | 0 of 145 (0.00%) | 16.86 s | 12.23 s |  |
| 3 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 21.51% | 0 of 87 (0.00%) | 32.18% | 0 of 163 (0.00%) | 15.43 s | 14.64 s |  |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

##### Diagnostic: reached server to available on server

LagMeter on the segments snapshot, from each source's PCM upload HTTP 201, pooled across finished pairs. A final counts when the line reaches the snapshot, which can be before the page shows it.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 2.32 s | 2.43 s | 5.69 s | 596 | 14.47 s | 24.15 s | 26.11 s | 134 |
| 1 | Them | 1.32 s | 1.55 s | 5.62 s | 617 | 11.86 s | 20.77 s | 22.87 s | 115 |
| 2 | Me | 2.31 s | 2.43 s | 5.69 s | 596 | 14.79 s | 23.87 s | 26.34 s | 127 |
| 2 | Them | 1.30 s | 1.51 s | 6.55 s | 617 | 12.07 s | 20.91 s | 22.78 s | 115 |
| 3 | Me | 2.30 s | 2.43 s | 5.65 s | 596 | 14.13 s | 23.72 s | 26.30 s | 130 |
| 3 | Them | 1.31 s | 1.53 s | 5.57 s | 618 | 12.73 s | 20.88 s | 22.86 s | 116 |

### Call cohort 6 — control, no echo

3 runs; 3 finished.

Normalizer: hearalong-2. Scoring commit: d63570d70f475b7ad3644d1d885b543c0a97810e; scoring dirty: false.

Condition: 6 blocks of 20 s per pair; room lp3k-direct-3refl-diffuse20to80ms-tau20-seed7; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | call | 2026-11-28T07:23:45.980Z | call run 3 (3 conditions) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | d63570d70f475b7ad3644d1d885b543c0a97810e | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | call | 2026-11-28T06:49:33.956Z | call run 2 (3 conditions) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | d63570d70f475b7ad3644d1d885b543c0a97810e | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | call | 2026-11-28T06:15:51.816Z | call run 1 (3 conditions) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | d63570d70f475b7ad3644d1d885b543c0a97810e | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Me (microphone)

Finished pairs only, counts summed. The shown view is what the transcript displays after the read-time echo rule.

| Run | Pairs | Near-only WER | Double-talk WER | Me words in echo-only blocks | Far words in Me, echo only | Far words in Me, double talk | Genuine Me words hidden |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 5 | 11.53% | 9.51% | 0 | 0 of 412 (0.00%) | 23 of 483 (4.76%) | 0 of 804 (0.00%) |
| 2 | 5 | 11.29% | 8.63% | 0 | 0 of 412 (0.00%) | 25 of 483 (5.18%) | 0 of 809 (0.00%) |
| 3 | 5 | 11.29% | 8.41% | 0 | 0 of 412 (0.00%) | 25 of 483 (5.18%) | 0 of 811 (0.00%) |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

Median Me near-only WER across 3 eligible runs: 11.29% (min 11.29%, max 11.53%).
Median Me double-talk WER across 3 eligible runs: 8.63% (min 8.41%, max 9.51%).
Median far-word rate in Me, echo only across 3 eligible runs: 0.00% (min 0.00%, max 0.00%).

#### Read-time echo rule

Raw is every saved Me line; shown is after the rule. Hidden genuine words are near-speaker reference words recognized correctly in a hidden Me line.

| Run | Talk state | Me lines hidden | Me words hidden | Far words in Me, raw | Far words in Me, shown | Genuine Me words hidden | Me WER raw | Me WER shown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Echo only | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 1 | Near only | 0 | 0 | n/a | n/a | 0 of 388 (0.00%) | 11.53% | 11.53% |
| 1 | Double talk | 0 | 0 | 23 of 483 (4.76%) | 23 of 483 (4.76%) | 0 of 416 (0.00%) | 9.51% | 9.51% |
| 2 | Echo only | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 2 | Near only | 0 | 0 | n/a | n/a | 0 of 389 (0.00%) | 11.29% | 11.29% |
| 2 | Double talk | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 420 (0.00%) | 8.63% | 8.63% |
| 3 | Echo only | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 3 | Near only | 0 | 0 | n/a | n/a | 0 of 388 (0.00%) | 11.29% | 11.29% |
| 3 | Double talk | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 423 (0.00%) | 8.41% | 8.41% |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Them (call source)

| Run | Far alone WER (echo-only blocks) | Double-talk WER |
| --- | --- | --- |
| 1 | 13.11% | 9.94% |
| 2 | 12.38% | 8.70% |
| 3 | 13.35% | 8.90% |

Median Them WER, far alone across 3 eligible runs: 13.11% (min 12.38%, max 13.35%).

#### Lag during a call

Spoken to visible, as in the live benchmark, per source, with preview growth counted per source. Samples pooled across finished pairs. The run waits after Stop until every chunk is final and the page shows every final line, so tail lines are included.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 3.34 s | 3.97 s | 5.07 s | 304 | 15.98 s | 28.08 s | 30.78 s | 120 |
| 1 | Them | 2.78 s | 3.46 s | 3.82 s | 285 | 13.09 s | 21.45 s | 23.81 s | 119 |
| 2 | Me | 3.35 s | 3.99 s | 5.06 s | 304 | 16.02 s | 28.15 s | 30.79 s | 121 |
| 2 | Them | 2.71 s | 3.42 s | 3.83 s | 273 | 13.14 s | 21.65 s | 23.83 s | 120 |
| 3 | Me | 3.37 s | 4.00 s | 5.04 s | 305 | 16.00 s | 27.06 s | 30.85 s | 120 |
| 3 | Them | 2.54 s | 3.36 s | 3.55 s | 292 | 13.19 s | 21.70 s | 23.82 s | 116 |

| Run | Me finals first shown after Stop | Them finals first shown after Stop |
| --- | --- | --- |
| 1 | 24 | 25 |
| 2 | 24 | 24 |
| 3 | 24 | 24 |

Median Me preview p50 across 3 eligible runs: 3.35 s (min 3.34 s, max 3.37 s).
Median Me final p50 across 3 eligible runs: 16.00 s (min 15.98 s, max 16.02 s).
Median Them preview p50 across 3 eligible runs: 2.71 s (min 2.54 s, max 2.78 s).
Median Them final p50 across 3 eligible runs: 13.14 s (min 13.09 s, max 13.19 s).

#### Echo cancellation

From the server: microphone frames processed by the AEC worker (`echoStats`), DTLN-aec frames/active share/compute/unavailable counts when enabled, the share of their samples that had call audio to cancel against, the wait for that audio, worker failures, and the once-per-recording notices that AEC passed raw audio or DTLN fell back.

| Run | Pair | Mic frames | Through AEC | Reference covered | Mean wait | Max wait | Worker failures | Raw notices |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 131 | 129 | 99.44% | 998 ms | 1026 ms | 0 | 0 |
| 1 | IS1009a.D+TS3003a.A | 131 | 128 | 99.95% | 1007 ms | 1025 ms | 0 | 0 |
| 1 | TS3003a.D+EN2002a.C | 131 | 129 | 99.43% | 998 ms | 1024 ms | 0 | 0 |
| 1 | EN2002a.B+ES2004b.D | 131 | 129 | 99.44% | 999 ms | 1027 ms | 0 | 0 |
| 1 | ES2004b.A+IS1009b.C | 131 | 129 | 99.44% | 999 ms | 1024 ms | 0 | 0 |
| 2 | ES2004a.B+IS1009a.A | 131 | 129 | 99.44% | 999 ms | 1029 ms | 0 | 0 |
| 2 | IS1009a.D+TS3003a.A | 131 | 129 | 99.45% | 999 ms | 1024 ms | 0 | 0 |
| 2 | TS3003a.D+EN2002a.C | 131 | 129 | 99.44% | 998 ms | 1022 ms | 0 | 0 |
| 2 | EN2002a.B+ES2004b.D | 131 | 128 | 99.94% | 1005 ms | 1025 ms | 0 | 0 |
| 2 | ES2004b.A+IS1009b.C | 131 | 129 | 99.44% | 999 ms | 1028 ms | 0 | 0 |
| 3 | ES2004a.B+IS1009a.A | 131 | 129 | 99.39% | 996 ms | 1024 ms | 0 | 0 |
| 3 | IS1009a.D+TS3003a.A | 131 | 128 | 99.95% | 1006 ms | 1027 ms | 0 | 0 |
| 3 | TS3003a.D+EN2002a.C | 131 | 129 | 99.43% | 998 ms | 1023 ms | 0 | 0 |
| 3 | EN2002a.B+ES2004b.D | 131 | 129 | 99.40% | 996 ms | 1021 ms | 0 | 0 |
| 3 | ES2004b.A+IS1009b.C | 131 | 129 | 99.46% | 1000 ms | 1029 ms | 0 | 0 |

#### Per pair

| Run | Pair | Echo | Me near-only WER | Me double-talk WER | Far words in Me, echo only | Them WER, far alone | Genuine Me words hidden | Me final p50 | Them final p50 | Error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | none | 6.82% | 14.15% | 0 of 83 (0.00%) | 9.64% | 0 of 175 (0.00%) | 18.14 s | 13.74 s |  |
| 1 | IS1009a.D+TS3003a.A | none | 11.39% | 15.07% | 0 of 59 (0.00%) | 6.78% | 0 of 136 (0.00%) | 16.06 s | 12.47 s |  |
| 1 | TS3003a.D+EN2002a.C | none | 15.05% | 4.88% | 0 of 100 (0.00%) | 5.00% | 0 of 162 (0.00%) | 16.61 s | 12.78 s |  |
| 1 | EN2002a.B+ES2004b.D | none | 10.29% | 5.10% | 0 of 83 (0.00%) | 9.64% | 0 of 155 (0.00%) | 13.70 s | 12.22 s |  |
| 1 | ES2004b.A+IS1009b.C | none | 13.40% | 8.60% | 0 of 87 (0.00%) | 33.33% | 0 of 176 (0.00%) | 14.85 s | 13.34 s |  |
| 2 | ES2004a.B+IS1009a.A | none | 6.82% | 10.38% | 0 of 83 (0.00%) | 9.64% | 0 of 178 (0.00%) | 19.43 s | 13.59 s |  |
| 2 | IS1009a.D+TS3003a.A | none | 11.39% | 13.70% | 0 of 59 (0.00%) | 6.78% | 0 of 137 (0.00%) | 16.07 s | 12.47 s |  |
| 2 | TS3003a.D+EN2002a.C | none | 15.05% | 4.88% | 0 of 100 (0.00%) | 7.00% | 0 of 162 (0.00%) | 16.61 s | 13.11 s |  |
| 2 | EN2002a.B+ES2004b.D | none | 10.29% | 6.12% | 0 of 83 (0.00%) | 10.84% | 0 of 154 (0.00%) | 13.71 s | 12.29 s |  |
| 2 | ES2004b.A+IS1009b.C | none | 12.37% | 8.60% | 0 of 87 (0.00%) | 26.44% | 0 of 178 (0.00%) | 14.87 s | 13.35 s |  |
| 3 | ES2004a.B+IS1009a.A | none | 6.82% | 13.21% | 0 of 83 (0.00%) | 7.23% | 0 of 177 (0.00%) | 19.57 s | 13.47 s |  |
| 3 | IS1009a.D+TS3003a.A | none | 12.66% | 13.70% | 0 of 59 (0.00%) | 6.78% | 0 of 136 (0.00%) | 16.14 s | 12.47 s |  |
| 3 | TS3003a.D+EN2002a.C | none | 15.05% | 4.88% | 0 of 100 (0.00%) | 4.00% | 0 of 162 (0.00%) | 16.55 s | 13.07 s |  |
| 3 | EN2002a.B+ES2004b.D | none | 7.35% | 2.04% | 0 of 83 (0.00%) | 10.84% | 0 of 159 (0.00%) | 14.08 s | 12.30 s |  |
| 3 | ES2004b.A+IS1009b.C | none | 13.40% | 8.60% | 0 of 87 (0.00%) | 36.78% | 0 of 177 (0.00%) | 14.84 s | 13.93 s |  |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

##### Diagnostic: reached server to available on server

LagMeter on the segments snapshot, from each source's PCM upload HTTP 201, pooled across finished pairs. A final counts when the line reaches the snapshot, which can be before the page shows it.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 2.32 s | 2.44 s | 6.51 s | 613 | 14.79 s | 23.09 s | 27.08 s | 120 |
| 1 | Them | 1.32 s | 1.55 s | 6.53 s | 616 | 12.09 s | 20.93 s | 22.89 s | 119 |
| 2 | Me | 2.33 s | 2.44 s | 6.57 s | 609 | 14.79 s | 23.07 s | 27.11 s | 121 |
| 2 | Them | 1.31 s | 1.51 s | 6.56 s | 616 | 12.10 s | 20.99 s | 22.77 s | 120 |
| 3 | Me | 2.32 s | 2.45 s | 5.63 s | 611 | 14.80 s | 24.11 s | 27.20 s | 120 |
| 3 | Them | 1.30 s | 1.58 s | 6.54 s | 619 | 12.41 s | 20.91 s | 22.79 s | 116 |

### Call cohort 7 — raw, with echo, AEC off

3 runs; 3 finished.

Normalizer: hearalong-2. Scoring commit: d63570d70f475b7ad3644d1d885b543c0a97810e; scoring dirty: false.

Condition: 6 blocks of 20 s per pair; room lp3k-direct-3refl-diffuse20to80ms-tau20-seed7; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | call | 2026-11-28T07:23:45.980Z | call run 3 (3 conditions) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | d63570d70f475b7ad3644d1d885b543c0a97810e | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | call | 2026-11-28T06:49:33.956Z | call run 2 (3 conditions) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | d63570d70f475b7ad3644d1d885b543c0a97810e | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | call | 2026-11-28T06:15:51.816Z | call run 1 (3 conditions) | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | d63570d70f475b7ad3644d1d885b543c0a97810e | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Me (microphone)

Finished pairs only, counts summed. The shown view is what the transcript displays after the read-time echo rule.

| Run | Pairs | Near-only WER | Double-talk WER | Me words in echo-only blocks | Far words in Me, echo only | Far words in Me, double talk | Genuine Me words hidden |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 5 | 9.41% | 36.50% | 45 | 33 of 412 (8.01%) | 33 of 483 (6.83%) | 1 of 696 (0.14%) |
| 2 | 5 | 9.18% | 36.73% | 34 | 31 of 412 (7.52%) | 30 of 483 (6.21%) | 1 of 694 (0.14%) |
| 3 | 5 | 8.94% | 35.84% | 61 | 45 of 412 (10.92%) | 35 of 483 (7.25%) | 1 of 698 (0.14%) |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

Median Me near-only WER across 3 eligible runs: 9.18% (min 8.94%, max 9.41%).
Median Me double-talk WER across 3 eligible runs: 36.50% (min 35.84%, max 36.73%).
Median far-word rate in Me, echo only across 3 eligible runs: 8.01% (min 7.52%, max 10.92%).

#### Read-time echo rule

Raw is every saved Me line; shown is after the rule. Hidden genuine words are near-speaker reference words recognized correctly in a hidden Me line.

| Run | Talk state | Me lines hidden | Me words hidden | Far words in Me, raw | Far words in Me, shown | Genuine Me words hidden | Me WER raw | Me WER shown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Echo only | 51 | 314 | 336 of 412 (81.55%) | 33 of 412 (8.01%) | 0 | n/a | n/a |
| 1 | Near only | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 9.41% | 9.41% |
| 1 | Double talk | 11 | 64 | 85 of 483 (17.60%) | 33 of 483 (6.83%) | 1 of 297 (0.34%) | 38.94% | 36.50% |
| 2 | Echo only | 53 | 322 | 338 of 412 (82.04%) | 31 of 412 (7.52%) | 0 | n/a | n/a |
| 2 | Near only | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 9.18% | 9.18% |
| 2 | Double talk | 10 | 47 | 73 of 483 (15.11%) | 30 of 483 (6.21%) | 1 of 295 (0.34%) | 38.05% | 36.73% |
| 3 | Echo only | 49 | 317 | 350 of 412 (84.95%) | 45 of 412 (10.92%) | 0 | n/a | n/a |
| 3 | Near only | 0 | 0 | n/a | n/a | 0 of 400 (0.00%) | 8.94% | 8.94% |
| 3 | Double talk | 9 | 41 | 73 of 483 (15.11%) | 35 of 483 (7.25%) | 1 of 298 (0.34%) | 36.95% | 35.84% |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Them (call source)

| Run | Far alone WER (echo-only blocks) | Double-talk WER |
| --- | --- | --- |
| 1 | 13.11% | 9.11% |
| 2 | 11.65% | 9.32% |
| 3 | 12.38% | 8.90% |

Median Them WER, far alone across 3 eligible runs: 12.38% (min 11.65%, max 13.11%).

#### Lag during a call

Spoken to visible, as in the live benchmark, per source, with preview growth counted per source. Samples pooled across finished pairs. The run waits after Stop until every chunk is final and the page shows every final line, so tail lines are included.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 2.31 s | 2.95 s | 3.55 s | 340 | 16.00 s | 26.17 s | 31.94 s | 125 |
| 1 | Them | 2.74 s | 3.48 s | 4.58 s | 279 | 13.07 s | 21.70 s | 23.83 s | 120 |
| 2 | Me | 2.35 s | 2.99 s | 11.05 s | 335 | 16.02 s | 26.36 s | 31.95 s | 124 |
| 2 | Them | 2.75 s | 3.45 s | 3.81 s | 270 | 13.03 s | 21.62 s | 23.83 s | 121 |
| 3 | Me | 2.33 s | 2.97 s | 14.19 s | 345 | 16.39 s | 27.41 s | 32.05 s | 131 |
| 3 | Them | 2.79 s | 3.47 s | 4.60 s | 290 | 12.98 s | 21.47 s | 23.82 s | 118 |

| Run | Me finals first shown after Stop | Them finals first shown after Stop |
| --- | --- | --- |
| 1 | 20 | 24 |
| 2 | 20 | 25 |
| 3 | 22 | 24 |

Median Me preview p50 across 3 eligible runs: 2.33 s (min 2.31 s, max 2.35 s).
Median Me final p50 across 3 eligible runs: 16.02 s (min 16.00 s, max 16.39 s).
Median Them preview p50 across 3 eligible runs: 2.75 s (min 2.74 s, max 2.79 s).
Median Them final p50 across 3 eligible runs: 13.03 s (min 12.98 s, max 13.07 s).

#### Echo cancellation

From the server: microphone frames processed by the AEC worker (`echoStats`), DTLN-aec frames/active share/compute/unavailable counts when enabled, the share of their samples that had call audio to cancel against, the wait for that audio, worker failures, and the once-per-recording notices that AEC passed raw audio or DTLN fell back.

| Run | Pair | Mic frames | Through AEC | Reference covered | Mean wait | Max wait | Worker failures | Raw notices |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 131 | off | off | off | off | off | off |
| 1 | IS1009a.D+TS3003a.A | 131 | off | off | off | off | off | off |
| 1 | TS3003a.D+EN2002a.C | 131 | off | off | off | off | off | off |
| 1 | EN2002a.B+ES2004b.D | 131 | off | off | off | off | off | off |
| 1 | ES2004b.A+IS1009b.C | 131 | off | off | off | off | off | off |
| 2 | ES2004a.B+IS1009a.A | 131 | off | off | off | off | off | off |
| 2 | IS1009a.D+TS3003a.A | 131 | off | off | off | off | off | off |
| 2 | TS3003a.D+EN2002a.C | 131 | off | off | off | off | off | off |
| 2 | EN2002a.B+ES2004b.D | 131 | off | off | off | off | off | off |
| 2 | ES2004b.A+IS1009b.C | 131 | off | off | off | off | off | off |
| 3 | ES2004a.B+IS1009a.A | 131 | off | off | off | off | off | off |
| 3 | IS1009a.D+TS3003a.A | 131 | off | off | off | off | off | off |
| 3 | TS3003a.D+EN2002a.C | 131 | off | off | off | off | off | off |
| 3 | EN2002a.B+ES2004b.D | 131 | off | off | off | off | off | off |
| 3 | ES2004b.A+IS1009b.C | 131 | off | off | off | off | off | off |

#### Per pair

| Run | Pair | Echo | Me near-only WER | Me double-talk WER | Far words in Me, echo only | Them WER, far alone | Genuine Me words hidden | Me final p50 | Them final p50 | Error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 3.41% | 67.92% | 0 of 83 (0.00%) | 9.64% | 1 of 124 (0.81%) | 17.31 s | 13.58 s |  |
| 1 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 24.66% | 8 of 59 (13.56%) | 8.47% | 0 of 127 (0.00%) | 15.79 s | 12.01 s |  |
| 1 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 6.45% | 28.05% | 0 of 100 (0.00%) | 5.00% | 0 of 151 (0.00%) | 13.74 s | 13.05 s |  |
| 1 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 11.76% | 19.39% | 5 of 83 (6.02%) | 9.64% | 0 of 142 (0.00%) | 16.86 s | 12.23 s |  |
| 1 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 35.48% | 20 of 87 (22.99%) | 32.18% | 0 of 152 (0.00%) | 15.83 s | 13.15 s |  |
| 2 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 4.55% | 67.92% | 0 of 83 (0.00%) | 9.64% | 1 of 123 (0.81%) | 16.66 s | 13.56 s |  |
| 2 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 10.13% | 23.29% | 8 of 59 (13.56%) | 5.08% | 0 of 130 (0.00%) | 16.07 s | 12.55 s |  |
| 2 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 6.45% | 28.05% | 0 of 100 (0.00%) | 5.00% | 0 of 150 (0.00%) | 13.75 s | 12.22 s |  |
| 2 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 11.76% | 22.45% | 5 of 83 (6.02%) | 10.84% | 0 of 138 (0.00%) | 17.17 s | 12.22 s |  |
| 2 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 34.41% | 18 of 87 (20.69%) | 26.44% | 0 of 153 (0.00%) | 15.79 s | 13.35 s |  |
| 3 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 2.27% | 65.09% | 3 of 83 (3.61%) | 9.64% | 1 of 129 (0.78%) | 17.18 s | 13.74 s |  |
| 3 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 23.29% | 8 of 59 (13.56%) | 5.08% | 0 of 128 (0.00%) | 16.06 s | 12.55 s |  |
| 3 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 7.53% | 26.83% | 6 of 100 (6.00%) | 5.00% | 0 of 151 (0.00%) | 15.31 s | 13.03 s |  |
| 3 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 10.29% | 23.47% | 3 of 83 (3.61%) | 9.64% | 0 of 136 (0.00%) | 17.43 s | 12.23 s |  |
| 3 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 12.37% | 33.33% | 25 of 87 (28.74%) | 31.03% | 0 of 154 (0.00%) | 16.11 s | 13.10 s |  |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

##### Diagnostic: reached server to available on server

LagMeter on the segments snapshot, from each source's PCM upload HTTP 201, pooled across finished pairs. A final counts when the line reaches the snapshot, which can be before the page shows it.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 1.31 s | 1.45 s | 6.46 s | 625 | 14.85 s | 23.13 s | 25.24 s | 125 |
| 1 | Them | 1.32 s | 1.56 s | 6.56 s | 617 | 11.90 s | 20.90 s | 22.86 s | 120 |
| 2 | Me | 1.31 s | 1.44 s | 5.65 s | 624 | 14.85 s | 23.18 s | 26.07 s | 124 |
| 2 | Them | 1.31 s | 1.54 s | 6.58 s | 617 | 11.93 s | 20.89 s | 22.88 s | 121 |
| 3 | Me | 1.30 s | 1.43 s | 6.67 s | 621 | 14.95 s | 23.69 s | 27.30 s | 131 |
| 3 | Them | 1.33 s | 1.54 s | 6.50 s | 617 | 11.91 s | 20.89 s | 22.87 s | 118 |

### Call cohort 8 — with echo

3 runs; 3 finished.

Normalizer: hearalong-2. Scoring commit: 635157607c97567d02e36de845d32d4819510b75; scoring dirty: false.

Condition: 6 blocks of 20 s per pair; room lp3k-direct-3refl-diffuse20to80ms-tau20-seed7; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | call | 2026-11-23T07:10:56.934Z | call run 3 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 635157607c97567d02e36de845d32d4819510b75 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | call | 2026-11-23T06:48:26.682Z | call run 2 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 635157607c97567d02e36de845d32d4819510b75 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | call | 2026-11-23T06:25:59.027Z | call run 1 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 635157607c97567d02e36de845d32d4819510b75 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Me (microphone)

Finished pairs only, counts summed. The shown view is what the transcript displays after the read-time echo rule.

| Run | Pairs | Near-only WER | Double-talk WER | Me words in echo-only blocks | Far words in Me, echo only | Far words in Me, double talk | Genuine Me words hidden |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 5 | 9.88% | 18.58% | 15 | 6 of 412 (1.46%) | 24 of 483 (4.97%) | 0 of 769 (0.00%) |
| 2 | 5 | 8.94% | 19.47% | 3 | 0 of 412 (0.00%) | 23 of 483 (4.76%) | 0 of 769 (0.00%) |
| 3 | 5 | 8.94% | 21.02% | 14 | 5 of 412 (1.21%) | 25 of 483 (5.18%) | 0 of 763 (0.00%) |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

Median Me near-only WER across 3 eligible runs: 8.94% (min 8.94%, max 9.88%).
Median Me double-talk WER across 3 eligible runs: 19.47% (min 18.58%, max 21.02%).
Median far-word rate in Me, echo only across 3 eligible runs: 1.21% (min 0.00%, max 1.46%).

#### Read-time echo rule

Raw is every saved Me line; shown is after the rule. Hidden genuine words are near-speaker reference words recognized correctly in a hidden Me line.

| Run | Talk state | Me lines hidden | Me words hidden | Far words in Me, raw | Far words in Me, shown | Genuine Me words hidden | Me WER raw | Me WER shown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Echo only | 1 | 3 | 9 of 412 (2.18%) | 6 of 412 (1.46%) | 0 | n/a | n/a |
| 1 | Near only | 0 | 0 | n/a | n/a | 0 of 396 (0.00%) | 9.88% | 9.88% |
| 1 | Double talk | 0 | 0 | 24 of 483 (4.97%) | 24 of 483 (4.97%) | 0 of 373 (0.00%) | 18.58% | 18.58% |
| 2 | Echo only | 2 | 6 | 6 of 412 (1.46%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 2 | Near only | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 8.94% | 8.94% |
| 2 | Double talk | 0 | 0 | 23 of 483 (4.76%) | 23 of 483 (4.76%) | 0 of 370 (0.00%) | 19.47% | 19.47% |
| 3 | Echo only | 2 | 13 | 17 of 412 (4.13%) | 5 of 412 (1.21%) | 0 | n/a | n/a |
| 3 | Near only | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 8.94% | 8.94% |
| 3 | Double talk | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 364 (0.00%) | 21.02% | 21.02% |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Them (call source)

| Run | Far alone WER (echo-only blocks) | Double-talk WER |
| --- | --- | --- |
| 1 | 13.59% | 9.94% |
| 2 | 12.62% | 8.90% |
| 3 | 13.11% | 9.94% |

Median Them WER, far alone across 3 eligible runs: 13.11% (min 12.62%, max 13.59%).

#### Lag during a call

Spoken to visible, as in the live benchmark, per source, with preview growth counted per source. Samples pooled across finished pairs. The run waits after Stop until every chunk is final and the page shows every final line, so tail lines are included.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 3.37 s | 3.97 s | 4.38 s | 289 | 15.42 s | 27.74 s | 31.92 s | 133 |
| 1 | Them | 2.62 s | 3.36 s | 3.56 s | 271 | 13.15 s | 21.43 s | 23.82 s | 121 |
| 2 | Me | 3.38 s | 3.99 s | 4.35 s | 294 | 15.50 s | 27.71 s | 31.93 s | 132 |
| 2 | Them | 2.24 s | 3.15 s | 3.59 s | 267 | 13.18 s | 21.48 s | 23.83 s | 120 |
| 3 | Me | 3.38 s | 4.01 s | 4.42 s | 302 | 15.62 s | 27.75 s | 31.94 s | 132 |
| 3 | Them | 2.70 s | 3.39 s | 4.58 s | 275 | 13.18 s | 21.44 s | 23.82 s | 120 |

| Run | Me finals first shown after Stop | Them finals first shown after Stop |
| --- | --- | --- |
| 1 | 29 | 24 |
| 2 | 29 | 24 |
| 3 | 29 | 24 |

Median Me preview p50 across 3 eligible runs: 3.38 s (min 3.37 s, max 3.38 s).
Median Me final p50 across 3 eligible runs: 15.50 s (min 15.42 s, max 15.62 s).
Median Them preview p50 across 3 eligible runs: 2.62 s (min 2.24 s, max 2.70 s).
Median Them final p50 across 3 eligible runs: 13.18 s (min 13.15 s, max 13.18 s).

#### Echo cancellation

From the server: microphone frames processed by the AEC worker (`echoStats`), DTLN-aec frames/active share/compute/unavailable counts when enabled, the share of their samples that had call audio to cancel against, the wait for that audio, worker failures, and the once-per-recording notices that AEC passed raw audio or DTLN fell back.

| Run | Pair | Mic frames | Through AEC | Reference covered | Mean wait | Max wait | Worker failures | Raw notices |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 131 | 128 | 99.94% | 1005 ms | 1038 ms | 0 | 0 |
| 1 | IS1009a.D+TS3003a.A | 131 | 129 | 99.43% | 998 ms | 1028 ms | 0 | 0 |
| 1 | TS3003a.D+EN2002a.C | 131 | 129 | 99.94% | 998 ms | 1026 ms | 0 | 0 |
| 1 | EN2002a.B+ES2004b.D | 131 | 129 | 99.43% | 998 ms | 1028 ms | 0 | 0 |
| 1 | ES2004b.A+IS1009b.C | 131 | 129 | 99.44% | 999 ms | 1028 ms | 0 | 0 |
| 2 | ES2004a.B+IS1009a.A | 131 | 128 | 99.95% | 1006 ms | 1028 ms | 0 | 0 |
| 2 | IS1009a.D+TS3003a.A | 131 | 129 | 99.32% | 992 ms | 1022 ms | 0 | 0 |
| 2 | TS3003a.D+EN2002a.C | 131 | 128 | 99.93% | 1004 ms | 1028 ms | 0 | 0 |
| 2 | EN2002a.B+ES2004b.D | 131 | 129 | 99.94% | 998 ms | 1029 ms | 0 | 0 |
| 2 | ES2004b.A+IS1009b.C | 131 | 129 | 99.44% | 999 ms | 1029 ms | 0 | 0 |
| 3 | ES2004a.B+IS1009a.A | 131 | 129 | 99.42% | 998 ms | 1027 ms | 0 | 0 |
| 3 | IS1009a.D+TS3003a.A | 131 | 129 | 99.44% | 999 ms | 1026 ms | 0 | 0 |
| 3 | TS3003a.D+EN2002a.C | 131 | 128 | 99.95% | 1006 ms | 1028 ms | 0 | 0 |
| 3 | EN2002a.B+ES2004b.D | 131 | 129 | 99.94% | 998 ms | 1025 ms | 0 | 0 |
| 3 | ES2004b.A+IS1009b.C | 131 | 129 | 99.43% | 999 ms | 1028 ms | 0 | 0 |

#### Per pair

| Run | Pair | Echo | Me near-only WER | Me double-talk WER | Far words in Me, echo only | Them WER, far alone | Genuine Me words hidden | Me final p50 | Them final p50 | Error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 5.68% | 22.64% | 0 of 83 (0.00%) | 9.64% | 0 of 169 (0.00%) | 15.01 s | 13.88 s |  |
| 1 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 19.18% | 0 of 59 (0.00%) | 8.47% | 0 of 131 (0.00%) | 15.69 s | 12.46 s |  |
| 1 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 6.45% | 12.20% | 1 of 100 (1.00%) | 5.00% | 0 of 163 (0.00%) | 15.31 s | 13.07 s |  |
| 1 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 11.76% | 14.29% | 5 of 83 (6.02%) | 10.84% | 0 of 145 (0.00%) | 16.88 s | 12.25 s |  |
| 1 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 23.66% | 0 of 87 (0.00%) | 33.33% | 0 of 161 (0.00%) | 15.42 s | 13.34 s |  |
| 2 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 3.41% | 27.36% | 0 of 83 (0.00%) | 8.43% | 0 of 166 (0.00%) | 15.00 s | 14.39 s |  |
| 2 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 11.39% | 24.66% | 0 of 59 (0.00%) | 5.08% | 0 of 128 (0.00%) | 15.72 s | 12.56 s |  |
| 2 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 5.38% | 7.32% | 0 of 100 (0.00%) | 4.00% | 0 of 168 (0.00%) | 13.74 s | 13.08 s |  |
| 2 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 11.76% | 12.24% | 0 of 83 (0.00%) | 10.84% | 0 of 147 (0.00%) | 16.76 s | 12.27 s |  |
| 2 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 24.73% | 0 of 87 (0.00%) | 33.33% | 0 of 160 (0.00%) | 15.42 s | 13.25 s |  |
| 3 | ES2004a.B+IS1009a.A | 30 ms, -6 dB | 3.41% | 26.42% | 0 of 83 (0.00%) | 9.64% | 0 of 168 (0.00%) | 15.03 s | 14.40 s |  |
| 3 | IS1009a.D+TS3003a.A | 50 ms, -8 dB | 12.66% | 24.66% | 0 of 59 (0.00%) | 5.08% | 0 of 127 (0.00%) | 16.06 s | 12.47 s |  |
| 3 | TS3003a.D+EN2002a.C | 70 ms, -9 dB | 6.45% | 14.63% | 0 of 100 (0.00%) | 6.00% | 0 of 162 (0.00%) | 14.54 s | 13.07 s |  |
| 3 | EN2002a.B+ES2004b.D | 100 ms, -10 dB | 8.82% | 12.24% | 5 of 83 (6.02%) | 9.64% | 0 of 148 (0.00%) | 16.92 s | 12.22 s |  |
| 3 | ES2004b.A+IS1009b.C | 120 ms, -12 dB | 13.40% | 26.88% | 0 of 87 (0.00%) | 33.33% | 0 of 158 (0.00%) | 15.42 s | 13.34 s |  |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

##### Diagnostic: reached server to available on server

LagMeter on the segments snapshot, from each source's PCM upload HTTP 201, pooled across finished pairs. A final counts when the line reaches the snapshot, which can be before the page shows it.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 2.31 s | 2.43 s | 6.41 s | 598 | 14.15 s | 24.10 s | 26.31 s | 133 |
| 1 | Them | 1.31 s | 1.52 s | 6.55 s | 616 | 12.07 s | 20.81 s | 22.91 s | 121 |
| 2 | Me | 2.32 s | 2.43 s | 6.64 s | 597 | 14.41 s | 24.12 s | 26.09 s | 132 |
| 2 | Them | 1.30 s | 1.53 s | 5.63 s | 617 | 12.46 s | 20.91 s | 22.89 s | 120 |
| 3 | Me | 2.31 s | 2.43 s | 6.64 s | 598 | 14.74 s | 23.67 s | 26.34 s | 132 |
| 3 | Them | 1.31 s | 1.54 s | 5.59 s | 619 | 12.38 s | 20.89 s | 22.78 s | 120 |

### Call cohort 9 — control, no echo

3 runs; 3 finished.

Normalizer: hearalong-2. Scoring commit: 635157607c97567d02e36de845d32d4819510b75; scoring dirty: false.

Condition: 6 blocks of 20 s per pair; room lp3k-direct-3refl-diffuse20to80ms-tau20-seed7; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C.

| Run | Kind | Date | Label | Model basename | Model SHA-256 | Model bytes | Commit | Dirty | Node | macOS | Chip | RAM | Logical cores | Failed chunks | Unfinished chunks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | call | 2026-11-23T07:10:56.934Z | call run 3 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 635157607c97567d02e36de845d32d4819510b75 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 2 | call | 2026-11-23T06:48:26.682Z | call run 2 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 635157607c97567d02e36de845d32d4819510b75 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |
| 3 | call | 2026-11-23T06:25:59.027Z | call run 1 | parakeet-unified-en-0.6b-Q8_0.gguf | 4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795 | 731357568 | 635157607c97567d02e36de845d32d4819510b75 | false | v22.22.2 | 27.0.1 | Apple M2 | 16.0 GiB | 8 | 0 | 0 |

#### Me (microphone)

Finished pairs only, counts summed. The shown view is what the transcript displays after the read-time echo rule.

| Run | Pairs | Near-only WER | Double-talk WER | Me words in echo-only blocks | Far words in Me, echo only | Far words in Me, double talk | Genuine Me words hidden |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 5 | 9.88% | 9.96% | 0 | 0 of 412 (0.00%) | 25 of 483 (5.18%) | 0 of 810 (0.00%) |
| 2 | 5 | 11.53% | 8.63% | 0 | 0 of 412 (0.00%) | 25 of 483 (5.18%) | 0 of 809 (0.00%) |
| 3 | 5 | 9.65% | 8.63% | 5 | 1 of 412 (0.24%) | 25 of 483 (5.18%) | 0 of 817 (0.00%) |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

Median Me near-only WER across 3 eligible runs: 9.88% (min 9.65%, max 11.53%).
Median Me double-talk WER across 3 eligible runs: 8.63% (min 8.63%, max 9.96%).
Median far-word rate in Me, echo only across 3 eligible runs: 0.00% (min 0.00%, max 0.24%).

#### Read-time echo rule

Raw is every saved Me line; shown is after the rule. Hidden genuine words are near-speaker reference words recognized correctly in a hidden Me line.

| Run | Talk state | Me lines hidden | Me words hidden | Far words in Me, raw | Far words in Me, shown | Genuine Me words hidden | Me WER raw | Me WER shown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Echo only | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 1 | Near only | 0 | 0 | n/a | n/a | 0 of 395 (0.00%) | 9.88% | 9.88% |
| 1 | Double talk | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 415 (0.00%) | 9.96% | 9.96% |
| 2 | Echo only | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 2 | Near only | 0 | 0 | n/a | n/a | 0 of 388 (0.00%) | 11.53% | 11.53% |
| 2 | Double talk | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 421 (0.00%) | 8.63% | 8.63% |
| 3 | Echo only | 0 | 0 | 1 of 412 (0.24%) | 1 of 412 (0.24%) | 0 | n/a | n/a |
| 3 | Near only | 0 | 0 | n/a | n/a | 0 of 396 (0.00%) | 9.65% | 9.65% |
| 3 | Double talk | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 421 (0.00%) | 8.63% | 8.63% |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Them (call source)

| Run | Far alone WER (echo-only blocks) | Double-talk WER |
| --- | --- | --- |
| 1 | 12.14% | 9.94% |
| 2 | 11.89% | 9.11% |
| 3 | 12.14% | 9.52% |

Median Them WER, far alone across 3 eligible runs: 12.14% (min 11.89%, max 12.14%).

#### Lag during a call

Spoken to visible, as in the live benchmark, per source, with preview growth counted per source. Samples pooled across finished pairs. The run waits after Stop until every chunk is final and the page shows every final line, so tail lines are included.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 3.34 s | 3.94 s | 4.30 s | 299 | 15.30 s | 28.31 s | 30.79 s | 127 |
| 1 | Them | 2.67 s | 3.39 s | 4.59 s | 271 | 12.99 s | 21.47 s | 23.76 s | 118 |
| 2 | Me | 3.33 s | 3.97 s | 5.04 s | 301 | 16.39 s | 27.29 s | 30.78 s | 123 |
| 2 | Them | 2.70 s | 3.42 s | 4.58 s | 279 | 13.17 s | 21.66 s | 23.76 s | 117 |
| 3 | Me | 3.34 s | 3.98 s | 6.74 s | 305 | 15.71 s | 28.13 s | 30.76 s | 126 |
| 3 | Them | 2.67 s | 3.35 s | 3.83 s | 273 | 13.03 s | 21.62 s | 23.82 s | 121 |

| Run | Me finals first shown after Stop | Them finals first shown after Stop |
| --- | --- | --- |
| 1 | 29 | 24 |
| 2 | 28 | 24 |
| 3 | 28 | 24 |

Median Me preview p50 across 3 eligible runs: 3.34 s (min 3.33 s, max 3.34 s).
Median Me final p50 across 3 eligible runs: 15.71 s (min 15.30 s, max 16.39 s).
Median Them preview p50 across 3 eligible runs: 2.67 s (min 2.67 s, max 2.70 s).
Median Them final p50 across 3 eligible runs: 13.03 s (min 12.99 s, max 13.17 s).

#### Echo cancellation

From the server: microphone frames processed by the AEC worker (`echoStats`), DTLN-aec frames/active share/compute/unavailable counts when enabled, the share of their samples that had call audio to cancel against, the wait for that audio, worker failures, and the once-per-recording notices that AEC passed raw audio or DTLN fell back.

| Run | Pair | Mic frames | Through AEC | Reference covered | Mean wait | Max wait | Worker failures | Raw notices |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | 131 | 129 | 99.44% | 998 ms | 1030 ms | 0 | 0 |
| 1 | IS1009a.D+TS3003a.A | 131 | 129 | 99.43% | 998 ms | 1027 ms | 0 | 0 |
| 1 | TS3003a.D+EN2002a.C | 131 | 129 | 99.44% | 998 ms | 1028 ms | 0 | 0 |
| 1 | EN2002a.B+ES2004b.D | 131 | 129 | 99.44% | 998 ms | 1031 ms | 0 | 0 |
| 1 | ES2004b.A+IS1009b.C | 131 | 129 | 99.43% | 998 ms | 1028 ms | 0 | 0 |
| 2 | ES2004a.B+IS1009a.A | 131 | 129 | 99.43% | 998 ms | 1031 ms | 0 | 0 |
| 2 | IS1009a.D+TS3003a.A | 131 | 129 | 99.94% | 999 ms | 1028 ms | 0 | 0 |
| 2 | TS3003a.D+EN2002a.C | 131 | 129 | 99.43% | 997 ms | 1028 ms | 0 | 0 |
| 2 | EN2002a.B+ES2004b.D | 131 | 129 | 99.44% | 998 ms | 1031 ms | 0 | 0 |
| 2 | ES2004b.A+IS1009b.C | 131 | 128 | 99.94% | 1006 ms | 1030 ms | 0 | 0 |
| 3 | ES2004a.B+IS1009a.A | 131 | 129 | 99.43% | 998 ms | 1032 ms | 0 | 0 |
| 3 | IS1009a.D+TS3003a.A | 131 | 129 | 99.40% | 997 ms | 1029 ms | 0 | 0 |
| 3 | TS3003a.D+EN2002a.C | 131 | 129 | 99.45% | 998 ms | 1028 ms | 0 | 0 |
| 3 | EN2002a.B+ES2004b.D | 131 | 128 | 99.94% | 1005 ms | 1026 ms | 0 | 0 |
| 3 | ES2004b.A+IS1009b.C | 131 | 129 | 99.44% | 999 ms | 1041 ms | 0 | 0 |

#### Per pair

| Run | Pair | Echo | Me near-only WER | Me double-talk WER | Far words in Me, echo only | Them WER, far alone | Genuine Me words hidden | Me final p50 | Them final p50 | Error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ES2004a.B+IS1009a.A | none | 6.82% | 12.26% | 0 of 83 (0.00%) | 9.64% | 0 of 177 (0.00%) | 18.14 s | 13.54 s |  |
| 1 | IS1009a.D+TS3003a.A | none | 12.66% | 17.81% | 0 of 59 (0.00%) | 8.47% | 0 of 133 (0.00%) | 16.05 s | 12.47 s |  |
| 1 | TS3003a.D+EN2002a.C | none | 6.45% | 4.88% | 0 of 100 (0.00%) | 5.00% | 0 of 170 (0.00%) | 14.54 s | 13.08 s |  |
| 1 | EN2002a.B+ES2004b.D | none | 10.29% | 7.14% | 0 of 83 (0.00%) | 9.64% | 0 of 153 (0.00%) | 14.30 s | 12.23 s |  |
| 1 | ES2004b.A+IS1009b.C | none | 13.40% | 8.60% | 0 of 87 (0.00%) | 27.59% | 0 of 177 (0.00%) | 14.82 s | 13.14 s |  |
| 2 | ES2004a.B+IS1009a.A | none | 6.82% | 10.38% | 0 of 83 (0.00%) | 10.84% | 0 of 179 (0.00%) | 19.50 s | 14.46 s |  |
| 2 | IS1009a.D+TS3003a.A | none | 11.39% | 13.70% | 0 of 59 (0.00%) | 5.08% | 0 of 137 (0.00%) | 16.07 s | 12.66 s |  |
| 2 | TS3003a.D+EN2002a.C | none | 15.05% | 4.88% | 0 of 100 (0.00%) | 5.00% | 0 of 162 (0.00%) | 16.59 s | 13.03 s |  |
| 2 | EN2002a.B+ES2004b.D | none | 10.29% | 5.10% | 0 of 83 (0.00%) | 10.84% | 0 of 155 (0.00%) | 14.00 s | 12.22 s |  |
| 2 | ES2004b.A+IS1009b.C | none | 13.40% | 9.68% | 0 of 87 (0.00%) | 26.44% | 0 of 176 (0.00%) | 17.42 s | 13.17 s |  |
| 3 | ES2004a.B+IS1009a.A | none | 6.82% | 8.49% | 0 of 83 (0.00%) | 9.64% | 0 of 181 (0.00%) | 18.18 s | 13.55 s |  |
| 3 | IS1009a.D+TS3003a.A | none | 12.66% | 16.44% | 0 of 59 (0.00%) | 8.47% | 0 of 134 (0.00%) | 16.04 s | 12.02 s |  |
| 3 | TS3003a.D+EN2002a.C | none | 6.45% | 6.10% | 1 of 100 (1.00%) | 5.00% | 0 of 169 (0.00%) | 14.71 s | 13.08 s |  |
| 3 | EN2002a.B+ES2004b.D | none | 10.29% | 5.10% | 0 of 83 (0.00%) | 10.84% | 0 of 155 (0.00%) | 13.98 s | 12.26 s |  |
| 3 | ES2004b.A+IS1009b.C | none | 12.37% | 8.60% | 0 of 87 (0.00%) | 26.44% | 0 of 178 (0.00%) | 14.82 s | 13.34 s |  |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

##### Diagnostic: reached server to available on server

LagMeter on the segments snapshot, from each source's PCM upload HTTP 201, pooled across finished pairs. A final counts when the line reaches the snapshot, which can be before the page shows it.

| Run | Source | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Me | 2.32 s | 2.45 s | 6.58 s | 604 | 14.07 s | 23.18 s | 27.10 s | 127 |
| 1 | Them | 1.31 s | 1.56 s | 6.57 s | 618 | 11.99 s | 20.99 s | 22.79 s | 118 |
| 2 | Me | 2.32 s | 2.78 s | 6.53 s | 624 | 15.23 s | 24.17 s | 27.09 s | 123 |
| 2 | Them | 1.31 s | 1.55 s | 6.53 s | 617 | 12.10 s | 20.82 s | 22.79 s | 117 |
| 3 | Me | 2.32 s | 2.44 s | 6.46 s | 604 | 14.79 s | 23.90 s | 27.31 s | 126 |
| 3 | Them | 1.31 s | 1.56 s | 6.56 s | 617 | 12.05 s | 20.89 s | 22.79 s | 121 |

### Echo against aec3, control and raw 1 (call cohorts 1, 2, 3 and 4)

Me WER with the simulated echo (echo, AEC3 + gated DTLN), with the simulated echo and AEC3 only (aec3, DTLN off), without echo (control, AEC on) and raw (with echo, AEC off), from the same runs. 6 blocks per pair; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C. The difference column is echo minus control, in percentage points.

| Batch | Near only, echo | Near only, aec3 | Near only, control | Near only, raw | Near only, difference | Double talk, echo | Double talk, aec3 | Double talk, control | Double talk, raw | Double talk, difference |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-29T08-12-07-846Z | 10.35% | 8.71% | 9.41% | 8.94% | +0.94 pts | 18.14% | 18.36% | 7.52% | 35.40% | +10.62 pts |
| 2026-11-29T07-27-12-838Z | 9.18% | 8.71% | 9.65% | 9.65% | -0.47 pts | 14.82% | 17.92% | 6.64% | 38.94% | +8.19 pts |
| 2026-11-29T06-42-19-368Z | 10.35% | 9.18% | 11.06% | 8.47% | -0.71 pts | 24.56% | 19.03% | 7.74% | 35.40% | +16.81 pts |

Median near-only difference across 3 eligible runs: -0.47 pts (min -0.71 pts, max +0.94 pts).
Median double-talk difference across 3 eligible runs: +10.62 pts (min +8.19 pts, max +16.81 pts).
Median double-talk echo-minus-aec3 difference across 3 eligible runs: -0.22 pts (min -3.10 pts, max +5.53 pts).
Median double-talk raw-minus-control difference across 3 eligible runs: +27.88 pts (min +27.65 pts, max +32.30 pts).
Median double-talk echo-minus-raw difference across 3 eligible runs: -17.26 pts (min -24.12 pts, max -10.84 pts).

#### Per pair

| Batch | Pair | Near only, echo | Near only, aec3 | Near only, control | Near only, raw | Near only, difference | Double talk, echo | Double talk, aec3 | Double talk, control | Double talk, raw | Double talk, difference |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-29T08-12-07-846Z | ES2004a.B+IS1009a.A | 5.68% | 3.41% | 6.82% | 3.41% | -1.14 pts | 29.25% | 21.70% | 7.55% | 67.92% | +21.70 pts |
| 2026-11-29T08-12-07-846Z | IS1009a.D+TS3003a.A | 12.66% | 12.66% | 11.39% | 10.13% | +1.27 pts | 20.55% | 16.44% | 12.33% | 23.29% | +8.22 pts |
| 2026-11-29T08-12-07-846Z | TS3003a.D+EN2002a.C | 9.68% | 5.38% | 6.45% | 6.45% | +3.23 pts | 10.98% | 13.41% | 6.10% | 21.95% | +4.88 pts |
| 2026-11-29T08-12-07-846Z | EN2002a.B+ES2004b.D | 10.29% | 8.82% | 10.29% | 11.76% | +0.00 pts | 18.37% | 14.29% | 6.12% | 21.43% | +12.24 pts |
| 2026-11-29T08-12-07-846Z | ES2004b.A+IS1009b.C | 13.40% | 13.40% | 12.37% | 13.40% | +1.03 pts | 9.68% | 24.73% | 6.45% | 34.41% | +3.23 pts |
| 2026-11-29T07-27-12-838Z | ES2004a.B+IS1009a.A | 3.41% | 3.41% | 6.82% | 4.55% | -3.41 pts | 19.81% | 23.58% | 6.60% | 67.92% | +13.21 pts |
| 2026-11-29T07-27-12-838Z | IS1009a.D+TS3003a.A | 11.39% | 12.66% | 12.66% | 12.66% | -1.27 pts | 13.70% | 27.40% | 12.33% | 38.36% | +1.37 pts |
| 2026-11-29T07-27-12-838Z | TS3003a.D+EN2002a.C | 9.68% | 4.30% | 6.45% | 6.45% | +3.23 pts | 12.20% | 9.76% | 4.88% | 28.05% | +7.32 pts |
| 2026-11-29T07-27-12-838Z | EN2002a.B+ES2004b.D | 8.82% | 10.29% | 10.29% | 11.76% | -1.47 pts | 15.31% | 12.24% | 5.10% | 21.43% | +10.20 pts |
| 2026-11-29T07-27-12-838Z | ES2004b.A+IS1009b.C | 12.37% | 13.40% | 12.37% | 13.40% | +0.00 pts | 11.83% | 17.20% | 5.38% | 34.41% | +6.45 pts |
| 2026-11-29T06-42-19-368Z | ES2004a.B+IS1009a.A | 5.68% | 3.41% | 5.68% | 2.27% | +0.00 pts | 52.83% | 24.53% | 6.60% | 65.09% | +46.23 pts |
| 2026-11-29T06-42-19-368Z | IS1009a.D+TS3003a.A | 12.66% | 12.66% | 12.66% | 10.13% | +0.00 pts | 20.55% | 23.29% | 12.33% | 23.29% | +8.22 pts |
| 2026-11-29T06-42-19-368Z | TS3003a.D+EN2002a.C | 9.68% | 5.38% | 13.98% | 5.38% | -4.30 pts | 10.98% | 12.20% | 8.54% | 28.05% | +2.44 pts |
| 2026-11-29T06-42-19-368Z | EN2002a.B+ES2004b.D | 10.29% | 11.76% | 10.29% | 11.76% | +0.00 pts | 19.39% | 10.20% | 6.12% | 19.39% | +13.27 pts |
| 2026-11-29T06-42-19-368Z | ES2004b.A+IS1009b.C | 13.40% | 13.40% | 12.37% | 13.40% | +1.03 pts | 12.90% | 24.73% | 6.45% | 34.41% | +6.45 pts |

#### Far words in Me

| Batch | Echo-only Me words, echo | Echo-only Me words, aec3 | Echo-only Me words, control | Echo-only Me words, raw | Echo-only far words, echo | Echo-only far words, aec3 | Echo-only far words, control | Echo-only far words, raw | Double-talk far words, echo | Double-talk far words, aec3 | Double-talk far words, control | Double-talk far words, raw |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-29T08-12-07-846Z | 24 | 6 | 5 | 38 | 8 of 412 (1.94%) | 0 of 412 (0.00%) | 1 of 412 (0.24%) | 32 of 412 (7.77%) | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 23 of 483 (4.76%) | 30 of 483 (6.21%) |
| 2026-11-29T07-27-12-838Z | 23 | 5 | 0 | 36 | 8 of 412 (1.94%) | 1 of 412 (0.24%) | 0 of 412 (0.00%) | 31 of 412 (7.52%) | 24 of 483 (4.97%) | 25 of 483 (5.18%) | 24 of 483 (4.97%) | 28 of 483 (5.80%) |
| 2026-11-29T06-42-19-368Z | 25 | 9 | 0 | 52 | 17 of 412 (4.13%) | 3 of 412 (0.73%) | 0 of 412 (0.00%) | 41 of 412 (9.95%) | 26 of 483 (5.38%) | 24 of 483 (4.97%) | 23 of 483 (4.76%) | 30 of 483 (6.21%) |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Read-time echo rule

| Batch | Talk state | Condition | Me lines hidden | Me words hidden | Far words in Me, raw | Far words in Me, shown | Genuine Me words hidden | Me WER raw | Me WER shown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-29T08-12-07-846Z | Echo only | echo | 1 | 6 | 14 of 412 (3.40%) | 8 of 412 (1.94%) | 0 | n/a | n/a |
| 2026-11-29T08-12-07-846Z | Echo only | aec3 | 2 | 7 | 6 of 412 (1.46%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 2026-11-29T08-12-07-846Z | Echo only | control | 0 | 0 | 1 of 412 (0.24%) | 1 of 412 (0.24%) | 0 | n/a | n/a |
| 2026-11-29T08-12-07-846Z | Echo only | raw | 51 | 318 | 335 of 412 (81.31%) | 32 of 412 (7.77%) | 0 | n/a | n/a |
| 2026-11-29T08-12-07-846Z | Near only | echo | 0 | 0 | n/a | n/a | 0 of 394 (0.00%) | 10.35% | 10.35% |
| 2026-11-29T08-12-07-846Z | Near only | aec3 | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 8.71% | 8.71% |
| 2026-11-29T08-12-07-846Z | Near only | control | 0 | 0 | n/a | n/a | 0 of 397 (0.00%) | 9.41% | 9.41% |
| 2026-11-29T08-12-07-846Z | Near only | raw | 0 | 0 | n/a | n/a | 0 of 400 (0.00%) | 8.94% | 8.94% |
| 2026-11-29T08-12-07-846Z | Double talk | echo | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 377 (0.00%) | 18.14% | 18.14% |
| 2026-11-29T08-12-07-846Z | Double talk | aec3 | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 376 (0.00%) | 18.36% | 18.36% |
| 2026-11-29T08-12-07-846Z | Double talk | control | 0 | 0 | 23 of 483 (4.76%) | 23 of 483 (4.76%) | 0 of 421 (0.00%) | 7.52% | 7.52% |
| 2026-11-29T08-12-07-846Z | Double talk | raw | 10 | 59 | 79 of 483 (16.36%) | 30 of 483 (6.21%) | 0 of 302 (0.00%) | 37.39% | 35.40% |
| 2026-11-29T07-27-12-838Z | Echo only | echo | 1 | 7 | 14 of 412 (3.40%) | 8 of 412 (1.94%) | 0 | n/a | n/a |
| 2026-11-29T07-27-12-838Z | Echo only | aec3 | 2 | 7 | 8 of 412 (1.94%) | 1 of 412 (0.24%) | 0 | n/a | n/a |
| 2026-11-29T07-27-12-838Z | Echo only | control | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 2026-11-29T07-27-12-838Z | Echo only | raw | 52 | 321 | 337 of 412 (81.80%) | 31 of 412 (7.52%) | 0 | n/a | n/a |
| 2026-11-29T07-27-12-838Z | Near only | echo | 0 | 0 | n/a | n/a | 0 of 398 (0.00%) | 9.18% | 9.18% |
| 2026-11-29T07-27-12-838Z | Near only | aec3 | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 8.71% | 8.71% |
| 2026-11-29T07-27-12-838Z | Near only | control | 0 | 0 | n/a | n/a | 0 of 396 (0.00%) | 9.65% | 9.65% |
| 2026-11-29T07-27-12-838Z | Near only | raw | 0 | 0 | n/a | n/a | 0 of 397 (0.00%) | 9.65% | 9.65% |
| 2026-11-29T07-27-12-838Z | Double talk | echo | 0 | 0 | 24 of 483 (4.97%) | 24 of 483 (4.97%) | 0 of 392 (0.00%) | 14.82% | 14.82% |
| 2026-11-29T07-27-12-838Z | Double talk | aec3 | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 377 (0.00%) | 17.92% | 17.92% |
| 2026-11-29T07-27-12-838Z | Double talk | control | 0 | 0 | 24 of 483 (4.97%) | 24 of 483 (4.97%) | 0 of 425 (0.00%) | 6.64% | 6.64% |
| 2026-11-29T07-27-12-838Z | Double talk | raw | 11 | 63 | 80 of 483 (16.56%) | 28 of 483 (5.80%) | 1 of 287 (0.35%) | 40.71% | 38.94% |
| 2026-11-29T06-42-19-368Z | Echo only | echo | 4 | 23 | 39 of 412 (9.47%) | 17 of 412 (4.13%) | 0 | n/a | n/a |
| 2026-11-29T06-42-19-368Z | Echo only | aec3 | 1 | 3 | 6 of 412 (1.46%) | 3 of 412 (0.73%) | 0 | n/a | n/a |
| 2026-11-29T06-42-19-368Z | Echo only | control | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 2026-11-29T06-42-19-368Z | Echo only | raw | 51 | 310 | 338 of 412 (82.04%) | 41 of 412 (9.95%) | 0 | n/a | n/a |
| 2026-11-29T06-42-19-368Z | Near only | echo | 0 | 0 | n/a | n/a | 0 of 394 (0.00%) | 10.35% | 10.35% |
| 2026-11-29T06-42-19-368Z | Near only | aec3 | 0 | 0 | n/a | n/a | 0 of 398 (0.00%) | 9.18% | 9.18% |
| 2026-11-29T06-42-19-368Z | Near only | control | 0 | 0 | n/a | n/a | 0 of 389 (0.00%) | 11.06% | 11.06% |
| 2026-11-29T06-42-19-368Z | Near only | raw | 0 | 0 | n/a | n/a | 0 of 401 (0.00%) | 8.47% | 8.47% |
| 2026-11-29T06-42-19-368Z | Double talk | echo | 3 | 13 | 38 of 483 (7.87%) | 26 of 483 (5.38%) | 0 of 347 (0.00%) | 25.22% | 24.56% |
| 2026-11-29T06-42-19-368Z | Double talk | aec3 | 0 | 0 | 24 of 483 (4.97%) | 24 of 483 (4.97%) | 0 of 373 (0.00%) | 19.03% | 19.03% |
| 2026-11-29T06-42-19-368Z | Double talk | control | 0 | 0 | 23 of 483 (4.76%) | 23 of 483 (4.76%) | 0 of 421 (0.00%) | 7.74% | 7.74% |
| 2026-11-29T06-42-19-368Z | Double talk | raw | 11 | 62 | 81 of 483 (16.77%) | 30 of 483 (6.21%) | 1 of 302 (0.33%) | 36.95% | 35.40% |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Them (call source)

| Batch | Far alone, echo | Far alone, aec3 | Far alone, control | Far alone, raw | Double talk, echo | Double talk, aec3 | Double talk, control | Double talk, raw |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-29T08-12-07-846Z | 11.65% | 11.89% | 12.86% | 12.14% | 9.11% | 8.07% | 9.11% | 10.35% |
| 2026-11-29T07-27-12-838Z | 12.14% | 11.65% | 11.89% | 11.89% | 10.14% | 10.14% | 8.70% | 8.90% |
| 2026-11-29T06-42-19-368Z | 11.65% | 11.17% | 11.89% | 13.35% | 9.32% | 8.70% | 9.94% | 9.32% |

#### Lag during a call

| Batch | Source | Condition | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n | After Stop |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-29T08-12-07-846Z | Me | echo | 3.35 s | 3.98 s | 4.27 s | 311 | 15.98 s | 28.35 s | 31.91 s | 131 | 28 |
| 2026-11-29T08-12-07-846Z | Me | aec3 | 3.38 s | 3.99 s | 4.35 s | 300 | 15.87 s | 28.04 s | 31.94 s | 128 | 28 |
| 2026-11-29T08-12-07-846Z | Me | control | 3.35 s | 3.93 s | 6.74 s | 295 | 15.42 s | 28.11 s | 30.79 s | 131 | 33 |
| 2026-11-29T08-12-07-846Z | Me | raw | 2.33 s | 2.97 s | 14.16 s | 341 | 15.90 s | 26.37 s | 31.92 s | 128 | 21 |
| 2026-11-29T08-12-07-846Z | Them | echo | 2.54 s | 3.33 s | 4.59 s | 269 | 13.16 s | 21.64 s | 23.83 s | 119 | 24 |
| 2026-11-29T08-12-07-846Z | Them | aec3 | 2.67 s | 3.43 s | 4.61 s | 277 | 12.99 s | 21.66 s | 23.75 s | 120 | 24 |
| 2026-11-29T08-12-07-846Z | Them | control | 2.67 s | 3.43 s | 3.83 s | 271 | 13.07 s | 21.46 s | 23.83 s | 120 | 24 |
| 2026-11-29T08-12-07-846Z | Them | raw | 2.79 s | 3.45 s | 4.59 s | 287 | 13.10 s | 21.47 s | 23.74 s | 117 | 24 |
| 2026-11-29T07-27-12-838Z | Me | echo | 3.37 s | 3.98 s | 4.30 s | 298 | 15.56 s | 28.02 s | 31.92 s | 137 | 28 |
| 2026-11-29T07-27-12-838Z | Me | aec3 | 3.37 s | 3.99 s | 4.35 s | 296 | 15.49 s | 27.74 s | 31.93 s | 134 | 31 |
| 2026-11-29T07-27-12-838Z | Me | control | 3.35 s | 3.94 s | 4.24 s | 295 | 15.38 s | 27.50 s | 30.81 s | 132 | 34 |
| 2026-11-29T07-27-12-838Z | Me | raw | 2.33 s | 3.01 s | 19.17 s | 331 | 16.00 s | 26.24 s | 31.94 s | 125 | 21 |
| 2026-11-29T07-27-12-838Z | Them | echo | 2.58 s | 3.30 s | 3.55 s | 281 | 13.07 s | 21.48 s | 23.74 s | 116 | 24 |
| 2026-11-29T07-27-12-838Z | Them | aec3 | 2.67 s | 3.37 s | 4.59 s | 291 | 13.13 s | 21.72 s | 23.82 s | 118 | 24 |
| 2026-11-29T07-27-12-838Z | Them | control | 2.74 s | 3.44 s | 3.86 s | 270 | 13.19 s | 21.69 s | 23.82 s | 121 | 24 |
| 2026-11-29T07-27-12-838Z | Them | raw | 2.79 s | 3.46 s | 4.59 s | 290 | 12.91 s | 21.46 s | 23.82 s | 118 | 24 |
| 2026-11-29T06-42-19-368Z | Me | echo | 3.40 s | 4.02 s | 5.34 s | 299 | 15.92 s | 27.75 s | 31.43 s | 133 | 29 |
| 2026-11-29T06-42-19-368Z | Me | aec3 | 3.37 s | 3.99 s | 4.26 s | 296 | 15.93 s | 27.77 s | 31.93 s | 128 | 29 |
| 2026-11-29T06-42-19-368Z | Me | control | 3.35 s | 3.98 s | 5.05 s | 298 | 16.07 s | 28.12 s | 30.78 s | 128 | 32 |
| 2026-11-29T06-42-19-368Z | Me | raw | 2.32 s | 2.94 s | 10.99 s | 333 | 16.09 s | 26.10 s | 32.06 s | 130 | 22 |
| 2026-11-29T06-42-19-368Z | Them | echo | 2.67 s | 3.42 s | 4.59 s | 283 | 13.18 s | 21.63 s | 23.82 s | 120 | 24 |
| 2026-11-29T06-42-19-368Z | Them | aec3 | 2.72 s | 3.41 s | 4.59 s | 269 | 13.03 s | 21.61 s | 23.75 s | 121 | 24 |
| 2026-11-29T06-42-19-368Z | Them | control | 2.69 s | 3.42 s | 4.59 s | 283 | 13.08 s | 21.68 s | 23.85 s | 116 | 24 |
| 2026-11-29T06-42-19-368Z | Them | raw | 2.74 s | 3.41 s | 3.81 s | 273 | 13.13 s | 21.42 s | 23.83 s | 122 | 24 |

##### Diagnostic: reached server to available on server

| Batch | Source | Condition | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-29T08-12-07-846Z | Me | echo | 2.30 s | 2.42 s | 5.65 s | 596 | 14.83 s | 23.69 s | 26.32 s | 131 |
| 2026-11-29T08-12-07-846Z | Me | aec3 | 2.30 s | 2.42 s | 6.41 s | 596 | 14.87 s | 23.79 s | 26.08 s | 128 |
| 2026-11-29T08-12-07-846Z | Me | control | 2.32 s | 2.44 s | 6.59 s | 603 | 14.10 s | 23.09 s | 27.10 s | 131 |
| 2026-11-29T08-12-07-846Z | Me | raw | 1.31 s | 1.44 s | 5.70 s | 623 | 14.81 s | 23.24 s | 25.26 s | 128 |
| 2026-11-29T08-12-07-846Z | Them | echo | 1.31 s | 1.50 s | 6.50 s | 618 | 12.09 s | 20.89 s | 22.86 s | 119 |
| 2026-11-29T08-12-07-846Z | Them | aec3 | 1.31 s | 1.56 s | 6.51 s | 618 | 11.90 s | 20.83 s | 22.87 s | 120 |
| 2026-11-29T08-12-07-846Z | Them | control | 1.30 s | 1.52 s | 5.79 s | 616 | 11.99 s | 20.90 s | 22.78 s | 120 |
| 2026-11-29T08-12-07-846Z | Them | raw | 1.32 s | 1.55 s | 6.51 s | 619 | 12.01 s | 20.81 s | 22.86 s | 117 |
| 2026-11-29T07-27-12-838Z | Me | echo | 2.30 s | 2.42 s | 6.64 s | 597 | 14.34 s | 23.36 s | 26.32 s | 137 |
| 2026-11-29T07-27-12-838Z | Me | aec3 | 2.30 s | 2.42 s | 5.65 s | 595 | 14.54 s | 24.20 s | 26.30 s | 134 |
| 2026-11-29T07-27-12-838Z | Me | control | 2.31 s | 2.43 s | 6.59 s | 603 | 14.12 s | 23.09 s | 27.23 s | 132 |
| 2026-11-29T07-27-12-838Z | Me | raw | 1.32 s | 1.43 s | 5.69 s | 624 | 14.87 s | 23.19 s | 25.27 s | 125 |
| 2026-11-29T07-27-12-838Z | Them | echo | 1.30 s | 1.52 s | 6.53 s | 617 | 11.98 s | 20.91 s | 22.89 s | 116 |
| 2026-11-29T07-27-12-838Z | Them | aec3 | 1.30 s | 1.54 s | 6.55 s | 618 | 12.04 s | 20.87 s | 22.78 s | 118 |
| 2026-11-29T07-27-12-838Z | Them | control | 1.30 s | 1.55 s | 6.55 s | 618 | 12.70 s | 21.02 s | 22.78 s | 121 |
| 2026-11-29T07-27-12-838Z | Them | raw | 1.32 s | 1.57 s | 6.52 s | 618 | 11.85 s | 20.74 s | 22.89 s | 118 |
| 2026-11-29T06-42-19-368Z | Me | echo | 2.31 s | 2.43 s | 5.68 s | 594 | 14.85 s | 24.13 s | 26.08 s | 133 |
| 2026-11-29T06-42-19-368Z | Me | aec3 | 2.30 s | 2.42 s | 5.69 s | 595 | 14.88 s | 24.15 s | 26.33 s | 128 |
| 2026-11-29T06-42-19-368Z | Me | control | 2.31 s | 2.44 s | 6.59 s | 612 | 14.87 s | 23.77 s | 29.00 s | 128 |
| 2026-11-29T06-42-19-368Z | Me | raw | 1.30 s | 1.44 s | 6.66 s | 626 | 14.96 s | 23.11 s | 25.22 s | 130 |
| 2026-11-29T06-42-19-368Z | Them | echo | 1.31 s | 1.54 s | 6.55 s | 615 | 12.05 s | 20.83 s | 22.76 s | 120 |
| 2026-11-29T06-42-19-368Z | Them | aec3 | 1.31 s | 1.54 s | 6.53 s | 616 | 11.87 s | 20.95 s | 22.88 s | 121 |
| 2026-11-29T06-42-19-368Z | Them | control | 1.31 s | 1.54 s | 6.58 s | 617 | 12.07 s | 20.91 s | 22.80 s | 116 |
| 2026-11-29T06-42-19-368Z | Them | raw | 1.31 s | 1.57 s | 6.53 s | 619 | 12.04 s | 20.72 s | 22.88 s | 122 |

### Echo against control and raw 2 (call cohorts 5, 6 and 7)

Me WER with the simulated echo (echo, AEC on), without echo (control, AEC on) and raw (with echo, AEC off), from the same runs. 6 blocks per pair; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C. The difference column is echo minus control, in percentage points.

| Batch | Near only, echo | Near only, control | Near only, raw | Near only, difference | Double talk, echo | Double talk, control | Double talk, raw | Double talk, difference |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-28T07-23-45-980Z | 8.94% | 11.53% | 9.41% | -2.59 pts | 22.12% | 9.51% | 36.50% | +12.61 pts |
| 2026-11-28T06-49-33-956Z | 9.18% | 11.29% | 9.18% | -2.12 pts | 20.13% | 8.63% | 36.73% | +11.50 pts |
| 2026-11-28T06-15-51-816Z | 8.94% | 11.29% | 8.94% | -2.35 pts | 17.48% | 8.41% | 35.84% | +9.07 pts |

Median near-only difference across 3 eligible runs: -2.35 pts (min -2.59 pts, max -2.12 pts).
Median double-talk difference across 3 eligible runs: +11.50 pts (min +9.07 pts, max +12.61 pts).
Median double-talk raw-minus-control difference across 3 eligible runs: +27.43 pts (min +26.99 pts, max +28.10 pts).
Median double-talk echo-minus-raw difference across 3 eligible runs: -16.59 pts (min -18.36 pts, max -14.38 pts).

#### Per pair

| Batch | Pair | Near only, echo | Near only, control | Near only, raw | Near only, difference | Double talk, echo | Double talk, control | Double talk, raw | Double talk, difference |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-28T07-23-45-980Z | ES2004a.B+IS1009a.A | 3.41% | 6.82% | 3.41% | -3.41 pts | 25.47% | 14.15% | 67.92% | +11.32 pts |
| 2026-11-28T07-23-45-980Z | IS1009a.D+TS3003a.A | 12.66% | 11.39% | 12.66% | +1.27 pts | 27.40% | 15.07% | 24.66% | +12.33 pts |
| 2026-11-28T07-23-45-980Z | TS3003a.D+EN2002a.C | 4.30% | 15.05% | 6.45% | -10.75 pts | 14.63% | 4.88% | 28.05% | +9.76 pts |
| 2026-11-28T07-23-45-980Z | EN2002a.B+ES2004b.D | 11.76% | 10.29% | 11.76% | +1.47 pts | 18.37% | 5.10% | 19.39% | +13.27 pts |
| 2026-11-28T07-23-45-980Z | ES2004b.A+IS1009b.C | 13.40% | 13.40% | 13.40% | +0.00 pts | 24.73% | 8.60% | 35.48% | +16.13 pts |
| 2026-11-28T06-49-33-956Z | ES2004a.B+IS1009a.A | 3.41% | 6.82% | 4.55% | -3.41 pts | 33.02% | 10.38% | 67.92% | +22.64 pts |
| 2026-11-28T06-49-33-956Z | IS1009a.D+TS3003a.A | 12.66% | 11.39% | 10.13% | +1.27 pts | 24.66% | 13.70% | 23.29% | +10.96 pts |
| 2026-11-28T06-49-33-956Z | TS3003a.D+EN2002a.C | 5.38% | 15.05% | 6.45% | -9.68 pts | 6.10% | 4.88% | 28.05% | +1.22 pts |
| 2026-11-28T06-49-33-956Z | EN2002a.B+ES2004b.D | 11.76% | 10.29% | 11.76% | +1.47 pts | 15.31% | 6.12% | 22.45% | +9.18 pts |
| 2026-11-28T06-49-33-956Z | ES2004b.A+IS1009b.C | 13.40% | 12.37% | 13.40% | +1.03 pts | 19.35% | 8.60% | 34.41% | +10.75 pts |
| 2026-11-28T06-15-51-816Z | ES2004a.B+IS1009a.A | 3.41% | 6.82% | 2.27% | -3.41 pts | 22.64% | 13.21% | 65.09% | +9.43 pts |
| 2026-11-28T06-15-51-816Z | IS1009a.D+TS3003a.A | 11.39% | 12.66% | 12.66% | -1.27 pts | 17.81% | 13.70% | 23.29% | +4.11 pts |
| 2026-11-28T06-15-51-816Z | TS3003a.D+EN2002a.C | 5.38% | 15.05% | 7.53% | -9.68 pts | 9.76% | 4.88% | 26.83% | +4.88 pts |
| 2026-11-28T06-15-51-816Z | EN2002a.B+ES2004b.D | 11.76% | 7.35% | 10.29% | +4.41 pts | 14.29% | 2.04% | 23.47% | +12.24 pts |
| 2026-11-28T06-15-51-816Z | ES2004b.A+IS1009b.C | 13.40% | 13.40% | 12.37% | +0.00 pts | 21.51% | 8.60% | 33.33% | +12.90 pts |

#### Far words in Me

| Batch | Echo-only Me words, echo | Echo-only Me words, control | Echo-only Me words, raw | Echo-only far words, echo | Echo-only far words, control | Echo-only far words, raw | Double-talk far words, echo | Double-talk far words, control | Double-talk far words, raw |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-28T07-23-45-980Z | 14 | 0 | 45 | 5 of 412 (1.21%) | 0 of 412 (0.00%) | 33 of 412 (8.01%) | 27 of 483 (5.59%) | 23 of 483 (4.76%) | 33 of 483 (6.83%) |
| 2026-11-28T06-49-33-956Z | 11 | 0 | 34 | 5 of 412 (1.21%) | 0 of 412 (0.00%) | 31 of 412 (7.52%) | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 30 of 483 (6.21%) |
| 2026-11-28T06-15-51-816Z | 12 | 0 | 61 | 4 of 412 (0.97%) | 0 of 412 (0.00%) | 45 of 412 (10.92%) | 26 of 483 (5.38%) | 25 of 483 (5.18%) | 35 of 483 (7.25%) |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Read-time echo rule

| Batch | Talk state | Condition | Me lines hidden | Me words hidden | Far words in Me, raw | Far words in Me, shown | Genuine Me words hidden | Me WER raw | Me WER shown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-28T07-23-45-980Z | Echo only | echo | 2 | 7 | 11 of 412 (2.67%) | 5 of 412 (1.21%) | 0 | n/a | n/a |
| 2026-11-28T07-23-45-980Z | Echo only | control | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 2026-11-28T07-23-45-980Z | Echo only | raw | 51 | 314 | 336 of 412 (81.55%) | 33 of 412 (8.01%) | 0 | n/a | n/a |
| 2026-11-28T07-23-45-980Z | Near only | echo | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 8.94% | 8.94% |
| 2026-11-28T07-23-45-980Z | Near only | control | 0 | 0 | n/a | n/a | 0 of 388 (0.00%) | 11.53% | 11.53% |
| 2026-11-28T07-23-45-980Z | Near only | raw | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 9.41% | 9.41% |
| 2026-11-28T07-23-45-980Z | Double talk | echo | 0 | 0 | 27 of 483 (5.59%) | 27 of 483 (5.59%) | 0 of 358 (0.00%) | 22.12% | 22.12% |
| 2026-11-28T07-23-45-980Z | Double talk | control | 0 | 0 | 23 of 483 (4.76%) | 23 of 483 (4.76%) | 0 of 416 (0.00%) | 9.51% | 9.51% |
| 2026-11-28T07-23-45-980Z | Double talk | raw | 11 | 64 | 85 of 483 (17.60%) | 33 of 483 (6.83%) | 1 of 297 (0.34%) | 38.94% | 36.50% |
| 2026-11-28T06-49-33-956Z | Echo only | echo | 1 | 3 | 8 of 412 (1.94%) | 5 of 412 (1.21%) | 0 | n/a | n/a |
| 2026-11-28T06-49-33-956Z | Echo only | control | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 2026-11-28T06-49-33-956Z | Echo only | raw | 53 | 322 | 338 of 412 (82.04%) | 31 of 412 (7.52%) | 0 | n/a | n/a |
| 2026-11-28T06-49-33-956Z | Near only | echo | 0 | 0 | n/a | n/a | 0 of 398 (0.00%) | 9.18% | 9.18% |
| 2026-11-28T06-49-33-956Z | Near only | control | 0 | 0 | n/a | n/a | 0 of 389 (0.00%) | 11.29% | 11.29% |
| 2026-11-28T06-49-33-956Z | Near only | raw | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 9.18% | 9.18% |
| 2026-11-28T06-49-33-956Z | Double talk | echo | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 367 (0.00%) | 20.13% | 20.13% |
| 2026-11-28T06-49-33-956Z | Double talk | control | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 420 (0.00%) | 8.63% | 8.63% |
| 2026-11-28T06-49-33-956Z | Double talk | raw | 10 | 47 | 73 of 483 (15.11%) | 30 of 483 (6.21%) | 1 of 295 (0.34%) | 38.05% | 36.73% |
| 2026-11-28T06-15-51-816Z | Echo only | echo | 1 | 3 | 7 of 412 (1.70%) | 4 of 412 (0.97%) | 0 | n/a | n/a |
| 2026-11-28T06-15-51-816Z | Echo only | control | 0 | 0 | 0 of 412 (0.00%) | 0 of 412 (0.00%) | 0 | n/a | n/a |
| 2026-11-28T06-15-51-816Z | Echo only | raw | 49 | 317 | 350 of 412 (84.95%) | 45 of 412 (10.92%) | 0 | n/a | n/a |
| 2026-11-28T06-15-51-816Z | Near only | echo | 0 | 0 | n/a | n/a | 0 of 399 (0.00%) | 8.94% | 8.94% |
| 2026-11-28T06-15-51-816Z | Near only | control | 0 | 0 | n/a | n/a | 0 of 388 (0.00%) | 11.29% | 11.29% |
| 2026-11-28T06-15-51-816Z | Near only | raw | 0 | 0 | n/a | n/a | 0 of 400 (0.00%) | 8.94% | 8.94% |
| 2026-11-28T06-15-51-816Z | Double talk | echo | 0 | 0 | 26 of 483 (5.38%) | 26 of 483 (5.38%) | 0 of 380 (0.00%) | 17.48% | 17.48% |
| 2026-11-28T06-15-51-816Z | Double talk | control | 0 | 0 | 25 of 483 (5.18%) | 25 of 483 (5.18%) | 0 of 423 (0.00%) | 8.41% | 8.41% |
| 2026-11-28T06-15-51-816Z | Double talk | raw | 9 | 41 | 73 of 483 (15.11%) | 35 of 483 (7.25%) | 1 of 298 (0.34%) | 36.95% | 35.84% |

Both counts run slightly high: "far words in Me" in double talk can include a near word that matches a far word, and "genuine Me words" can include a leaked far word that matches a near reference word.

#### Them (call source)

| Batch | Far alone, echo | Far alone, control | Far alone, raw | Double talk, echo | Double talk, control | Double talk, raw |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-11-28T07-23-45-980Z | 12.14% | 13.11% | 13.11% | 10.35% | 9.94% | 9.11% |
| 2026-11-28T06-49-33-956Z | 13.83% | 12.38% | 11.65% | 8.90% | 8.70% | 9.32% |
| 2026-11-28T06-15-51-816Z | 12.62% | 13.35% | 12.38% | 10.97% | 8.90% | 8.90% |

#### Lag during a call

| Batch | Source | Condition | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n | After Stop |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-28T07-23-45-980Z | Me | echo | 3.38 s | 3.97 s | 4.34 s | 297 | 15.49 s | 27.73 s | 31.94 s | 134 | 31 |
| 2026-11-28T07-23-45-980Z | Me | control | 3.34 s | 3.97 s | 5.07 s | 304 | 15.98 s | 28.08 s | 30.78 s | 120 | 24 |
| 2026-11-28T07-23-45-980Z | Me | raw | 2.31 s | 2.95 s | 3.55 s | 340 | 16.00 s | 26.17 s | 31.94 s | 125 | 20 |
| 2026-11-28T07-23-45-980Z | Them | echo | 2.67 s | 3.34 s | 3.55 s | 284 | 13.03 s | 21.49 s | 23.82 s | 115 | 24 |
| 2026-11-28T07-23-45-980Z | Them | control | 2.78 s | 3.46 s | 3.82 s | 285 | 13.09 s | 21.45 s | 23.81 s | 119 | 25 |
| 2026-11-28T07-23-45-980Z | Them | raw | 2.74 s | 3.48 s | 4.58 s | 279 | 13.07 s | 21.70 s | 23.83 s | 120 | 24 |
| 2026-11-28T06-49-33-956Z | Me | echo | 3.38 s | 3.98 s | 4.33 s | 292 | 15.66 s | 27.66 s | 31.92 s | 127 | 27 |
| 2026-11-28T06-49-33-956Z | Me | control | 3.35 s | 3.99 s | 5.06 s | 304 | 16.02 s | 28.15 s | 30.79 s | 121 | 24 |
| 2026-11-28T06-49-33-956Z | Me | raw | 2.35 s | 2.99 s | 11.05 s | 335 | 16.02 s | 26.36 s | 31.95 s | 124 | 20 |
| 2026-11-28T06-49-33-956Z | Them | echo | 2.74 s | 3.46 s | 4.58 s | 283 | 13.14 s | 21.74 s | 23.81 s | 115 | 24 |
| 2026-11-28T06-49-33-956Z | Them | control | 2.71 s | 3.42 s | 3.83 s | 273 | 13.14 s | 21.65 s | 23.83 s | 120 | 24 |
| 2026-11-28T06-49-33-956Z | Them | raw | 2.75 s | 3.45 s | 3.81 s | 270 | 13.03 s | 21.62 s | 23.83 s | 121 | 25 |
| 2026-11-28T06-15-51-816Z | Me | echo | 3.37 s | 3.99 s | 4.35 s | 296 | 15.43 s | 28.05 s | 31.93 s | 130 | 28 |
| 2026-11-28T06-15-51-816Z | Me | control | 3.37 s | 4.00 s | 5.04 s | 305 | 16.00 s | 27.06 s | 30.85 s | 120 | 24 |
| 2026-11-28T06-15-51-816Z | Me | raw | 2.33 s | 2.97 s | 14.19 s | 345 | 16.39 s | 27.41 s | 32.05 s | 131 | 22 |
| 2026-11-28T06-15-51-816Z | Them | echo | 2.70 s | 3.42 s | 3.59 s | 287 | 13.29 s | 21.73 s | 23.83 s | 116 | 24 |
| 2026-11-28T06-15-51-816Z | Them | control | 2.54 s | 3.36 s | 3.55 s | 292 | 13.19 s | 21.70 s | 23.82 s | 116 | 24 |
| 2026-11-28T06-15-51-816Z | Them | raw | 2.79 s | 3.47 s | 4.60 s | 290 | 12.98 s | 21.47 s | 23.82 s | 118 | 24 |

##### Diagnostic: reached server to available on server

| Batch | Source | Condition | Preview p50 | Preview p95 | Preview max | Preview n | Final p50 | Final p95 | Final max | Final n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-28T07-23-45-980Z | Me | echo | 2.32 s | 2.43 s | 5.69 s | 596 | 14.47 s | 24.15 s | 26.11 s | 134 |
| 2026-11-28T07-23-45-980Z | Me | control | 2.32 s | 2.44 s | 6.51 s | 613 | 14.79 s | 23.09 s | 27.08 s | 120 |
| 2026-11-28T07-23-45-980Z | Me | raw | 1.31 s | 1.45 s | 6.46 s | 625 | 14.85 s | 23.13 s | 25.24 s | 125 |
| 2026-11-28T07-23-45-980Z | Them | echo | 1.32 s | 1.55 s | 5.62 s | 617 | 11.86 s | 20.77 s | 22.87 s | 115 |
| 2026-11-28T07-23-45-980Z | Them | control | 1.32 s | 1.55 s | 6.53 s | 616 | 12.09 s | 20.93 s | 22.89 s | 119 |
| 2026-11-28T07-23-45-980Z | Them | raw | 1.32 s | 1.56 s | 6.56 s | 617 | 11.90 s | 20.90 s | 22.86 s | 120 |
| 2026-11-28T06-49-33-956Z | Me | echo | 2.31 s | 2.43 s | 5.69 s | 596 | 14.79 s | 23.87 s | 26.34 s | 127 |
| 2026-11-28T06-49-33-956Z | Me | control | 2.33 s | 2.44 s | 6.57 s | 609 | 14.79 s | 23.07 s | 27.11 s | 121 |
| 2026-11-28T06-49-33-956Z | Me | raw | 1.31 s | 1.44 s | 5.65 s | 624 | 14.85 s | 23.18 s | 26.07 s | 124 |
| 2026-11-28T06-49-33-956Z | Them | echo | 1.30 s | 1.51 s | 6.55 s | 617 | 12.07 s | 20.91 s | 22.78 s | 115 |
| 2026-11-28T06-49-33-956Z | Them | control | 1.31 s | 1.51 s | 6.56 s | 616 | 12.10 s | 20.99 s | 22.77 s | 120 |
| 2026-11-28T06-49-33-956Z | Them | raw | 1.31 s | 1.54 s | 6.58 s | 617 | 11.93 s | 20.89 s | 22.88 s | 121 |
| 2026-11-28T06-15-51-816Z | Me | echo | 2.30 s | 2.43 s | 5.65 s | 596 | 14.13 s | 23.72 s | 26.30 s | 130 |
| 2026-11-28T06-15-51-816Z | Me | control | 2.32 s | 2.45 s | 5.63 s | 611 | 14.80 s | 24.11 s | 27.20 s | 120 |
| 2026-11-28T06-15-51-816Z | Me | raw | 1.30 s | 1.43 s | 6.67 s | 621 | 14.95 s | 23.69 s | 27.30 s | 131 |
| 2026-11-28T06-15-51-816Z | Them | echo | 1.31 s | 1.53 s | 5.57 s | 618 | 12.73 s | 20.88 s | 22.86 s | 116 |
| 2026-11-28T06-15-51-816Z | Them | control | 1.30 s | 1.58 s | 6.54 s | 619 | 12.41 s | 20.91 s | 22.79 s | 116 |
| 2026-11-28T06-15-51-816Z | Them | raw | 1.33 s | 1.54 s | 6.50 s | 617 | 11.91 s | 20.89 s | 22.87 s | 118 |

### Echo against control 3 (call cohorts 8 and 9)

Me WER with the simulated echo and in the control (the same microphone without echo, AEC still running), from the same runs. 6 blocks per pair; pairs 1:ES2004a.B+IS1009a.A, 2:IS1009a.D+TS3003a.A, 3:TS3003a.D+EN2002a.C, 4:EN2002a.B+ES2004b.D, 5:ES2004b.A+IS1009b.C. The difference is echo minus control, in percentage points.

| Batch | Near only, echo | Near only, control | Near only, difference | Double talk, echo | Double talk, control | Double talk, difference |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-11-23T07-10-56-934Z | 9.88% | 9.88% | +0.00 pts | 18.58% | 9.96% | +8.63 pts |
| 2026-11-23T06-48-26-682Z | 8.94% | 11.53% | -2.59 pts | 19.47% | 8.63% | +10.84 pts |
| 2026-11-23T06-25-59-027Z | 8.94% | 9.65% | -0.71 pts | 21.02% | 8.63% | +12.39 pts |

Median near-only difference across 3 eligible runs: -0.71 pts (min -2.59 pts, max +0.00 pts).
Median double-talk difference across 3 eligible runs: +10.84 pts (min +8.63 pts, max +12.39 pts).

#### Per pair

| Batch | Pair | Near only, echo | Near only, control | Near only, difference | Double talk, echo | Double talk, control | Double talk, difference |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-23T07-10-56-934Z | ES2004a.B+IS1009a.A | 5.68% | 6.82% | -1.14 pts | 22.64% | 12.26% | +10.38 pts |
| 2026-11-23T07-10-56-934Z | IS1009a.D+TS3003a.A | 12.66% | 12.66% | +0.00 pts | 19.18% | 17.81% | +1.37 pts |
| 2026-11-23T07-10-56-934Z | TS3003a.D+EN2002a.C | 6.45% | 6.45% | +0.00 pts | 12.20% | 4.88% | +7.32 pts |
| 2026-11-23T07-10-56-934Z | EN2002a.B+ES2004b.D | 11.76% | 10.29% | +1.47 pts | 14.29% | 7.14% | +7.14 pts |
| 2026-11-23T07-10-56-934Z | ES2004b.A+IS1009b.C | 13.40% | 13.40% | +0.00 pts | 23.66% | 8.60% | +15.05 pts |
| 2026-11-23T06-48-26-682Z | ES2004a.B+IS1009a.A | 3.41% | 6.82% | -3.41 pts | 27.36% | 10.38% | +16.98 pts |
| 2026-11-23T06-48-26-682Z | IS1009a.D+TS3003a.A | 11.39% | 11.39% | +0.00 pts | 24.66% | 13.70% | +10.96 pts |
| 2026-11-23T06-48-26-682Z | TS3003a.D+EN2002a.C | 5.38% | 15.05% | -9.68 pts | 7.32% | 4.88% | +2.44 pts |
| 2026-11-23T06-48-26-682Z | EN2002a.B+ES2004b.D | 11.76% | 10.29% | +1.47 pts | 12.24% | 5.10% | +7.14 pts |
| 2026-11-23T06-48-26-682Z | ES2004b.A+IS1009b.C | 13.40% | 13.40% | +0.00 pts | 24.73% | 9.68% | +15.05 pts |
| 2026-11-23T06-25-59-027Z | ES2004a.B+IS1009a.A | 3.41% | 6.82% | -3.41 pts | 26.42% | 8.49% | +17.92 pts |
| 2026-11-23T06-25-59-027Z | IS1009a.D+TS3003a.A | 12.66% | 12.66% | +0.00 pts | 24.66% | 16.44% | +8.22 pts |
| 2026-11-23T06-25-59-027Z | TS3003a.D+EN2002a.C | 6.45% | 6.45% | +0.00 pts | 14.63% | 6.10% | +8.54 pts |
| 2026-11-23T06-25-59-027Z | EN2002a.B+ES2004b.D | 8.82% | 10.29% | -1.47 pts | 12.24% | 5.10% | +7.14 pts |
| 2026-11-23T06-25-59-027Z | ES2004b.A+IS1009b.C | 13.40% | 12.37% | +1.03 pts | 26.88% | 8.60% | +18.28 pts |
<!-- bench-call:end -->
