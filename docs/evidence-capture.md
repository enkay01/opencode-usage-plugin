# Capturing UI evidence without interrupting the desktop

This note records how the Nexus Fireworks integration was checked against the live OpenCode desktop app and TUI without moving the user's cursor, stealing focus, or changing their active session. The screenshots, video files, and cross-check JSON files were temporary verification artifacts and were deleted once the change was verified.

## Finding the right window

`CGWindowListCopyWindowInfo` returned the OpenCode window number and bounds. The main window was `id=172` at `(0, 30)` size `1440x790`. The list also contained 30 point tall menu bar strips and windows on secondary displays, so matching `kCGWindowName == "OpenCode"` and a height above 400 filtered those out.

The accessibility API does not return a CGWindowID directly. Binding the private `_AXUIElementGetWindow` symbol and reading `AXWindows` mapped each accessibility window to its CGWindowID so actions could target one specific window.

## Window-only screenshots

`screencapture -l <windowID> -o <path>` captured only the OpenCode window at full resolution, including when another app was in front. The `-o` flag removed the window shadow. It used about 0.15 seconds of CPU per capture and never changed focus or the cursor position.

For video, a small Swift tool bound the deprecated `CGWindowListCreateImage` symbol through `dlsym` and wrote timestamped JPEG frames at 15 frames per second. `ffmpeg` read those timestamps through the concat demuxer with `duration` entries so the MP4 played back in real time. The symbol is marked unavailable at compile time in the macOS 15 and newer SDK, which is why it was looked up with `dlsym` instead of called directly.

## Targeted input without moving the mouse or focus

Buttons and tabs were pressed through accessibility actions rather than mouse clicks. `AXUIElementPerformAction` with `AXPress` ran on elements found by `AXIdentifier`, for example `gou.panel.refresh`, `go-usage-meter:slot:session.header:go-usage-header`, and `side-tab-go-usage-meter-breakdown`. This works on a background window because it does not change the active app or the pointer.

Scrolling used `CGEventPostToPid` with phase-tagged continuous scroll wheel events: `kCGScrollWheelEventScrollPhase` values 1, 2, and 4, plus `kCGScrollWheelEventIsContinuous` set to 1. Scroll events posted to the global session went to whichever app sat under the physical cursor, and `CGEventSetLocation` on scroll events did not route them. Posting directly to the OpenCode process worked without touching the cursor.

The first recording attempt on the active window interfered with the user because they were switching sessions and apps at the same time. The fix was to open a separate OpenCode window through the `File` then `New Window` menu item with `AXPress`, move it to the secondary display with `AXUIElementSetAttributeValue` on `AXPosition` and `AXSize`, and scope every search and press to that window's subtree. That temporary window was closed through its `AXCloseButton` action after capture.

## Isolated TUI capture

The TUI ran in a separate pseudo-terminal using the bundled v2.7.0 `opencode-cli --standalone` binary. The older `opencode` binary on `PATH` was avoided because it tried to downgrade the running v2.7.0 background service and restarted the session.

`pyte` parsed the ANSI output and Pillow drew each cell with the CommitMono font shipped in OpenCode.app. A small byte filter stripped DCS, APC, and OSC sequences before `pyte` saw them, so terminal query responses such as Kitty graphics probes never showed up as stray glyphs.

Input went only to the child process through the PTY master file descriptor. Plugin configuration was passed through `OPENCODE_CLI_CONFIG_CONTENT` using the singular `plugin` key. That avoided editing the user's `cli.json` and exposed the real module loading bug with CommonJS imports under `"type": "module"`.