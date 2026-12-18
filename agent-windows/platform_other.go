// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

//go:build !windows

// Non-Windows stub so the pure logic (interval builder, queue, config,
// sender) compiles and its unit tests run on Linux/macOS. The agent
// itself only does useful work on Windows.

package main

import (
	"fmt"
	"os"
)

// sampleForeground always fails: there is no foreground window API.
func sampleForeground() (Sample, error) {
	return Sample{}, errUnsupportedPlatform
}

// acquireSingleInstance never reports another running instance.
func acquireSingleInstance() (release func(), alreadyRunning bool, err error) {
	return func() {}, false, nil
}

// installAutostart is unsupported off Windows.
func installAutostart(exePath string) error {
	return fmt.Errorf("install autostart for %s: %w", exePath, errUnsupportedPlatform)
}

// uninstallAutostart is unsupported off Windows.
func uninstallAutostart() error {
	return errUnsupportedPlatform
}

// notify prints the message to stdout, or to stderr when isError.
func notify(title, message string, isError bool) {
	if isError {
		fmt.Fprintf(os.Stderr, "%s: %s\n", title, message)
	} else {
		fmt.Printf("%s: %s\n", title, message)
	}
}
