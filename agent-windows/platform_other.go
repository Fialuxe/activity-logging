// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

//go:build !windows

package main

// Non-Windows stub so the pure logic (interval builder, queue, config,
// sender) compiles and its unit tests run on Linux/macOS. The agent
// itself only does useful work on Windows.

import (
	"fmt"
	"os"
)

func sampleForeground() (Sample, error) {
	return Sample{}, errUnsupportedPlatform
}

func acquireSingleInstance() (release func(), alreadyRunning bool, err error) {
	return func() {}, false, nil
}

func installAutostart(exePath string) error {
	return fmt.Errorf("install autostart for %s: %w", exePath, errUnsupportedPlatform)
}

func uninstallAutostart() error {
	return errUnsupportedPlatform
}

func notify(title, message string, isError bool) {
	if isError {
		fmt.Fprintf(os.Stderr, "%s: %s\n", title, message)
	} else {
		fmt.Printf("%s: %s\n", title, message)
	}
}
