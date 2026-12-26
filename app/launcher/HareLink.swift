import Foundation

/**
 The hare's private line to HearAlong: a socket file in HearAlong's own folder, one JSON object per line each way. The hare
 listens; HearAlong connects when it starts and says {"hello": version} first. A caller that says nothing (a second hare looking
 whether one is there) changes nothing. Nothing asks and nothing waits in between, so an idle line costs nothing. The line
 closing means HearAlong has closed.
 */
final class HareLink {
    var received: ([String: Any]) -> Void = { _ in }
    var changed: (Bool) -> Void = { _ in }
    /** Tests only: a caller may ask or press something beside HearAlong's own line, without taking it over. */
    var beside: (([String: Any]) -> [String: Any]?)?
    private(set) var connected = false
    private final class Caller { let fd: Int32; var source: DispatchSourceRead!, buffer = Data(); init(_ fd: Int32) { self.fd = fd } }
    private var listening: DispatchSourceRead?, callers: [Caller] = [], client: Caller?

    private static func address(_ path: String) -> sockaddr_un? {
        var a = sockaddr_un(); a.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8), room = MemoryLayout.size(ofValue: a.sun_path)
        guard bytes.count < room else { return nil }
        withUnsafeMutableBytes(of: &a.sun_path) { $0.copyBytes(from: bytes) }
        return a
    }
    private static func with<T>(_ a: inout sockaddr_un, _ act: (UnsafePointer<sockaddr>, socklen_t) -> T) -> T {
        withUnsafePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { act($0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
    }
    /** False: another hare already listens there, or the file cannot be made. */
    func listen(at path: String) -> Bool {
        guard var a = Self.address(path) else { return false }
        let probe = socket(AF_UNIX, SOCK_STREAM, 0); let taken = Self.with(&a) { connect(probe, $0, $1) } == 0; Darwin.close(probe)
        if taken { return false }
        unlink(path) // left behind by a hare that was stopped
        let fd = socket(AF_UNIX, SOCK_STREAM, 0); let old = umask(0o177); let bound = Self.with(&a) { bind(fd, $0, $1) } == 0; umask(old)
        guard bound, Darwin.listen(fd, 4) == 0 else { Darwin.close(fd); return false }
        _ = fcntl(fd, F_SETFL, O_NONBLOCK)
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        source.setEventHandler { [weak self] in let c = accept(fd, nil, nil); if c >= 0 { self?.take(c) } }
        source.resume(); listening = source; return true
    }
    private func take(_ fd: Int32) {
        var on: Int32 = 1; setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size)); _ = fcntl(fd, F_SETFL, O_NONBLOCK)
        let caller = Caller(fd); callers.append(caller)
        caller.source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        caller.source.setEventHandler { [weak self, unowned caller] in self?.read(caller) }
        caller.source.setCancelHandler { Darwin.close(fd) }
        caller.source.resume()
    }
    private func read(_ caller: Caller) {
        var bytes = [UInt8](repeating: 0, count: 16384); let n = Darwin.read(caller.fd, &bytes, bytes.count)
        if n < 0 && (errno == EAGAIN || errno == EINTR) { return }
        guard n > 0, caller.buffer.count < 1 << 20 else { drop(caller); return }
        caller.buffer.append(contentsOf: bytes[0..<n])
        while callers.contains(where: { $0 === caller }), let end = caller.buffer.firstIndex(of: 10) {
            let line = Data(caller.buffer[caller.buffer.startIndex..<end]); caller.buffer.removeSubrange(caller.buffer.startIndex...end)
            guard let message = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { continue }
            if client !== caller {
                if let beside, message["hello"] == nil { if let reply = beside(message) { write(reply, to: caller) }; continue }
                guard message["hello"] != nil else { drop(caller); return }
                let before = client; client = caller; if let before { drop(before) }; connected = true; changed(true)
            } else { received(message) }
        }
    }
    private func drop(_ caller: Caller) {
        caller.source.cancel(); callers.removeAll { $0 === caller }
        if client === caller { client = nil; connected = false; changed(false) }
    }
    func send(_ message: [String: Any]) { if let client { write(message, to: client) } }
    private func write(_ message: [String: Any], to caller: Caller) {
        guard var data = try? JSONSerialization.data(withJSONObject: message, options: [.sortedKeys]) else { return }
        data.append(10)
        // Small and rare: a line that does not fit into the socket's own room means HearAlong no longer reads.
        let sent = data.withUnsafeBytes { Darwin.write(caller.fd, $0.baseAddress, data.count) }
        if sent != data.count { drop(caller) }
    }
}
