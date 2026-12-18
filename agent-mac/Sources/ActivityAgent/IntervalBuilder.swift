// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

import Foundation

/// One interval in the common ingest schema (DESIGN.md section 3).
/// Mirrors the Windows agent's Record field for field.
struct Record: Codable, Equatable {
  /// Device ID from the config, e.g. "mac-home".
  var device: String
  /// Always "pc-agent".
  var source: String
  /// "foreground" or "afk" (`IntervalBuilder.Kind` raw values).
  var kind: String
  /// Interval start, ISO 8601.
  var start: String
  /// Interval end, ISO 8601.
  var end: String
  /// App name, "excluded", "(none)", or "" for afk.
  var app: String
  /// Focused window title; "" for afk and excluded intervals.
  var title: String
  /// Whether there was input within the last minute during the interval.
  var inputActive: Bool
  /// Passive (e.g. media playback) activity; always false in v1.
  var passive: Bool
  /// Ingest schema version; currently 1.
  var schemaVersion: Int
  /// Server-side dedupe key: device, start, and app (or "afk").
  var idempotencyKey: String
  /// For afk only: ["reason": "idle" | "lock"].
  var meta: [String: String]?

  enum CodingKeys: String, CodingKey {
    case device, source, kind, start, end, app, title, passive, meta
    case inputActive = "input_active"
    case schemaVersion = "schema_version"
    case idempotencyKey = "idempotency_key"
  }
}

/// One poll of the foreground state, produced by the platform layer.
struct Sample {
  /// When the sample was taken.
  var at: Date
  /// Frontmost app name; "" if none.
  var app: String
  /// Focused window title; "" without Accessibility permission.
  var title: String
  /// Seconds since the last keyboard or mouse input.
  var idleSeconds: TimeInterval
  /// Whether the screen is locked.
  var locked: Bool
}

/// Turns a stream of Samples into interval Records, emitting only on
/// change (DESIGN.md section 14-6). Intervals longer than `splitAfter`
/// are cut into consecutive records; the server rejoins them, and the
/// cut bounds crash/power-off loss to `splitAfter`. Pure logic, unit
/// tested; identical semantics to the Windows agent's Builder.
final class IntervalBuilder {
  /// Interval kinds, serialized as `Record.kind`.
  enum Kind: String {
    case foreground
    case afk
  }

  private let device: String
  private let exclude: [String]
  private let afkThreshold: TimeInterval
  private let activeThreshold: TimeInterval = 60
  private let maxGap: TimeInterval = 90
  private let splitAfter: TimeInterval

  private struct OpenInterval {
    var kind: Kind
    var app: String
    var title: String
    var reason: String
    var start: Date
    var inputActive: Bool
  }

  private var current: OpenInterval?
  private var lastAt: Date?

  init(config: Config) {
    device = config.device
    exclude = config.exclude ?? []
    afkThreshold = TimeInterval(config.afkSeconds ?? 300)
    let maxInterval = config.maxIntervalSeconds ?? 300
    splitAfter = maxInterval < 0 ? 0 : TimeInterval(maxInterval)
  }

  /// Feeds one sample; returns any records closed by it.
  func add(_ sample: Sample) -> [Record] {
    var emitted: [Record] = []
    // Sleep/suspend gap: close at the last observation and leave an
    // honest unknown blank (DESIGN.md section 14-1).
    if let lastAt, sample.at.timeIntervalSince(lastAt) > maxGap, let open = current {
      emitted.append(close(open, end: lastAt))
      current = nil
    }
    lastAt = sample.at

    let desired = desiredInterval(for: sample)
    if let open = current {
      if open.kind == desired.kind && open.app == desired.app
        && open.title == desired.title && open.reason == desired.reason
      {
        current?.inputActive = open.inputActive || desired.inputActive
        if splitAfter > 0, sample.at.timeIntervalSince(open.start) >= splitAfter {
          emitted.append(close(open, end: sample.at))
          current = OpenInterval(
            kind: open.kind, app: open.app, title: open.title,
            reason: open.reason, start: sample.at,
            inputActive: desired.inputActive)
        }
        return emitted
      }
      // AFK by idle is retroactive: foreground ends at last input.
      var end = sample.at
      if desired.kind == .afk && desired.reason == "idle" && open.kind == .foreground {
        end = sample.at.addingTimeInterval(-sample.idleSeconds)
        if end < open.start { end = open.start }
      }
      emitted.append(close(open, end: end))
      var next = desired
      next.start = end
      current = next
      return emitted
    }
    current = desired
    return emitted
  }

  /// Closes the open interval at `end` (shutdown).
  func finish(at end: Date) -> [Record] {
    guard let open = current else { return [] }
    current = nil
    return [close(open, end: end)]
  }

  private func desiredInterval(for sample: Sample) -> OpenInterval {
    let inputActive = sample.idleSeconds < activeThreshold
    if sample.locked {
      return OpenInterval(
        kind: .afk, app: "", title: "", reason: "lock",
        start: sample.at, inputActive: false)
    }
    if sample.idleSeconds >= afkThreshold {
      return OpenInterval(
        kind: .afk, app: "", title: "", reason: "idle",
        start: sample.at, inputActive: false)
    }
    if isExcluded(app: sample.app, title: sample.title) {
      return OpenInterval(
        kind: .foreground, app: "excluded", title: "", reason: "",
        start: sample.at, inputActive: inputActive)
    }
    return OpenInterval(
      kind: .foreground,
      app: sample.app.isEmpty ? "(none)" : sample.app,
      title: String(sample.title.prefix(512)), reason: "",
      start: sample.at, inputActive: inputActive)
  }

  private func isExcluded(app: String, title: String) -> Bool {
    exclude.contains {
      app.localizedCaseInsensitiveContains($0)
        || title.localizedCaseInsensitiveContains($0)
    }
  }

  private func close(_ open: OpenInterval, end: Date) -> Record {
    let formatter = ISO8601DateFormatter()
    let start = formatter.string(from: open.start)
    let keySuffix = open.kind == .afk ? "afk" : open.app
    return Record(
      device: device, source: "pc-agent", kind: open.kind.rawValue,
      start: start, end: formatter.string(from: max(end, open.start)),
      app: open.app, title: open.title, inputActive: open.inputActive,
      passive: false, schemaVersion: 1,
      idempotencyKey: "\(device):\(start):\(keySuffix)",
      meta: open.kind == .afk ? ["reason": open.reason] : nil)
  }
}
