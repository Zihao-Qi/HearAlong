// swift-tools-version: 6.3
import PackageDescription

// The system-only helper can still be built directly with swiftc, without SwiftPM or model files.
let package = Package(
    name: "HearAlongSpeech", platforms: [.macOS(.v26)],
    dependencies: [
        .package(url: "https://github.com/mattt/AnySpeechRecognizer.git", revision: "9ad3ebae2fe2b86f0195d6b9f684469f05bb6ce1"),
        // v0.18.8. Only its diarizer: without the text-to-speech part and the prebuilt text library that belongs to it.
        .package(url: "https://github.com/FluidInference/FluidAudio.git", revision: "7e73ea3099706a21cf06e478c4440d1e9cdd0830", traits: ["Diarizer"])
    ],
    targets: [
        .executableTarget(name: "parakeet-ultra", dependencies: [
            .product(name: "AnySpeechRecognizer", package: "AnySpeechRecognizer")
        ], path: ".", exclude: ["footprint.swift", "pdf-text.swift", "voices.swift"], sources: ["apple-speech.swift"],
        swiftSettings: [.define("ULTRA")]),
        .executableTarget(name: "voices", dependencies: [
            .product(name: "FluidAudio", package: "FluidAudio")
        ], path: ".", exclude: ["footprint.swift", "pdf-text.swift", "apple-speech.swift"], sources: ["voices.swift"])
    ]
)
