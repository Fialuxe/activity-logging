// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

import Foundation

/// Posts queued records to {endpoint}/ingest and liveness pings to
/// {endpoint}/heartbeat (DESIGN.md section 14-2 dead-man switch).
final class Sender {
  /// Agent version reported in heartbeat pings.
  static let agentVersion = "1.0.0"
  private static let batchSize = 500

  private let config: Config
  private let queue: Queue
  private let session: URLSession

  init(config: Config, queue: Queue) {
    self.config = config
    self.queue = queue
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 30
    session = URLSession(configuration: configuration)
  }

  /// Sends queued records in batches until empty or a send fails.
  /// Unacknowledged records stay queued.
  func flush() async throws {
    while true {
      let (records, lines) = try queue.peek(limit: Self.batchSize)
      if lines == 0 { return }
      if records.isEmpty {
        try queue.removeFirst(lines)  // clear corrupt head lines
        continue
      }
      let body: [String: Any] = [
        "device": config.device,
        "sent_at": ISO8601DateFormatter().string(from: Date()),
        "records": try records.map { record in
          try JSONSerialization.jsonObject(
            with: JSONEncoder().encode(record))
        },
      ]
      try await post(path: "/ingest", body: body)
      try queue.removeFirst(lines)
    }
  }

  /// Posts one liveness ping.
  func heartbeat() async throws {
    try await post(
      path: "/heartbeat",
      body: [
        "device": config.device,
        "sent_at": ISO8601DateFormatter().string(from: Date()),
        "version": Self.agentVersion,
        "queue_lines": queue.count,
      ])
  }

  private func post(path: String, body: [String: Any]) async throws {
    guard let url = URL(string: config.endpoint + path) else {
      throw SenderError.message("invalid endpoint")
    }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    let (_, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse,
      (200..<300).contains(http.statusCode)
    else {
      let code = (response as? HTTPURLResponse)?.statusCode ?? -1
      throw SenderError.message("\(path) returned HTTP \(code)")
    }
  }
}

/// A failed request to the ingest Worker (non-2xx or bad response).
enum SenderError: LocalizedError, CustomStringConvertible {
  case message(String)

  var errorDescription: String? { description }

  var description: String {
    switch self {
    case .message(let text): return text
    }
  }
}
