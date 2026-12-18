// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

import AppKit
import ApplicationServices
import Foundation

/// macOS observation layer (DESIGN.md sections 4, 5): frontmost app
/// needs no permission, the focused window title needs Accessibility,
/// idle time needs no permission. Without Accessibility the agent
/// still records app-level intervals with empty titles.
enum Platform {
  /// True when Accessibility permission is granted (window titles work).
  static var hasAccessibilityPermission: Bool {
    AXIsProcessTrusted()
  }

  /// Asks macOS to show the Accessibility permission prompt once.
  static func requestAccessibilityPermission() {
    let options =
      [kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary
    AXIsProcessTrustedWithOptions(options)
  }

  /// Reads one foreground sample.
  static func sample(at date: Date) -> Sample {
    let frontmost = NSWorkspace.shared.frontmostApplication
    let appName = frontmost?.localizedName ?? ""
    var title = ""
    if let pid = frontmost?.processIdentifier, hasAccessibilityPermission {
      title = focusedWindowTitle(pid: pid)
    }
    return Sample(
      at: date, app: appName, title: title,
      idleSeconds: idleSeconds(), locked: isScreenLocked())
  }

  /// Seconds since the last keyboard/mouse input (no permission needed).
  private static func idleSeconds() -> TimeInterval {
    CGEventSource.secondsSinceLastEventType(
      .combinedSessionState, eventType: .null)
  }

  /// Lock state from the session dictionary; absent keys mean unlocked.
  private static func isScreenLocked() -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    else { return false }
    if let locked = session["CGSSessionScreenIsLocked"] as? Bool {
      return locked
    }
    return false
  }

  /// Focused window title via the Accessibility API. Returns "" on any
  /// failure (permission revoked, app without a focused window, ...).
  private static func focusedWindowTitle(pid: pid_t) -> String {
    let appElement = AXUIElementCreateApplication(pid)
    var windowRef: CFTypeRef?
    guard
      AXUIElementCopyAttributeValue(
        appElement, kAXFocusedWindowAttribute as CFString, &windowRef)
        == .success,
      let window = windowRef
    else { return "" }
    var titleRef: CFTypeRef?
    // The focused-window attribute is always an AXUIElement, and CF
    // types cannot be checked with `as?`, so the force cast is safe.
    guard
      AXUIElementCopyAttributeValue(
        window as! AXUIElement, kAXTitleAttribute as CFString, &titleRef)
        == .success,
      let title = titleRef as? String
    else { return "" }
    return title
  }
}
