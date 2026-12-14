// One 16 kHz mono stream per process. Only setup may request a missing system model.
import AVFoundation
import Foundation
import Speech
#if ULTRA
import AnySpeechRecognizer
private typealias Transcriber = AnySpeechRecognizer.SpeechTranscriber
#else
private typealias Transcriber = Speech.SpeechTranscriber
#endif

struct TimedText: Encodable {
    let text: String
    let t0Ms: Int
    let t1Ms: Int
    let confidence: Double?
    init(_ text: String, _ range: CMTimeRange, _ confidence: Double? = nil) {
        self.confidence = confidence
        self.text = text
        t0Ms = Int((range.start.seconds * 1000).rounded())
        t1Ms = Int((range.end.seconds * 1000).rounded())
    }
}

struct Update: Encodable {
    let final: Bool
    let segment: TimedText
    let tokens: [TimedText]
}

struct Failure: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

@main struct LocalSpeech {
    static func main() async {
        // A worker killed with SIGKILL cannot stop its helpers: leave with it, so no helper keeps a model loaded.
        let parent = getppid()
        Thread.detachNewThread { while true { sleep(1); if getppid() != parent { exit(2) } } }
        do { try await run() }
        catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            exit(1)
        }
    }

    static func run() async throws {
        let mode = CommandLine.arguments.last
        #if ULTRA
        guard CommandLine.arguments.count == 3 else { throw Failure("Missing Ultra model directory.") }
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let model = ParakeetSpeechModel(variant: .ultra, assets: .directory(directory))
        let transcriber = Transcriber(model: model, reportingOptions: mode == "preview" ? [.volatileResults] : [],
            attributeOptions: [.audioTimeRange])
        let analyzer = AnySpeechRecognizer.SpeechAnalyzer(modules: [transcriber])
        if mode == "check" {
            // Actually load the encoder before switching away from a working engine.
            try await analyzer.prepareToAnalyze(in: AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1))
            await analyzer.cancelAndFinishNow()
            return
        }
        #else
        let language = CommandLine.arguments.count == 3 ? CommandLine.arguments[1] : "en-US"
        guard ["en-US", "zh-CN"].contains(language), Transcriber.isAvailable,
              let locale = await Transcriber.supportedLocale(equivalentTo: Locale(identifier: language))
        else { throw Failure("Apple Speech is unavailable for \(language) on this Mac.") }
        let transcriber = Transcriber(locale: locale, transcriptionOptions: [],
            reportingOptions: mode == "preview" ? [.volatileResults, .fastResults] : [],
            attributeOptions: mode == "aligned" ? [.audioTimeRange, .transcriptionConfidence] : [.audioTimeRange])
        if mode == "install", let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            try await request.downloadAndInstall()
        }
        guard await AssetInventory.status(forModules: [transcriber]) == .installed else {
            throw Failure("Apple Speech for \(language) is not installed. Select it in Setup to install it.")
        }
        if mode == "check" || mode == "install" { return }
        let analyzer = Speech.SpeechAnalyzer(modules: [transcriber])
        #endif
        guard mode == "preview" || mode == "final" || mode == "aligned" else { throw Failure("Unknown speech mode.") }
        let (input, source) = AsyncStream<AnalyzerInput>.makeStream()
        async let results: Void = emit(transcriber)
        let reader = Task.detached { try readPCM(source) }
        _ = try await analyzer.analyzeSequence(input)
        _ = try await reader.value
        try await analyzer.finalizeAndFinishThroughEndOfInput()
        try await results
    }

    // Pipes may split samples. Input is signed 16-bit little-endian PCM, not a WAV file.
    static func readPCM(_ source: AsyncStream<AnalyzerInput>.Continuation) throws -> Int {
        defer { source.finish() }
        var samples = 0
        let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
        var bytes = Data()
        while true {
            let part = FileHandle.standardInput.availableData
            if part.isEmpty { break }
            bytes.append(part)
            let n = bytes.count / 2
            if n == 0 { continue }
            guard let audio = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(n)) else {
                throw Failure("Could not allocate speech audio buffer.")
            }
            audio.frameLength = AVAudioFrameCount(n)
            bytes.copyBytes(to: UnsafeMutableRawBufferPointer(start: audio.int16ChannelData![0], count: n * 2))
            bytes.removeFirst(n * 2)
            source.yield(AnalyzerInput(buffer: audio))
            samples += n
        }
        if !bytes.isEmpty { throw Failure("Truncated audio sample.") }
        // No audio at all: the analyzer would wait forever for input that never came. Nothing was said, so nothing is printed.
        // (Exiting here, not after the analyzer, keeps an analyzer error during a long preview reported at once.)
        if samples == 0 { exit(0) }
        return samples
    }

    private static func emit(_ transcriber: Transcriber) async throws {
        let encoder = JSONEncoder()
        for try await result in transcriber.results {
            let text = result.text
            let segment = TimedText(String(text.characters), result.range)
            let tokens = text.runs.map { run in
                TimedText(String(text[run.range].characters),
                    run[AttributeScopes.SpeechAttributes.TimeRangeAttribute.self] ?? result.range,
                    run[AttributeScopes.SpeechAttributes.ConfidenceAttribute.self])
            }
            var line = try encoder.encode(Update(final: result.isFinal, segment: segment, tokens: tokens))
            line.append(10)
            FileHandle.standardOutput.write(line)
        }
    }
}
