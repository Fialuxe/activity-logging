// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

import Foundation

/// On-disk config.json, same shape as the Windows agent's config so one
/// mental model covers both (DESIGN.md sections 3, 4, 9). Only `device`,
/// `endpoint` and `token` are required; the rest have defaults.
struct Config: Codable {
  /// Terminal ID used in every record, e.g. "mac-home".
  var device: String
  /// Base URL of the ingest Worker, without a path.
  var endpoint: String
  /// Per-device write-only token. Sent as a Bearer credential, never logged.
  var token: String
  /// Foreground sampling interval in seconds. Default 3.
  var pollSeconds: Int?
  /// Case-insensitive substrings matched against app name and window
  /// title. Matching intervals are recorded as app "excluded" with an
  /// empty title, so the time is accounted for but nothing about the
  /// content is kept (DESIGN.md section 9).
  var exclude: [String]?
  /// Send interval in seconds. Default 300.
  var flushSeconds: Int?
  /// Heartbeat interval in seconds. Default 900.
  var heartbeatSeconds: Int?
  /// Idle seconds before an interval becomes afk. Default 300.
  var afkSeconds: Int?
  /// Interval split cap in seconds; -1 disables. Default 300.
  var maxIntervalSeconds: Int?
  /// Queue line cap. Default 50000.
  var queueMaxLines: Int?
  /// Queue and log directory. Default ~/Library/Application Support/activity-log.
  var queueDir: String?

  enum CodingKeys: String, CodingKey {
    case device, endpoint, token, exclude
    case pollSeconds = "poll_seconds"
    case flushSeconds = "flush_seconds"
    case heartbeatSeconds = "heartbeat_seconds"
    case afkSeconds = "afk_seconds"
    case maxIntervalSeconds = "max_interval_seconds"
    case queueMaxLines = "queue_max_lines"
    case queueDir = "queue_dir"
  }

  static let tokenPlaceholder = "REPLACE_WITH_DEVICE_TOKEN"

  /// Returns a copy with defaults filled in and values normalized.
  func withDefaults() -> Config {
    var config = self
    config.device = device.trimmingCharacters(in: .whitespaces)
    config.endpoint = endpoint.trimmingCharacters(in: .whitespaces)
    while config.endpoint.hasSuffix("/") { config.endpoint.removeLast() }
    config.token = token.trimmingCharacters(in: .whitespaces)
    config.pollSeconds = pollSeconds ?? 3
    config.flushSeconds = flushSeconds ?? 300
    config.heartbeatSeconds = heartbeatSeconds ?? 900
    config.afkSeconds = afkSeconds ?? 300
    config.maxIntervalSeconds = maxIntervalSeconds ?? 300
    config.queueMaxLines = queueMaxLines ?? 50000
    config.exclude = (exclude ?? []).filter {
      !$0.trimmingCharacters(in: .whitespaces).isEmpty
    }
    return config
  }

  /// Throws a message naming the config field to fix. Never echoes the token.
  func validate() throws {
    if device.isEmpty {
      throw ConfigError.message("config: device is empty (set e.g. \"mac-home\")")
    }
    if device.contains(where: { " \t\r\n:".contains($0) }) {
      throw ConfigError.message(
        "config: device must not contain spaces or ':' (it is part of the idempotency key)")
    }
    guard let url = URL(string: endpoint),
      ["https", "http"].contains(url.scheme ?? ""), url.host != nil
    else {
      throw ConfigError.message("config: endpoint is not a valid http(s) URL")
    }
    if token.isEmpty || token == Self.tokenPlaceholder {
      throw ConfigError.message(
        "config: token is not set (replace the placeholder with this device's write token)")
    }
    if let poll = pollSeconds, !(1...60).contains(poll) {
      throw ConfigError.message("config: poll_seconds \(poll) out of range 1..60")
    }
  }

  /// Directory holding queue.jsonl and agent.log.
  var stateDirectory: URL {
    if let queueDir, !queueDir.isEmpty {
      return URL(fileURLWithPath: (queueDir as NSString).expandingTildeInPath)
    }
    let support =
      FileManager.default.urls(
        for: .applicationSupportDirectory, in: .userDomainMask
      ).first
      ?? URL(fileURLWithPath: NSHomeDirectory())
      .appendingPathComponent("Library/Application Support")
    return support.appendingPathComponent("activity-log")
  }

  /// Loads and validates config.json from `path`.
  static func load(from path: String) throws -> Config {
    let data = try Data(contentsOf: URL(fileURLWithPath: path))
    let config = try JSONDecoder().decode(Config.self, from: data).withDefaults()
    try config.validate()
    return config
  }
}

/// A config.json problem, with a message naming the offending field.
enum ConfigError: LocalizedError, CustomStringConvertible {
  case message(String)

  var errorDescription: String? { description }

  var description: String {
    switch self {
    case .message(let text): return text
    }
  }
}
