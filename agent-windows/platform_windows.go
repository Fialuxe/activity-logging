// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

//go:build windows

// Windows platform layer: Win32 via syscall, stdlib only, no cgo.
// Everything here uses standard-user APIs — no admin, no hooks
// (DESIGN.md §4, §5). The pure logic in interval.go/queue.go/sender.go
// does not depend on this file, so it is unit-tested on Linux; this
// file is verified by cross-compilation and still needs a check on a
// real Windows machine (see README).
//
// Win32 cleanup calls (CloseHandle, CloseDesktop, RegCloseKey,
// MessageBoxW, ...) deliberately ignore their results: there is no
// useful recovery if they fail.

package main

import (
	"fmt"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

var (
	user32   = syscall.NewLazyDLL("user32.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")
	advapi32 = syscall.NewLazyDLL("advapi32.dll")

	procGetForegroundWindow       = user32.NewProc("GetForegroundWindow")
	procGetWindowTextLengthW      = user32.NewProc("GetWindowTextLengthW")
	procGetWindowTextW            = user32.NewProc("GetWindowTextW")
	procGetWindowThreadProcessID  = user32.NewProc("GetWindowThreadProcessId")
	procGetClassNameW             = user32.NewProc("GetClassNameW")
	procGetLastInputInfo          = user32.NewProc("GetLastInputInfo")
	procOpenInputDesktop          = user32.NewProc("OpenInputDesktop")
	procGetUserObjectInformationW = user32.NewProc("GetUserObjectInformationW")
	procCloseDesktop              = user32.NewProc("CloseDesktop")
	procMessageBoxW               = user32.NewProc("MessageBoxW")

	procOpenProcess                = kernel32.NewProc("OpenProcess")
	procQueryFullProcessImageNameW = kernel32.NewProc("QueryFullProcessImageNameW")
	procCloseHandle                = kernel32.NewProc("CloseHandle")
	procGetTickCount               = kernel32.NewProc("GetTickCount")
	procCreateMutexW               = kernel32.NewProc("CreateMutexW")

	procRegCreateKeyExW = advapi32.NewProc("RegCreateKeyExW")
	procRegOpenKeyExW   = advapi32.NewProc("RegOpenKeyExW")
	procRegSetValueExW  = advapi32.NewProc("RegSetValueExW")
	procRegDeleteValueW = advapi32.NewProc("RegDeleteValueW")
	procRegCloseKey     = advapi32.NewProc("RegCloseKey")
)

const (
	processQueryLimitedInformation = 0x1000
	desktopReadObjects             = 0x0001
	uoiName                        = 2
	errorAlreadyExists             = 183
	errorFileNotFound              = 2

	hkeyCurrentUser = 0x80000001
	keySetValue     = 0x0002
	regSZ           = 1

	mbOK              = 0x00000000
	mbIconInformation = 0x00000040
	mbIconError       = 0x00000010
)

type lastInputInfo struct {
	cbSize uint32
	dwTime uint32
}

// sampleForeground polls the current foreground window, its title, the
// owning process image name, idle time, and lock state.
func sampleForeground() (Sample, error) {
	s := Sample{At: time.Now(), Idle: idleDuration(), Locked: isLocked()}

	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		// No foreground window (lock transition, desktop switch). The
		// builder records this as app:"(none)" or afk if locked.
		return s, nil
	}
	s.Title = windowText(hwnd)

	var pid uint32
	procGetWindowThreadProcessID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid != 0 {
		if app, err := processImageBaseName(pid); err == nil {
			s.App = app
		}
	}
	if s.App == "" {
		// OpenProcess can fail for elevated processes when the agent runs
		// unelevated. Fall back to the window class so different elevated
		// apps do not merge into one anonymous interval. The title is
		// still recorded (and still subject to the exclusion list).
		if class := windowClassName(hwnd); class != "" {
			s.App = "class:" + class
		} else {
			s.App = "(unknown)"
		}
	}
	// Belt and braces alongside the desktop check: the lock screen's own
	// processes in the foreground also mean locked.
	if strings.EqualFold(s.App, "LockApp.exe") || strings.EqualFold(s.App, "LogonUI.exe") {
		s.Locked = true
	}
	return s, nil
}

// idleDuration returns time since the last keyboard/mouse input in this
// session. dwTime and GetTickCount are both 32-bit tick counts; unsigned
// subtraction stays correct across the ~49.7-day wrap.
func idleDuration() time.Duration {
	var info lastInputInfo
	info.cbSize = uint32(unsafe.Sizeof(info))
	ret, _, _ := procGetLastInputInfo.Call(uintptr(unsafe.Pointer(&info)))
	if ret == 0 {
		return 0
	}
	tick, _, _ := procGetTickCount.Call()
	idleMs := uint32(tick) - info.dwTime
	return time.Duration(idleMs) * time.Millisecond
}

// isLocked reports whether the input desktop is not the normal "Default"
// desktop. The lock screen and the UAC secure desktop both run on the
// "Winlogon" desktop, so a UAC prompt briefly counts as locked/afk —
// acceptable: the user is not working in the foreground app then either.
// If the desktop cannot be opened or named, it reports false and the
// idle threshold remains the afk signal. This polling approach avoids
// WTSRegisterSessionNotification, which would need a window and a
// message loop just to learn the same fact every 3 seconds.
func isLocked() bool {
	h, _, _ := procOpenInputDesktop.Call(0, 0, desktopReadObjects)
	if h == 0 {
		return false
	}
	defer procCloseDesktop.Call(h)
	buf := make([]uint16, 256)
	var needed uint32
	ret, _, _ := procGetUserObjectInformationW.Call(
		h, uoiName,
		uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)*2),
		uintptr(unsafe.Pointer(&needed)),
	)
	if ret == 0 {
		return false
	}
	return decodeUTF16(buf) != "Default"
}

// windowText returns the window's title, capped at 4096 UTF-16 units,
// or "" when it has none.
func windowText(hwnd uintptr) string {
	length, _, _ := procGetWindowTextLengthW.Call(hwnd)
	if length == 0 {
		return ""
	}
	if length > 4096 {
		length = 4096
	}
	buf := make([]uint16, length+1)
	copied, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if copied == 0 {
		return ""
	}
	return decodeUTF16(buf[:copied])
}

// windowClassName returns the window's class name, or "" on failure.
func windowClassName(hwnd uintptr) string {
	buf := make([]uint16, 256)
	copied, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if copied == 0 {
		return ""
	}
	return decodeUTF16(buf[:copied])
}

// processImageBaseName returns the exe file name (e.g. "Code.exe") of
// the process pid. It fails for elevated processes when the agent runs
// unelevated.
func processImageBaseName(pid uint32) (string, error) {
	h, _, err := procOpenProcess.Call(processQueryLimitedInformation, 0, uintptr(pid))
	if h == 0 {
		return "", fmt.Errorf("OpenProcess(%d): %w", pid, err)
	}
	defer procCloseHandle.Call(h)
	buf := make([]uint16, 1024)
	size := uint32(len(buf))
	ret, _, err := procQueryFullProcessImageNameW.Call(
		h, 0,
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&size)),
	)
	if ret == 0 {
		return "", fmt.Errorf("QueryFullProcessImageNameW(%d): %w", pid, err)
	}
	path := decodeUTF16(buf[:size])
	if i := strings.LastIndexByte(path, '\\'); i >= 0 {
		path = path[i+1:]
	}
	if path == "" {
		return "", fmt.Errorf("empty process image name for pid %d", pid)
	}
	return path, nil
}

// acquireSingleInstance takes a named mutex so autostart plus a manual
// double-click cannot run two agents double-recording the same desktop.
// The mutex is per logon session ("Local\"), which is the right scope:
// each user session has its own foreground window.
func acquireSingleInstance() (release func(), alreadyRunning bool, err error) {
	name := utf16EncodeZ(`Local\ActivityLoggingAgent`)
	h, _, callErr := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(&name[0])))
	if h == 0 {
		return nil, false, fmt.Errorf("CreateMutexW: %w", callErr)
	}
	if errno, ok := callErr.(syscall.Errno); ok && uintptr(errno) == errorAlreadyExists {
		procCloseHandle.Call(h)
		return nil, true, nil
	}
	return func() { procCloseHandle.Call(h) }, false, nil
}

const (
	runKeyPath  = `Software\Microsoft\Windows\CurrentVersion\Run`
	runValueKey = "ActivityAgent"
)

// installAutostart writes the HKCU Run value. No admin required
// (DESIGN.md §4). The exe path is quoted so paths with spaces work.
func installAutostart(exePath string) error {
	h, err := openRunKey(true)
	if err != nil {
		return err
	}
	defer procRegCloseKey.Call(h)
	name := utf16EncodeZ(runValueKey)
	data := utf16EncodeZ(`"` + exePath + `"`)
	ret, _, _ := procRegSetValueExW.Call(
		h,
		uintptr(unsafe.Pointer(&name[0])),
		0, regSZ,
		uintptr(unsafe.Pointer(&data[0])),
		uintptr(len(data)*2),
	)
	if ret != 0 {
		return fmt.Errorf("RegSetValueExW failed with code %d", ret)
	}
	return nil
}

// uninstallAutostart removes the Run-key entry added by
// installAutostart. Removing an absent entry is not an error.
func uninstallAutostart() error {
	h, err := openRunKey(false)
	if err != nil {
		return err
	}
	if h == 0 {
		return nil // Run key does not exist; nothing to remove
	}
	defer procRegCloseKey.Call(h)
	name := utf16EncodeZ(runValueKey)
	ret, _, _ := procRegDeleteValueW.Call(h, uintptr(unsafe.Pointer(&name[0])))
	if ret != 0 && ret != errorFileNotFound {
		return fmt.Errorf("RegDeleteValueW failed with code %d", ret)
	}
	return nil
}

// openRunKey opens HKCU\...\CurrentVersion\Run for writing, creating
// it when create is true. When create is false and the key does not
// exist, it returns a zero handle and no error. The caller closes a
// non-zero handle.
func openRunKey(create bool) (uintptr, error) {
	sub := utf16EncodeZ(runKeyPath)
	var h uintptr
	var ret uintptr
	if create {
		ret, _, _ = procRegCreateKeyExW.Call(
			hkeyCurrentUser,
			uintptr(unsafe.Pointer(&sub[0])),
			0, 0, 0, keySetValue, 0,
			uintptr(unsafe.Pointer(&h)), 0,
		)
	} else {
		ret, _, _ = procRegOpenKeyExW.Call(
			hkeyCurrentUser,
			uintptr(unsafe.Pointer(&sub[0])),
			0, keySetValue,
			uintptr(unsafe.Pointer(&h)),
		)
		if ret == errorFileNotFound {
			return 0, nil
		}
	}
	if ret != 0 {
		return 0, fmt.Errorf("opening HKCU Run key failed with code %d", ret)
	}
	return h, nil
}

// notify shows a message box. The agent is built as a GUI-subsystem exe
// (no console window on autostart), so one-shot flag results and fatal
// config errors need this to be visible at all.
func notify(title, message string, isError bool) {
	text := utf16EncodeZ(message)
	caption := utf16EncodeZ(title)
	icon := uintptr(mbIconInformation)
	if isError {
		icon = mbIconError
	}
	procMessageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(&text[0])),
		uintptr(unsafe.Pointer(&caption[0])),
		mbOK|icon,
	)
}

// utf16EncodeZ encodes s as a NUL-terminated UTF-16 string for Win32.
func utf16EncodeZ(s string) []uint16 {
	encoded := utf16.Encode([]rune(s))
	return append(encoded, 0)
}

// decodeUTF16 decodes a UTF-16 buffer up to its first NUL, if any.
func decodeUTF16(buf []uint16) string {
	for i, c := range buf {
		if c == 0 {
			buf = buf[:i]
			break
		}
	}
	return string(utf16.Decode(buf))
}
