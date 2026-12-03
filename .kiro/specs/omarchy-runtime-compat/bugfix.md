# Bug Report: Runtime Environment Conflicts on Omarchy/Arch + Hyprland

## Introduction

This bugfix addresses four compatibility issues that prevent the Tauri showcase from building and running on Omarchy (Arch Linux) with Hyprland (Wayland). The issues span a Cargo dependency version mismatch, Fedora-only package manager hints in diagnostics, Debian-only tesseract package names in error messages, and a vague error message when XWayland is absent under Hyprland.

**Environment**:
- OS: Omarchy (Arch Linux, `ID_LIKE=arch`)
- Desktop: Hyprland (Wayland)
- WebKitGTK: `webkit2gtk-4.1` only (no `webkit2gtk-4.0`)
- ydotool: not installed
- tesseract: installed but without the `ara` language pack
- tauri-cli: not installed

**Affected files**:
- `showcase/tauri/src-tauri/Cargo.toml`
- `showcase/tauri/sidecar/computer-control/index.mjs`
- `showcase/tauri/sidecar/screen.mjs`
- `showcase/tauri/src-tauri/src/linux.rs`

## Bug Analysis

### Current Behavior (Defect)

**Bug 1 — `Cargo.toml`: wrong webkit2gtk pkg-config target**

The Linux dependency specifies `webkit2gtk = { version = "=2.0.2", features = ["v2_30"] }`. The `v2_30` feature selects the `webkit2gtk-4.0` pkg-config target. On Arch/Omarchy, only `webkit2gtk-4.1` is packaged; `webkit2gtk-4.0` does not exist. `cargo build` fails with "Package webkit2gtk-4.0 not found".

Trigger: any `cargo build` / `tauri build` on a system that ships only `webkit2gtk-4.1`.

**Bug 2 — `computer-control/index.mjs`: Fedora-only ydotool install hint**

The `--doctor` CLI mode outputs `'Install ydotool (dnf install ydotool)'` unconditionally. On Arch/Omarchy the correct command is `pacman -S ydotool`.

Trigger: `node computer-control/index.mjs --doctor` on Arch when ydotool is absent.

**Bug 3 — `screen.mjs`: Debian-only tesseract package names in error message**

When tesseract is not installed (`ENOENT` on `tesseract --version`), `detectTesseract()` returns a reason string referencing only Debian package names (`tesseract-ocr`, `tesseract-ocr-ara`). On Arch the packages are `tesseract` and `tesseract-data-ara`.

Trigger: `detectTesseract()` call on Arch when tesseract is absent.

**Bug 4 — `linux.rs`: vague error when DISPLAY is unset under Hyprland**

In `init()`, the branch handling a Wayland session without `DISPLAY` set only emits a generic `eprintln!` and continues. The message does not tell the user what to do (enable XWayland in Hyprland, or export `DISPLAY=:0`), so the application starts with broken window placement.

Trigger: Hyprland sessions where `DISPLAY` is not automatically exported (no auto-XWayland export).

### Expected Behavior (Correct)

- **Bug 1**: Raising the feature to `v2_40` (the newest level in crate 2.0.2) matches what Tauri 2 asks for; the crate resolves the `webkit2gtk-4.1` module that Arch/Omarchy ships, so the build succeeds there.
- **Bug 2**: The ydotool install hint includes `pacman -S ydotool (Arch/Omarchy) | dnf install ydotool (Fedora) | apt install ydotool (Debian/Ubuntu)`.
- **Bug 3**: The ENOENT error message includes both Arch names (`tesseract`, `tesseract-data-ara`) and Debian names (`tesseract-ocr`, `tesseract-ocr-ara`).
- **Bug 4**: The `eprintln!` in the DISPLAY-absent Wayland branch is actionable: it names the Hyprland config option (`exec-once = Xwayland`) and the `export DISPLAY=:0` workaround.

### Unchanged Behavior (Regression Prevention)

- **Bug 1**: Nothing else in the Linux dependency table changes: `webkit2gtk` stays pinned at `=2.0.2`, `v2_40` is a superset of `v2_30`, and `gtk`, `x11rb` and `zbus` keep their versions.
- **Bug 2**: Fedora and Debian/Ubuntu users still see their distro's package manager command in the hint.
- **Bug 3**: `detectTesseract()` return shape is unchanged. The `ok: true` path, the caching behaviour, and the `tesseract.js` fallback in `ocrImage` are untouched.
- **Bug 4**: The DISPLAY-present Wayland branch continues to set `GDK_BACKEND=x11`. The X11 session path is unmodified.

## Requirements

### 1. Cargo.toml webkit2gtk feature flag

- 1.1 The webkit2gtk crate feature must compile on systems that have only `webkit2gtk-4.1` (Arch, Fedora 40+, Ubuntu 24.04+).
- 1.2 The fix must not break builds on systems that still have `webkit2gtk-4.0` (older Debian/Ubuntu).

### 2. Distro-aware remediation messages

- 2.1 Install hints for ydotool in `index.mjs --doctor` must include Arch (`pacman -S ydotool`) alongside Fedora (`dnf install ydotool`).
- 2.2 The fix must not remove useful information for Fedora/Debian users.

### 3. Tesseract package name in error message

- 3.1 The not-installed error in `screen.mjs` must mention Arch package names (`tesseract`, `tesseract-data-ara`) in addition to Debian names.
- 3.2 The fix must not break the existing graceful fallback to `tesseract.js` when native tesseract is absent.

### 4. Hyprland / missing DISPLAY warning in linux.rs

- 4.1 When running on a Wayland session without `DISPLAY` set, the application must emit an actionable error message telling the user to enable XWayland.
- 4.2 The session must still be detected as `Wayland` correctly.
