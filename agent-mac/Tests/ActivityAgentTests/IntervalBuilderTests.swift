// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

import XCTest

@testable import ActivityAgent

final class IntervalBuilderTests: XCTestCase {
  private func makeConfig() -> Config {
    Config(
      device: "mac-home", endpoint: "https://example.workers.dev",
      token: "test-token", exclude: ["1Password"]
    ).withDefaults()
  }

  private func sample(
    _ seconds: TimeInterval, app: String, title: String = "",
    idle: TimeInterval = 0, locked: Bool = false
  ) -> Sample {
    Sample(
      at: Date(timeIntervalSince1970: 1_700_000_000 + seconds),
      app: app, title: title, idleSeconds: idle, locked: locked)
  }

  func testChangeEmitsInterval() {
    let builder = IntervalBuilder(config: makeConfig())
    XCTAssertTrue(builder.add(sample(0, app: "Unity", title: "ExampleProject")).isEmpty)
    let emitted = builder.add(sample(60, app: "Safari", title: "Example"))
    XCTAssertEqual(emitted.count, 1)
    XCTAssertEqual(emitted[0].app, "Unity")
    XCTAssertEqual(emitted[0].kind, "foreground")
  }

  func testExcludedKeepsTimeOnly() {
    let builder = IntervalBuilder(config: makeConfig())
    _ = builder.add(sample(0, app: "1Password", title: "Vault"))
    let emitted = builder.add(sample(60, app: "Unity"))
    XCTAssertEqual(emitted[0].app, "excluded")
    XCTAssertEqual(emitted[0].title, "")
  }

  func testIdleBecomesAfkRetroactively() {
    let builder = IntervalBuilder(config: makeConfig())
    _ = builder.add(sample(0, app: "Unity"))
    // 6 minutes later with 6 minutes idle: foreground ends at last input.
    let emitted = builder.add(sample(360, app: "Unity", idle: 360))
    XCTAssertEqual(emitted.count, 1)
    XCTAssertEqual(emitted[0].kind, "foreground")
    XCTAssertEqual(emitted[0].start, emitted[0].end)
  }

  func testLockBecomesAfk() {
    let builder = IntervalBuilder(config: makeConfig())
    _ = builder.add(sample(0, app: "Unity"))
    _ = builder.add(sample(60, app: "", locked: true))
    let emitted = builder.add(sample(600, app: "Unity"))
    XCTAssertEqual(emitted.count, 1)
    XCTAssertEqual(emitted[0].kind, "afk")
    XCTAssertEqual(emitted[0].meta?["reason"], "lock")
  }

  func testSleepGapLeavesUnknownBlank() {
    let builder = IntervalBuilder(config: makeConfig())
    _ = builder.add(sample(0, app: "Unity"))
    let emitted = builder.add(sample(3600, app: "Unity"))
    XCTAssertEqual(emitted.count, 1)
    XCTAssertEqual(emitted[0].start, emitted[0].end)
  }

  func testConfigValidationRejectsPlaceholderToken() {
    let config = Config(
      device: "mac-home", endpoint: "https://example.workers.dev",
      token: Config.tokenPlaceholder
    ).withDefaults()
    XCTAssertThrowsError(try config.validate())
  }
}
