// swift-tools-version:5.7
import PackageDescription

let package = Package(
  name: "ActivityAgent",
  platforms: [.macOS(.v13)],
  targets: [
    .executableTarget(name: "ActivityAgent"),
    .testTarget(name: "ActivityAgentTests", dependencies: ["ActivityAgent"]),
  ]
)
