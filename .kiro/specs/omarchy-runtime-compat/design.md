# Design: Omarchy/Arch + Hyprland Runtime Compatibility Fixes

## Overview

Four targeted fixes that make the Tauri showcase build and run correctly on Omarchy (Arch Linux) with Hyprland (Wayland). No new features are introduced; only incorrect assumptions about the host environment are removed.

## Bug Details

### Bug 1 — `Cargo.toml`: wrong webkit2gtk pkg-config target

**File**: `showcase/tauri/src-tauri/Cargo.toml`

The Linux section specifies `webkit2gtk = { version = "=2.0.2", features = ["v2_30"] }`. The `v2_30` feature selects the `webkit2gtk-4.0` pkg-config name. Arch Linux (and Omarchy) ship only `webkit2gtk-4.1`; `webkit2gtk-4.0` does not exist on these systems. The build fails at the pkg-config link step.

---

### Bug 2 — `computer-control/index.mjs`: Fedora-only ydotool install hint

**File**: `showcase/tauri/sidecar/computer-control/index.mjs`

The `--doctor` diagnostic mode outputs `'Install ydotool (dnf install ydotool)'` unconditionally for the ydotool-not-installed failure path. `dnf` is the Fedora package manager. On Arch/Omarchy the correct command is `pacman -S ydotool`.

---

### Bug 3 — `screen.mjs`: Debian-only tesseract package names in error message

**File**: `showcase/tauri/sidecar/screen.mjs`

When `tesseract --version` returns `ENOENT`, `detectTesseract()` returns a reason string referencing only Debian package names (`tesseract-ocr`, `tesseract-ocr-ara`). On Arch/Omarchy the packages are named `tesseract` and `tesseract-data-ara`; a user reading the error would search for a non-existent package.

---

### Bug 4 — `linux.rs`: vague error when DISPLAY is unset under Hyprland

**File**: `showcase/tauri/src-tauri/src/linux.rs`

In `pub(crate) fn init()`, the branch for a Wayland session without `DISPLAY` set emits a generic `eprintln!` and continues. The message does not tell the user what to do (enable XWayland in Hyprland, or export `DISPLAY=:0`), so the application starts with broken window placement and no useful recovery instructions.

## Hypothesized Root Cause

- **Bug 1**: The webkit2gtk feature level `v2_30` was written when that was current. Crate 2.0.2 (which Tauri 2 depends on) looks up the `webkit2gtk-4.1` pkg-config module at every feature level and tops out at `v2_40`, the level Tauri 2 itself turns on, so the app pinned itself to an older API surface than its own dependency tree.
- **Bug 2 & 3**: The diagnostic strings and error messages were written against a Fedora/Debian environment and never generalised for Arch-based systems.
- **Bug 4**: The error message was written as a note to developers, not as a user-facing recovery guide. Hyprland does not auto-export `DISPLAY` unless XWayland is started explicitly.

## Expected Behavior

- **Bug 1**: After changing `v2_30` → `v2_40`, `cargo check` resolves the `webkit2gtk-4.1` pkg-config module that Arch/Omarchy ships (verified on this Arch machine: `webkit2gtk-4.1` 2.54.1, no `webkit2gtk-4.0`).
- **Bug 2**: The ydotool hint reads: `'Install ydotool: pacman -S ydotool (Arch/Omarchy) | dnf install ydotool (Fedora) | apt install ydotool (Debian/Ubuntu)'`
- **Bug 3**: The ENOENT reason reads: `'Local OCR (tesseract) is not installed. Install the tesseract package (tesseract on Arch/Omarchy, tesseract-ocr on Debian/Ubuntu/Fedora) and language packs (tesseract-data-ara / tesseract-data-eng on Arch, tesseract-ocr-ara / tesseract-ocr-eng elsewhere) to enable text extraction.'`
- **Bug 4**: The `eprintln!` reads: `'JARVIS V2 requires XWayland on Wayland (DISPLAY is not set). In Hyprland add \'exec-once = Xwayland\' to hyprland.conf, or run: export DISPLAY=:0 before starting JARVIS V2.'`

## Fix Implementation

### Fix 1 — Cargo.toml feature flag

**Change**: `features = ["v2_30"]` → `features = ["v2_40"]`  
**Location**: `[target.'cfg(target_os = "linux")'.dependencies]` section of `showcase/tauri/src-tauri/Cargo.toml`

`v2_40` is the newest feature level in `webkit2gtk` / `webkit2gtk-sys` 2.0.2 and the level Tauri 2 turns on; there is no `v2_42` feature, and asking for one fails resolution. It is a superset of `v2_30`, so there is no API regression.

### Fix 2 — ydotool install hint

**Change**: Replace the single-distro hint string in the ydotool `ok()` call inside the `--doctor` block of `showcase/tauri/sidecar/computer-control/index.mjs`.

Before: `'Install ydotool (dnf install ydotool)'`  
After: `'Install ydotool: pacman -S ydotool (Arch/Omarchy) | dnf install ydotool (Fedora) | apt install ydotool (Debian/Ubuntu)'`

### Fix 3 — tesseract ENOENT message

**Change**: Replace the reason string in the `v.err.code === 'ENOENT'` return inside `detectTesseract()` in `showcase/tauri/sidecar/screen.mjs`.

The new string names both Arch and Debian package names for the base package and the language packs.

### Fix 4 — linux.rs DISPLAY-absent warning

**Change**: Replace the string in the `eprintln!` macro call inside the `else` branch of `if env("DISPLAY").is_some_and(|d| !d.is_empty())` within `pub(crate) fn init()` in `showcase/tauri/src-tauri/src/linux.rs`.

The new message names the Hyprland config option (`exec-once = Xwayland`) and the `export DISPLAY=:0` workaround. The surrounding control flow — the `set_var("GDK_BACKEND", "x11")` call in the present-DISPLAY branch and the X11 session path — is not changed.

## Glossary

| Term | Meaning |
|------|---------|
| `webkit2gtk-4.0` | Older pkg-config name for WebKitGTK; available on Debian/Ubuntu and older Fedora |
| `webkit2gtk-4.1` | Current pkg-config name on Arch Linux; maps to `webkitgtk-6.0` upstream |
| `v2_40` | Newest feature level of the `webkit2gtk` crate 2.0.2; Tauri 2 turns it on |
| XWayland | X11 compatibility layer for Wayland compositors, required for GTK X11 backend |
| `exec-once` | Hyprland config directive to run a command at compositor startup |
| ydotool | Linux input simulation daemon using uinput; requires `ydotoold` running |

## Correctness Properties

### Bug Condition

```
isBugCondition_1(env) = env.has("webkit2gtk-4.1") AND NOT env.has("webkit2gtk-4.0")
isBugCondition_2(env) = env.distro in arch-like AND ydotool NOT installed AND user runs --doctor
isBugCondition_3(env) = env.distro in arch-like AND tesseract NOT installed (ENOENT)
isBugCondition_4(env) = env.XDG_SESSION_TYPE == "wayland" AND env.DISPLAY is unset
```

### Property 1: Bug Condition — webkit2gtk feature flag selects wrong pkg-config target

For all Arch-like environments where only `webkit2gtk-4.1` exists: `Cargo.toml` must contain `features = ["v2_40"]` and must NOT contain `features = ["v2_30"]`. The same applies to distro-specific hint strings: Arch users must see `pacman` commands, and tesseract ENOENT messages must include Arch package names.

**Validates: Requirements 1.1, 2.1, 3.1, 4.1**

### Property 2: Preservation — existing build environments not regressed

For all environments where `webkit2gtk-4.0` is present, the build succeeds. For all Fedora/Debian users, the ydotool hint still contains `dnf` and `apt` commands. For all environments where tesseract is installed, `detectTesseract()` still returns `{ ok: true }`. For all Wayland sessions where `DISPLAY` is set, `GDK_BACKEND` is still set to `x11`.

**Validates: Requirements 1.2, 2.2, 3.2, 4.2**

## Testing Strategy

Each fix is a source-level string or token change. The test strategy uses source scans (reading the file as text and asserting specific strings are present or absent) as deterministic property-based tests:

1. **Bug Condition tests** (Property 1): scan each file for the buggy string; assert it is absent after fix.
2. **Preservation tests** (Property 2): scan for strings that must remain (Fedora hint, `ok: true` branch, `set_var` call); assert they are still present after fix.
3. **Build verification** (optional): run `cargo check` in `showcase/tauri/src-tauri` to confirm the Cargo.toml change is syntactically valid and resolves correctly.
