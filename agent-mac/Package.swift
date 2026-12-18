// swift-tools-version:5.7
// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

import PackageDescription

let package = Package(
  name: "ActivityAgent",
  platforms: [.macOS(.v13)],
  targets: [
    .executableTarget(name: "ActivityAgent"),
    .testTarget(name: "ActivityAgentTests", dependencies: ["ActivityAgent"]),
  ]
)
