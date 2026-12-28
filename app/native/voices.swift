// Tells voices apart in one 16 kHz mono stream: signed 16-bit PCM on standard input, one JSON line for every 10.24 s of it.
// A line holds how sure the model is of each of its eight voices, 0-255, in steps of 80 ms ("p", base64, voice by voice in each step).
// Voices are numbered in the order they are first heard and keep their number for as long as the process runs.
import FluidAudio
import Foundation

private struct Failure: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}
private struct Piece: Encodable { let steps: Int; let p: Data }

@main struct Voices {
    /// 10 ms frames of the model in one step of the output.
    static let framesPerStep = 8

    static func main() async {
        // A server killed with SIGKILL cannot stop its helpers: leave with it, so no helper keeps a model loaded.
        let parent = getppid()
        Thread.detachNewThread { while true { sleep(1); if getppid() != parent { exit(2) } } }
        do { try await run() }
        catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            exit(1)
        }
    }

    static func run() async throws {
        guard CommandLine.arguments.count >= 2 else { throw Failure("Missing model directory.") }
        let config = Nemotron3Config.fast128
        let models = try await Nemotron3Models.load(config: config, directory: URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true))
        if CommandLine.arguments.last == "check" { return }
        let diarizer = Nemotron3Diarizer(config: config, models: models)
        var bytes = Data()
        while true {
            // Pipes may split samples. availableData is empty only at the end of the input.
            let part = FileHandle.standardInput.availableData
            if part.isEmpty { break }
            bytes.append(part)
            let whole = bytes.count / 2 * 2
            if whole == 0 { continue }
            let samples = bytes.prefix(whole).withUnsafeBytes { raw in
                raw.bindMemory(to: Int16.self).map { Float(Int16(littleEndian: $0)) / 32768 }
            }
            bytes = Data(bytes.dropFirst(whole))
            diarizer.appendAudio(samples)
            try emit(diarizer.processBufferedAudio())
        }
        if !bytes.isEmpty { throw Failure("Truncated audio sample.") }
        try emit(diarizer.finishStream())
    }

    private static func emit(_ results: [Nemotron3ChunkResult]) throws {
        for result in results where result.frameCount > 0 {
            let voices = result.numSpeakers, steps = (result.frameCount + framesPerStep - 1) / framesPerStep
            var data = Data(capacity: steps * voices)
            for step in 0..<steps {
                let frames = (step * framesPerStep)..<min(result.frameCount, (step + 1) * framesPerStep)
                for voice in 0..<voices {
                    let sum = frames.reduce(Float(0)) { $0 + result.probabilities[$1 * voices + voice] }
                    data.append(UInt8(max(0, min(255, (sum / Float(frames.count) * 255).rounded()))))
                }
            }
            var line = try JSONEncoder().encode(Piece(steps: steps, p: data))
            line.append(10)
            FileHandle.standardOutput.write(line)
        }
    }
}
