// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

import Foundation

// Activity agent for macOS (DESIGN.md sections 4, 5, 11 step 6).
// Polls the frontmost app, window title and idle time; records
// intervals only on change; batches them to the ingest Worker.
// Records app name, window title, idle and lock state only — never
// keystrokes, screenshots, page content or URLs (DESIGN.md section 9).

/// Retry delay for queue flushes, shared between the poll loop and the
/// flush tasks it starts. Lock-protected so a flush finishing on another
/// thread can reset it without a data race.
final class FlushBackoff: @unchecked Sendable {
  private let lock = NSLock()
  private var delay: TimeInterval = 60

  /// Returns the current delay and doubles it for next time (max 30m).
  func next() -> TimeInterval {
    lock.lock()
    defer { lock.unlock() }
    let current = delay
    delay = min(delay * 2, 1800)
    return current
  }

  /// Resets the delay after a successful flush.
  func reset() {
    lock.lock()
    defer { lock.unlock() }
    delay = 60
  }
}

/// Appends one line to agent.log in the state directory.
func logLine(_ message: String, directory: URL) {
  let stamp = ISO8601DateFormatter().string(from: Date())
  let line = "\(stamp) \(message)\n"
  let url = directory.appendingPathComponent("agent.log")
  if let handle = try? FileHandle(forWritingTo: url) {
    handle.seekToEndOfFile()
    handle.write(Data(line.utf8))
    try? handle.close()
  } else {
    try? line.write(to: url, atomically: true, encoding: .utf8)
  }
}

let configPath =
  CommandLine.arguments.count > 1
  ? CommandLine.arguments[1]
  : (NSHomeDirectory() as NSString)
    .appendingPathComponent("activity-log/config.json")

let config: Config
do {
  config = try Config.load(from: configPath)
} catch {
  FileHandle.standardError.write(
    Data("activity-agent: cannot load \(configPath): \(error)\n".utf8))
  exit(1)
}

let stateDirectory = config.stateDirectory
try? FileManager.default.createDirectory(
  at: stateDirectory, withIntermediateDirectories: true)

if !Platform.hasAccessibilityPermission {
  Platform.requestAccessibilityPermission()
  logLine(
    "Accessibility permission not granted yet; recording app names "
      + "without window titles until it is (System Settings > Privacy "
      + "& Security > Accessibility).",
    directory: stateDirectory)
}

let queue: Queue
do {
  queue = try Queue(
    directory: stateDirectory, maxLines: config.queueMaxLines ?? 50000)
} catch {
  FileHandle.standardError.write(Data("activity-agent: queue: \(error)\n".utf8))
  exit(1)
}
let builder = IntervalBuilder(config: config)
let sender = Sender(config: config, queue: queue)
logLine("started device=\(config.device)", directory: stateDirectory)

let pollSeconds = TimeInterval(config.pollSeconds ?? 3)
let flushSeconds = TimeInterval(config.flushSeconds ?? 300)
let heartbeatSeconds = TimeInterval(config.heartbeatSeconds ?? 900)
var nextFlush = Date()
var nextHeartbeat = Date()
let backoff = FlushBackoff()

while true {
  let now = Date()
  let records = builder.add(Platform.sample(at: now))
  if !records.isEmpty {
    do { try queue.append(records) } catch {
      logLine("queue append failed: \(error)", directory: stateDirectory)
    }
  }

  if now >= nextHeartbeat {
    nextHeartbeat = now.addingTimeInterval(heartbeatSeconds)
    Task {
      do { try await sender.heartbeat() } catch {
        logLine("heartbeat failed: \(error)", directory: stateDirectory)
      }
    }
  }
  if now >= nextFlush {
    Task {
      do {
        try await sender.flush()
        backoff.reset()
      } catch {
        logLine("flush failed: \(error)", directory: stateDirectory)
      }
    }
    // Backoff is approximated by the flush interval; the queue keeps
    // everything until a 2xx, so nothing is lost (server dedupes).
    nextFlush = now.addingTimeInterval(max(flushSeconds, backoff.next()))
  }

  Thread.sleep(forTimeInterval: pollSeconds)
}
