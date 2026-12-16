# ADR 0001: One Tauri app replaces the native apps

- Status: accepted
- Date: 2026-12-16

## Context

OpenBoard has three native front ends over one Rust core: SwiftUI on macOS, GTK 4 on Linux and WinUI 3 on Windows. Every feature is built three times, and `FEATURE_PARITY.md` exists to track the gaps between them. The fork also needs a browser client for a team server (ADR 0002), which would be a fourth front end.

## Decision

Build one front end as a web single-page app and ship it in two places: inside Tauri 2 on macOS, Windows and Linux, and served by the team server in browsers. Delete `mac/`, `linux/`, `windows/`, the C ABI (`core/src/ffi.rs`) and the UniFFI bindings once the Tauri app reaches parity with the Mac app.

## Alternatives considered

- **GPUI.** Rust native and fast, but it has no browser target, so the team server would still need a separate web app. The framework is also young and changes with Zed's needs.
- **Keep the native apps and add a web app.** Four front ends to keep at parity.
- **Electron.** Same front-end model as Tauri, but ships its own browser engine (more than 100 MB) and makes the Rust core reachable only through Node bindings.

## Consequences

- One UI code base for every platform and the browser.
- The app grows from 3.6 MB to a Tauri bundle, and idle memory rises from about 26 MB to the system web view's footprint.
- The platform-specific look (Liquid Glass, Fluent) goes away in favor of one design.
- The native apps remain the reference for behavior until parity, then leave the tree.

## Conditions for reconsideration

The system web views prove unable to meet the board's drag or Markdown editor behavior on one platform, after a prototype of those two screens.
