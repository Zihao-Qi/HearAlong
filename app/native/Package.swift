// swift-tools-version: 6.3
import PackageDescription

// The system-only helper can still be built directly with swiftc, without SwiftPM or model files.
let package = Package(
    name: "HearAlongSpeech", platforms: [.macOS(.v26)],
    dependencies: [
        .package(url: "https://github.com/mattt/AnySpeechRecognizer.git", revision: "9ad3ebae2fe2b86f0195d6b9f684469f05bb6ce1")
    ],
    targets: [
        .executableTarget(name: "parakeet-ultra", dependencies: [
            .product(name: "AnySpeechRecognizer", package: "AnySpeechRecognizer")
        ], path: ".", exclude: ["footprint.swift", "pdf-text.swift"], sources: ["apple-speech.swift"],
        swiftSettings: [.define("ULTRA")])
    ]
)
