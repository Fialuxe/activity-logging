#!/bin/sh
# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

# Builds the macOS activity agent and copies the binary next to this
# script. Run on the Mac itself (Swift toolchain / Xcode required).
set -eu
cd "$(dirname "$0")"
if swift build -c release; then
  cp .build/release/ActivityAgent ./activity-agent
else
  # Fallback for older Command Line Tools whose SwiftPM cannot load
  # the manifest: compile the sources directly with swiftc.
  echo "swift build failed; falling back to direct swiftc" >&2
  swiftc -O -o ./activity-agent Sources/ActivityAgent/*.swift
fi
echo "built ./activity-agent"
echo "test with: swift test (needs a working SwiftPM)"
