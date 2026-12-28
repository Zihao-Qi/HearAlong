<img src="app/public/icons/icon-192.png" width="96" alt="HearAlong app icon">

# HearAlong

[![CI](https://github.com/Zihao-Qi/HearAlong/actions/workflows/ci.yml/badge.svg)](https://github.com/Zihao-Qi/HearAlong/actions/workflows/ci.yml)

HearAlong is a Mac app for people who mostly listen in meetings and lectures. It transcribes on your Mac as people speak, explains any line you select, and afterwards turns the meeting into notes and next steps that point back to what was actually said.

For a quick tour, visit the [HearAlong website](https://zihao-qi.github.io/HearAlong/).

![HearAlong: the transcript beside the meeting's notes](docs/screenshots/notes.png)

*The transcript, with notes linked to the moment each point was said. Every example in this repository is fictional.*

## What it does

- **Live transcript, on the Mac.** It records the room microphone, or a call in a meeting app such as Zoom or Teams or in a browser. On a call, your microphone is labelled *Me* and the call *Them*. Without headphones, HearAlong removes the call's sound from your microphone, so you can talk over the call; headphones still give the cleanest *Me* text. Grey preview text appears about 2 seconds after the words are spoken (about a second later during a call through speakers) and settles into final text in place. Apple Speech can transcribe US English or Mandarin Chinese (Simplified). For mixed conversations, try **Mandarin + English · 中英双语** (beta).
- **Who said what, in a room.** Turn on *Speaker names* in Settings (a 199 MB download) and the transcript is told apart by voice during the meeting, about 10 seconds behind. Click *Speaker A* to say who it is; the name then stands everywhere. Voices are compared on your Mac only.
- **Ask about any line.** Select a sentence to have it explained, answered from your project's files, looked up, or worked out as a small calculation, with the sources shown.
- **A board of questions and decisions** that fills in during the meeting (in On this Mac mode, once you stop).
- **Notes and plans afterwards.** Each point links to where it came from, and the quotes are checked against the source.
- **Project memory.** Decisions carry over to the next meeting of the same project, with history and undo.
- **Search all meetings.** Type a word in the meeting menu to find where it was said, and step through the matches in the transcript.
- **A mini window** that stays on top of full-screen calls, with the latest lines and a Stop button.
- **A hare on your desktop.** It sleeps while HearAlong is idle, and listens and writes along while you record. Point at it to start or stop a recording, or click it for the live transcript. Settings has its size, and can hide it.
- **Room for the transcript.** Fold the side pane away by dragging its divider to the edge or clicking the grip; click or drag the grip at the edge to bring it back.

![Plans: an answer or the next step for each open question](docs/screenshots/plans.png)

## Install

You need an Apple Silicon Mac with macOS 26 or later. Intel Macs are not supported yet.

```sh
curl -fsSL https://github.com/Zihao-Qi/HearAlong/releases/latest/download/install.sh | sh
```

The installer verifies and opens one app, `~/Applications/HearAlong.app`. No other software is required. To look around before recording, choose **See a sample meeting** in Setup. In Setup, choose **Other options** or **Change** under Speech model for Apple Speech, compact Parakeet Ultra (632 MB, no Chinese), or a local GGUF file. macOS may download the selected Apple language. English Parakeet Unified (731 MB) is also available. Run the same command again to upgrade; your meetings stay where they are. FFmpeg is optional, for importing media files.

For a call, choose the meeting app playing sound, including a browser. On first capture, allow HearAlong in System Settings › Privacy & Security › Screen & System Audio Recording.

The AI features are optional and set up separately: a local model through Ollama or LM Studio (the suggested one is about 4 GB), or a cloud provider you approve.

To uninstall, quit HearAlong and run `sh "$HOME/Applications/HearAlong.app/Contents/Resources/install.sh" --uninstall`. Your transcripts and notes stay in `~/Library/Application Support/HearAlong/data/` until you delete them; to remove a single meeting, choose **Delete this meeting…** in its menu. Audio is deleted one day after it's transcribed; you can keep it longer in Settings.

To run from source, see [app/README.md](app/README.md).

## Privacy

Audio and speech recognition never leave the Mac. For the AI features you choose one of three modes in Settings:

- **On this Mac:** models run locally through Ollama or LM Studio. Meeting text stays on the Mac.
- **Cloud:** you approve each provider before anything is sent. Only text is sent, never audio. Notes send the whole transcript; other features send the lines around your selection, project memory, and the attached files the model reads.
- **Off:** recording, transcription and playback work fully without any AI.

[What each feature sends](docs/architecture.md#what-each-feature-sends) lists exactly what goes to the provider. Your recordings, transcripts and notes are stored only on your Mac, and nothing from them is in this repository.

## How it's built

A few decisions that shaped it. The details, with links into the code, are in [the architecture notes](docs/architecture.md).

**Recording comes first.** Audio is written to disk in one-second frames before the browser is told it arrived, and saved audio survives a server restart. Everything involving a language model runs in separate processes, so a crash or hang there can't stop a recording. If the laptop sleeps, the transcript shows a marked gap rather than losing it silently.

**The live text doesn't flicker.** Each moment of audio is drawn from exactly one source (final, live or pending), so the switch from preview to final text is a single update and nothing jumps while you're selecting.

**AI output has to show its sources.** Notes and cards cite transcript lines; plans can also cite attached files, web pages and calculations. The server checks each quote against what the model was actually given. That proves the words are there, not that the conclusion is right, so everything the AI writes is shown as a draft. Plans are versioned, so an older run can't overwrite a newer one, and a plan is marked when the transcript it relied on changes later.

**AI tools only see what you attach.** When the model reads files, it can open only the meeting's attached materials and the project's memory, never the rest of your Mac. Files named like private keys or credentials are refused, even inside an attached folder. Calculations run in a macOS sandbox with no network, and they can't read or write your files. The exact limits are in [AI file and calculation boundary](app/README.md#ai-file-and-calculation-boundary).

Accuracy and latency on a public meeting corpus are in [Benchmarks](docs/benchmarks.md).

## Built with

TypeScript and Node.js, plain JavaScript in the browser, SQLite, Electron, Swift for native macOS tools, Apple Speech, Parakeet Ultra and NVIDIA Nemotron 3 Diarization via Core ML, GGUF speech models via `transcribe-cpp`, and the [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) agent for language models.

I designed HearAlong and made its product decisions; the code was written with AI coding agents under my direction.

## License

MIT, see [LICENSE](LICENSE). Bundled libraries keep their own licenses: see [app/public/vendor/README.md](app/public/vendor/README.md) and [THIRD-PARTY-LICENSES/](THIRD-PARTY-LICENSES/).
