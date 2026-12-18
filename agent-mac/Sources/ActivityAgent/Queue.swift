// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

import Foundation

/// Append-only JSONL queue on disk, same contract as the Windows agent:
/// records leave only after a 2xx from the server, and the server's
/// idempotency-key uniqueness makes re-sends harmless.
final class Queue {
  private let fileURL: URL
  private let maxLines: Int
  private let lock = NSLock()

  init(directory: URL, maxLines: Int) throws {
    try FileManager.default.createDirectory(
      at: directory, withIntermediateDirectories: true)
    fileURL = directory.appendingPathComponent("queue.jsonl")
    self.maxLines = maxLines
    if !FileManager.default.fileExists(atPath: fileURL.path) {
      FileManager.default.createFile(atPath: fileURL.path, contents: nil)
    }
  }

  /// Appends records, dropping the oldest lines past the cap.
  func append(_ records: [Record]) throws {
    guard !records.isEmpty else { return }
    lock.lock()
    defer { lock.unlock() }
    let encoder = JSONEncoder()
    var lines = try readLines()
    for record in records {
      lines.append(String(decoding: try encoder.encode(record), as: UTF8.self))
    }
    if lines.count > maxLines {
      lines.removeFirst(lines.count - maxLines)
    }
    try writeLines(lines)
  }

  /// Returns up to `limit` decoded records plus the raw line count they
  /// came from (corrupt lines are counted so they can be cleared).
  func peek(limit: Int) throws -> (records: [Record], lines: Int) {
    lock.lock()
    defer { lock.unlock() }
    let lines = try readLines()
    let head = Array(lines.prefix(limit))
    let decoder = JSONDecoder()
    let records = head.compactMap {
      try? decoder.decode(Record.self, from: Data($0.utf8))
    }
    return (records, head.count)
  }

  /// Removes the first `count` lines after a successful send.
  func removeFirst(_ count: Int) throws {
    lock.lock()
    defer { lock.unlock() }
    var lines = try readLines()
    lines.removeFirst(min(count, lines.count))
    try writeLines(lines)
  }

  /// Number of queued records (0 if the queue file cannot be read).
  var count: Int {
    lock.lock()
    defer { lock.unlock() }
    return (try? readLines().count) ?? 0
  }

  private func readLines() throws -> [String] {
    let text = try String(contentsOf: fileURL, encoding: .utf8)
    return text.split(separator: "\n").map(String.init)
  }

  private func writeLines(_ lines: [String]) throws {
    let text = lines.isEmpty ? "" : lines.joined(separator: "\n") + "\n"
    try text.write(to: fileURL, atomically: true, encoding: .utf8)
  }
}
