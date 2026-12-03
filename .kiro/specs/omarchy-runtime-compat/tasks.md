# Implementation Plan

## Overview

Four targeted text/config changes to make the Tauri showcase build and run on Omarchy (Arch Linux) with Hyprland. The workflow follows the exploratory bugfix order: write tests to confirm the bugs exist, write preservation tests to lock down non-buggy behaviour, then apply the fixes and verify.

## Tasks

- [ ] 1. Write bug condition exploration tests
  - **Property 1: Bug Condition** - Omarchy/Arch Runtime Conflicts
  - **CRITICAL**: These tests MUST FAIL on unfixed code — failure confirms each bug exists
  - **DO NOT attempt to fix the tests or the code when they fail**
  - **NOTE**: Tests encode the expected behavior and will validate the fixes when they pass after implementation
  - **GOAL**: Surface counterexamples demonstrating each bug exists
  - **Scoped PBT Approach**: Each property is scoped to the concrete failing case for deterministic reproduction
  - Test 1A — `Cargo.toml` webkit2gtk feature: assert the `features` array for `webkit2gtk` under `[target.'cfg(target_os = "linux")'.dependencies]` contains `"v2_40"` and NOT `"v2_30"` (parse `Cargo.toml` as text; deterministic single-input property)
  - Test 1B — `index.mjs` ydotool hint: assert the ydotool-not-installed hint string in the `--doctor` block of `computer-control/index.mjs` contains `"pacman"` (source scan; deterministic)
  - Test 1C — `screen.mjs` tesseract message: assert the ENOENT error literal in `detectTesseract()` contains `"tesseract-data-ara"` (source scan; deterministic)
  - Test 1D — `linux.rs` DISPLAY warning: assert the `eprintln!` in the DISPLAY-absent Wayland branch of `init()` contains `"XWayland"` or `"exec-once"` (source scan; deterministic)
  - Run tests on UNFIXED code
  - **EXPECTED OUTCOME**: All four assertions FAIL (confirms all four bugs exist)
  - Document which assertion fails and what value was found instead
  - Mark task complete when tests are written, run, and failures are documented
  - _Requirements: 1.1, 2.1, 3.1, 4.1_

- [ ] 2. Write preservation property tests (BEFORE implementing fix)
  - **Property 2: Preservation** - Non-Buggy Paths Unchanged
  - **IMPORTANT**: Follow observation-first methodology — observe existing behaviour on unfixed code first
  - Observe: `Cargo.toml` has `v2_30` as the only webkit2gtk feature string; confirm no other site in the file needs changing
  - Observe: `index.mjs --doctor` ydotool block contains `dnf`; assert the fixed hint will still contain `"dnf"` (Fedora users preserved)
  - Observe: `screen.mjs detectTesseract()` returns `{ ok: true }` when `tesseract --version` exits 0; assert the ENOENT message change does not alter the `ok: true` branch
  - Observe: `linux.rs init()` correctly sets `GDK_BACKEND=x11` when `XDG_SESSION_TYPE=wayland` AND `DISPLAY` is set; assert the `set_var` call remains in the DISPLAY-present branch after any edit
  - Write parametric or property-based tests covering: (a) multi-distro hint strings contain all three package manager commands; (b) `detectTesseract` logic branches unchanged; (c) `linux.rs` DISPLAY-present branch unmodified
  - Verify ALL preservation tests PASS on UNFIXED code before proceeding
  - _Requirements: 1.2, 2.2, 3.2, 4.2_

- [ ] 3. Apply all four compatibility fixes

  - [ ] 3.1 Fix `Cargo.toml`: change webkit2gtk feature from `v2_30` to `v2_40`
    - In `showcase/tauri/src-tauri/Cargo.toml`, under `[target.'cfg(target_os = "linux")'.dependencies]`, change `webkit2gtk = { version = "=2.0.2", features = ["v2_30"] }` to `webkit2gtk = { version = "=2.0.2", features = ["v2_40"] }` (`v2_40` is the newest feature in 2.0.2 — an earlier draft said `v2_42`, which does not exist and fails `cargo check`)
    - _Bug_Condition: `isBugCondition(env)` where `env.has("webkit2gtk-4.1") AND NOT env.has("webkit2gtk-4.0")`_
    - _Expected_Behavior: build succeeds; pkg-config resolves `webkit2gtk-4.1` or `webkitgtk-6.0`_
    - _Preservation: `v2_40` is a superset of `v2_30` in crate 2.0.x, the crate stays pinned at `=2.0.2`, and nothing else in the Linux table moves_
    - _Requirements: 1.1, 1.2_

  - [ ] 3.2 Fix `computer-control/index.mjs`: multi-distro ydotool install hint
    - In `showcase/tauri/sidecar/computer-control/index.mjs`, locate the `--doctor` block that checks `ydotool installed`
    - Replace `'Install ydotool (dnf install ydotool)'` with `'Install ydotool: pacman -S ydotool (Arch/Omarchy) | dnf install ydotool (Fedora) | apt install ydotool (Debian/Ubuntu)'`
    - _Bug_Condition: `isBugCondition(env)` where `env.distro` is Arch-like AND ydotool is absent_
    - _Expected_Behavior: hint includes `"pacman -S ydotool"`_
    - _Preservation: hint still includes `"dnf install ydotool"` and `"apt install ydotool"`_
    - _Requirements: 2.1, 2.2_

  - [ ] 3.3 Fix `screen.mjs`: multi-distro tesseract package names in ENOENT message
    - In `showcase/tauri/sidecar/screen.mjs`, inside `detectTesseract()`, find the return for the ENOENT path (`v.err.code === 'ENOENT'`)
    - Replace the existing reason string with: `'Local OCR (tesseract) is not installed. Install the tesseract package (tesseract on Arch/Omarchy, tesseract-ocr on Debian/Ubuntu/Fedora) and language packs (tesseract-data-ara / tesseract-data-eng on Arch, tesseract-ocr-ara / tesseract-ocr-eng elsewhere) to enable text extraction.'`
    - _Bug_Condition: `isBugCondition(env)` where `env.distro` is Arch-like AND tesseract is absent_
    - _Expected_Behavior: message includes `"tesseract-data-ara"`_
    - _Preservation: `detectTesseract()` return shape unchanged; `ok: true` path and tesseract.js fallback unaffected_
    - _Requirements: 3.1, 3.2_

  - [ ] 3.4 Fix `linux.rs`: actionable Hyprland/DISPLAY-absent warning in `init()`
    - In `showcase/tauri/src-tauri/src/linux.rs`, inside `pub(crate) fn init()`, locate the `else` branch of `if env("DISPLAY").is_some_and(|d| !d.is_empty())`
    - Replace the existing `eprintln!` message with an actionable one, for example: `eprintln!("JARVIS V2 requires XWayland on Wayland (DISPLAY is not set). In Hyprland add 'exec-once = Xwayland' to hyprland.conf, or run: export DISPLAY=:0 before starting JARVIS V2.")`
    - Do not change the surrounding `if`/`else` structure or the `set_var("GDK_BACKEND", "x11")` call in the DISPLAY-present branch
    - _Bug_Condition: `isBugCondition(env)` where `XDG_SESSION_TYPE=wayland` AND `DISPLAY` is unset_
    - _Expected_Behavior: `eprintln!` message is actionable, mentions XWayland and the Hyprland config option_
    - _Preservation: DISPLAY-present branch sets `GDK_BACKEND=x11` unchanged; X11 session path unchanged_
    - _Requirements: 4.1, 4.2_

  - [ ] 3.5 Verify bug condition exploration tests now pass
    - **Property 1: Expected Behavior** - Omarchy/Arch Runtime Conflicts Resolved
    - **IMPORTANT**: Re-run the SAME tests from task 1 — do NOT write new tests
    - The tests from task 1 encode the expected behavior
    - When all four assertions pass, all bugs are confirmed fixed
    - Run bug condition exploration tests from step 1
    - **EXPECTED OUTCOME**: All four assertions PASS (confirms all four bugs are fixed)
    - _Requirements: 1.1, 2.1, 3.1, 4.1_

  - [ ] 3.6 Verify preservation tests still pass
    - **Property 2: Preservation** - Non-Buggy Paths Unchanged
    - **IMPORTANT**: Re-run the SAME tests from task 2 — do NOT write new tests
    - Run preservation property tests from step 2
    - **EXPECTED OUTCOME**: All preservation tests PASS (confirms no regressions)
    - Confirm: Fedora/Debian hints still present; `detectTesseract` logic branches intact; `linux.rs` DISPLAY-present branch still sets `GDK_BACKEND`

- [ ] 4. Checkpoint — Ensure all tests pass
  - Ensure all tests from tasks 1 and 2 pass; ask the user if questions arise
  - Optionally run `cargo check` from `showcase/tauri/src-tauri` to verify `Cargo.toml` is syntactically valid (requires Rust toolchain)

## Notes

- All four changes are single-line or single-string edits; no logic changes are needed.
- The `webkit2gtk` crate 2.0.2 (the version Tauri 2 uses) has feature levels only up to `v2_40`, and every level looks up the `webkit2gtk-4.1` pkg-config module that Arch/Omarchy ships. Tauri 2 itself turns on `v2_40`, so the app was asked for an older API level than its own dependency tree; `v2_40` matches it.
- The doctor script in `index.mjs` does not need distro detection; a combined hint string is sufficient and simpler.
- `linux.rs` task 3.4 changes only the string passed to `eprintln!`; the surrounding control flow is intentionally preserved.
