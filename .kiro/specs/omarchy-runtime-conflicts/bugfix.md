# Omarchy/Arch + Hyprland Runtime Conflicts – Bugfix Requirements

## Introduction

The codebase was developed with assumptions about package availability that do not match the
actual Omarchy/Arch + Hyprland environment. Five files contain hard-coded or assumed
dependencies that are either unavailable, the wrong version, or replaced by a Wayland-native
equivalent in this environment. The fix must make the code work correctly on this specific
environment while keeping existing behavior unchanged on other systems.

**Environment Under Fix:**

- OS: Omarchy (Arch Linux, `ID_LIKE=arch`), kernel 7.2.15-4-omarchy
- Desktop: Hyprland (Wayland compositor)
- Node.js: v26.14.0 | Rust: 1.100.1
- `webkit2gtk-4.1`: 2.54.1 installed; `webkit2gtk-4.0` NOT available
- `tauri-cli`: NOT installed
- `ydotool`: NOT installed; `libei`: 1.6.0 installed
- `tesseract`: 5.5.3, `eng` + `osd` only; `ara` NOT installed
- `xdg-desktop-portal-hyprland`: 1.4.1

## Bug Analysis

### Current Behavior (Defect)

**Bug 1 — webkit2gtk version mismatch (`Cargo.toml`)**

`showcase/tauri/src-tauri/Cargo.toml` declares:

```toml
webkit2gtk = { version = "=2.0.2", features = ["v2_30"] }
```

This crate wraps the system `webkit2gtk-4.0` C library. That library is not installed on
Omarchy; only `webkit2gtk-4.1` (version 2.54.1) is present. The build fails at the
pkg-config link step because `webkit2gtk-4.0.pc` does not exist.

**Bug 2 — Input backend selection and diagnostics (`input-simulation.mjs`, `index.mjs`, `libei-backend.mjs`)**

On a Wayland session `backendOrder()` returns `['portal', 'ydotool', 'xdotool']`, which is
correct. However:

- The `--doctor` check in `index.mjs` says `Install ydotool (dnf install ydotool)`, which is
  a Fedora/RHEL command, incorrect for Arch Linux.
- The fallback message in `libei-backend.mjs` says `install ydotool` without indicating that
  the portal path (`roamies-input` + `libei`) is the correct primary Wayland path.
- `createInputSimulator()` always returns a `YdotoolBackend` synchronously; this is the
  initial value of `this.input` in `ComputerControlServiceImpl`, and ydotool is not installed
  on this environment.

**Bug 3 — OCR language hints reference wrong packages (`screen.mjs`, `index.mjs`)**

- `detectTesseract()` names Debian/Ubuntu package names (`tesseract-ocr`, `tesseract-ocr-ara`)
  which are wrong for Arch Linux (`tesseract`, `tesseract-data-ara`, `tesseract-data-eng`).
- The `--doctor` check says `dnf install tesseract` and `dnf install tesseract-langpack-ara`,
  both wrong for Arch Linux.
- `--doctor` marks `tesseract ara language data` as a hard failure even when only `eng` is
  needed.

**Bug 4 — webkit2gtk audio-unlock workaround targets wrong API (`Cargo.toml`, `linux.rs`)**

The `webkit2gtk` crate `2.0.2` with feature `v2_30` targets `webkit2gtk-4.0`'s API. On Arch
with only `webkit2gtk-4.1`, `pkg-config --libs webkit2gtk-4.0` returns nothing and the crate
fails to link. The audio-unlock API used in `linux.rs` exists identically in `webkit2gtk-4.1`;
only the crate version and feature flag need updating.

**Bug 5 — `platformLine()` does not narrow package-manager hint for known distros (`platform.mjs`)**

`platformLine()` always lists "apt, dnf, pacman, zypper" and tells the model to "check which
is there". On Omarchy (`ID_LIKE=arch`), the distro is known and should narrow the hint to
`pacman` only.

### Expected Behavior (Correct)

**Bug 1 & 4:**

The `webkit2gtk` dependency in `Cargo.toml` MUST reference a crate version that links against
`webkit2gtk-4.1` on Linux. The correct crate series for Tauri 2.x on `webkit2gtk-4.1` is
`webkit2gtk = { version = "=0.20.9", features = ["v2_40"] }`. This provides the
`WebSettings` API needed for the audio-unlock workaround, and the build MUST succeed on
Omarchy without `webkit2gtk-4.0` being present.

**Bug 2:**

On a Wayland session with `xdg-desktop-portal-hyprland` and `libei` present, the portal
backend (`LibeiBackend`) MUST be the first backend probed and selected when `probe()` succeeds.
Package-manager installation hints in diagnostics and error messages MUST be distro-agnostic
OR MUST correctly identify Arch Linux and name `pacman`. `ComputerControlServiceImpl` MUST NOT
depend on `ydotool` being installed as the initial input backend.

**Bug 3:**

`detectTesseract()` error messages and `--doctor` hints for tesseract MUST use distro-agnostic
package names, or detect the package manager and use the correct package names. The `--doctor`
check MUST treat `ara` language data as optional, not as a hard failure. `ocrImage()` MUST
skip preferred languages that are not installed and use whatever is available.

**Bug 5:**

When the `distro` value passed to `platformLine()` identifies an Arch-based system, the prompt
line MUST name `pacman` as the primary package manager. The same narrowing MUST apply for
Debian/Ubuntu (`apt`), Fedora/RHEL (`dnf`), and openSUSE (`zypper`). When the distro is
unknown the existing fallback text MUST be preserved.

### Unchanged Behavior (Regression Prevention)

- All functionality on macOS and Windows MUST remain unchanged.
- Behavior on other Linux distros (Fedora, Ubuntu, Debian, openSUSE) MUST remain unchanged.
- On X11 Linux sessions, `xdotool` MUST continue to be the preferred input backend.
- When `ydotool` is installed and `ydotoold` is running, it MUST continue to work as a fallback.
- When `tesseract ara` is installed, Arabic OCR MUST continue to be preferred over `eng`.
- The portal screenshot path in `linux.rs` and `screen.mjs` MUST remain unchanged.
- The AT-SPI and D-Bus integration code MUST remain unchanged.
- The `backendOrder()` logic for selecting portal > ydotool > xdotool on Wayland MUST remain.

## Acceptance Criteria

### Bug 1 & 4: webkit2gtk Version

1. **1.1** The `webkit2gtk` crate version in `Cargo.toml` MUST link against `webkit2gtk-4.1`
   (not `webkit2gtk-4.0`) on Linux.
2. **1.2** The declared feature set MUST correspond to the system library version 2.54.1
   (WebKit2GTK 2.40 API level).
3. **1.3** The change MUST NOT break compilation on systems that also have `webkit2gtk-4.1`
   as supplied by Tauri 2.x's dependency chain.
4. **1.4** The audio-unlock functionality in `linux.rs` MUST continue to compile and work
   with the updated crate version.

### Bug 2: Input Backend and Diagnostics

5. **2.1** `selectInputBackend()` on a Wayland session with `xdg-desktop-portal-hyprland` and
   `libei` MUST return a `LibeiBackend` instance when `probe()` succeeds.
6. **2.2** Package-manager hints in `--doctor` output and error messages MUST NOT name `dnf`
   as the only option; they MUST be distro-agnostic or conditionally correct.
7. **2.3** `--doctor` output MUST clearly indicate that `roamies-input` + libei is the primary
   Wayland input path and ydotool is optional.
8. **2.4** `ComputerControlServiceImpl.initialize()` MUST complete selection of the actual
   input backend before any input action is dispatched.

### Bug 3: OCR Language Hints

9. **3.1** `detectTesseract()` error message MUST NOT reference Debian/Ubuntu or Fedora/RHEL
   package names; it MUST use distro-agnostic phrasing.
10. **3.2** `--doctor` MUST NOT hard-fail on missing `ara` language data when the user only
    needs English.
11. **3.3** `ocrImage()` MUST silently skip unavailable preferred languages and fall back to
    whatever is installed.

### Bug 5: platformLine Distro Detection

12. **5.1** `platformLine('linux', { distro: 'Omarchy' })` MUST produce a hint naming `pacman`.
13. **5.2** `platformLine('linux', { distro: 'Ubuntu' })` MUST produce a hint naming `apt`.
14. **5.3** `platformLine('linux', { distro: '' })` MUST preserve the existing fallback hint.
