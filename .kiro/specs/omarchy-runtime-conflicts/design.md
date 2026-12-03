# Omarchy/Arch + Hyprland Runtime Conflicts – Bugfix Design

## Overview

Five bugs arise from a single root pattern: the code was written assuming a Fedora/GNOME
environment (or generic "Linux") and never validated against Arch Linux + Hyprland. The
fixes are targeted and minimal — no new abstractions, no cross-platform refactors — only
the specific gaps between code assumptions and the actual environment are closed.

Bugs 1 and 4 share a single fix (the wrong `webkit2gtk` crate version in `Cargo.toml`).
Bug 2 fixes diagnostic text and a construction-order issue. Bug 3 makes package hints and
language-data checks distro-agnostic. Bug 5 adds distro-aware narrowing to `platformLine()`.

## Glossary

- **Bug_Condition (C)**: Any code path that produces incorrect output or build failure
  specifically because it assumes a Fedora/GNOME environment instead of Arch Linux + Hyprland.
- **Property (P)**: The correct behavior on the actual environment — build succeeds,
  diagnostics are accurate, OCR falls back gracefully, and the platform hint names the right
  package manager.
- **Preservation**: All existing behavior on macOS, Windows, Fedora, Ubuntu, and X11 Linux
  sessions remains identical after the fix.
- **webkit2gtk-4.0 / webkit2gtk-4.1**: The two parallel pkg-config targets for WebKitGTK.
  Tauri 2.x links against `-4.1`; the crate `0.20.x` series exposes it.
- **LibeiBackend**: The `roamies-input` helper that tunnels input through the XDG RemoteDesktop
  portal using `libei`; the correct primary input path on Wayland without root or a daemon.
- **ydotool**: An optional input fallback that requires the `ydotoold` daemon; not installed on
  this environment.
- **selectInputBackend()**: The function in `input-simulation.mjs` that probes available
  backends and returns the best one.
- **backendOrder()**: A pure function in `input-simulation.mjs` that ranks backends by session
  type; already correct — portal first on Wayland.
- **platformLine()**: The function in `platform.mjs` that generates the AI model's platform
  context sentence.

## Bug Details

### Bug Condition

The bugs manifest when the runtime environment is Arch Linux with Hyprland. Each instance
is a code path that either hard-codes a Fedora package manager command, links against a
library that does not exist on Arch, or checks for a capability that is optional as a
hard requirement.

**Formal Specification:**
```
FUNCTION isBugCondition(input)
  INPUT: input — one of {build attempt, --doctor run, ocrImage() call, platformLine() call}
  OUTPUT: boolean

  RETURN (
    (input.type == "build" AND webkit2gtk_4_0_available == false)
    OR
    (input.type == "doctor" AND input.platform == "arch"
        AND hint_contains_dnf_or_debian_packages(input))
    OR
    (input.type == "ocrImage" AND preferred_lang NOT IN installed_langs
        AND call_fails_instead_of_fallback(input))
    OR
    (input.type == "platformLine" AND distro_is_arch(input.distro)
        AND package_hint == "apt, dnf, pacman, zypper")
  )
END FUNCTION
```

### Examples

- **Bug 1/4**: Running `cargo build` on Omarchy fails with
  `Package 'webkit2gtk-4.0' was not found in the pkg-config search path`.
- **Bug 2**: Running `node index.mjs --doctor` on Omarchy prints
  `FAIL: ydotool installed -- Install ydotool (dnf install ydotool)` — wrong package manager,
  and ydotool is not the right tool here anyway.
- **Bug 3**: Running `--doctor` on Omarchy prints
  `FAIL: tesseract ara language data -- Install: dnf install tesseract-langpack-ara` — wrong
  package manager and unnecessary language pack.
- **Bug 5**: The model's platform context says "use apt, dnf, pacman, zypper" on Omarchy
  instead of just "use pacman".

## Expected Behavior

### Preservation Requirements

**Unchanged Behaviors:**

- macOS and Windows builds MUST continue to compile and behave identically.
- Ubuntu/Fedora Linux builds MUST continue to compile with no change to their
  `webkit2gtk-4.0`-based setup (see Fix Implementation for how this is handled).
- `xdotool` MUST remain the preferred backend on X11 sessions.
- `ydotool` MUST continue to work as a fallback when installed and running.
- When `tesseract ara` is installed, it MUST continue to be used for Arabic OCR.
- `backendOrder()` logic MUST remain unchanged.
- The portal screenshot path in `linux.rs` and `screen.mjs` is already correct and MUST NOT
  change.

**Scope:**
All inputs where `isBugCondition` returns `false` — builds on other systems, `--doctor` on
Fedora, `ocrImage()` with `ara` installed, `platformLine()` with unknown distro — MUST
produce exactly the same output as before.

## Hypothesized Root Cause

1. **Crate version pinned to Tauri 1.x ecosystem (Bugs 1 & 4)**: The `webkit2gtk = "=2.0.2"`
   declaration looks like a Tauri v1 leftover. Tauri 2.x ships with its own `webkit2gtk 0.20.x`
   dependency that targets `webkit2gtk-4.1`. The direct `webkit2gtk` dev dependency was
   never updated to match.

2. **Diagnostic hints copy-pasted from Fedora documentation (Bugs 2 & 3)**: The `--doctor`
   check in `index.mjs` and the error text in `screen.mjs` were written against a Fedora
   reference environment. `dnf install …` and `tesseract-langpack-*` are Fedora package names.

3. **YdotoolBackend as the synchronous constructor default (Bug 2)**: `createInputSimulator()`
   returns `new YdotoolBackend()` because there was no synchronous way to pick the right
   backend at construction time. This was fine when ydotool was always present; it silently
   breaks on Wayland systems where ydotool is absent and the portal is the right path.

4. **`ara` treated as required (Bug 3)**: The `--doctor` check hard-codes a `PASS/FAIL` for
   `tesseract ara language data` without considering that the calling environment might need
   only English.

5. **`platformLine()` distro parameter unused for narrowing (Bug 5)**: The `distro` parameter
   was added but only interpolated as a cosmetic label, not used to select the right package
   manager hint.

## Correctness Properties

Property 1: Bug Condition — Build and Runtime Correctness on Omarchy

_For any_ invocation (build, doctor, ocrImage, platformLine) where the bug condition holds
(isBugCondition returns true), the fixed code SHALL produce the correct output for the
Omarchy environment: the Rust build links against `webkit2gtk-4.1`, `--doctor` names `pacman`
and skips optional language-data checks, `ocrImage()` falls back to available languages, and
`platformLine()` names `pacman` for Arch-based distros.

**Validates: Requirements 1.1, 1.2, 2.2, 2.3, 3.1, 3.2, 3.3, 5.1**

Property 2: Preservation — Non-Arch Environments Unchanged

_For any_ invocation where the bug condition does NOT hold (isBugCondition returns false —
i.e., the environment is macOS, Windows, Fedora, Ubuntu, X11 Linux, or any system with
webkit2gtk-4.0, ydotool, and ara tesseract data), the fixed code SHALL produce exactly
the same output as the original code, preserving all existing functionality for those
environments.

**Validates: Requirements 1.3, 2.1, 3.3, 5.2, 5.3**

## Fix Implementation

### Changes Required

**File 1: `showcase/tauri/src-tauri/Cargo.toml`**

**Specific Changes:**

1. **webkit2gtk crate version**: Replace the `webkit2gtk = { version = "=2.0.2", features = ["v2_30"] }` line with:
   ```toml
   webkit2gtk = { version = "=0.20.9", features = ["v2_40"] }
   ```
   Crate `0.20.x` is what Tauri 2.x itself depends on and links against `webkit2gtk-4.1`.
   Feature `v2_40` matches the 2.54.x library that is installed (`webkit2gtk-4.1 2.54.1`
   implements the 2.40 API level). The audio-unlock method (`set_media_playback_requires_user_gesture`)
   is available from API level 2.30 and remains present in 2.40, so `linux.rs` needs no change.

**File 2: `showcase/tauri/sidecar/computer-control/index.mjs`**

**Specific Changes:**

2. **`--doctor` ydotool install hint**: Change the ydotool install remediation from
   `'Install ydotool (dnf install ydotool)'` to a distro-agnostic string:
   `'Install ydotool via your distro\'s package manager (pacman -S ydotool / apt install ydotool / dnf install ydotool), then start the daemon: systemctl --user enable --now ydotoold'`.

3. **`--doctor` ydotool primary vs. optional**: Add a note before the ydotool section
   clarifying that on Wayland the portal/libei path (`roamies-input` helper) is primary and
   ydotool is only needed as a fallback for `ei_text` on older desktops.

4. **`--doctor` tesseract ara check**: Change the `ara` language data check from a hard
   `FAIL` to a soft warning (keep the check, but mark it as optional so exit code is not 1
   for missing `ara` alone):
   ```js
   ok('tesseract ara language data (optional)', ara,
      'Install ara data via your distro\'s package manager if Arabic OCR is needed');
   ```

5. **`--doctor` tesseract install hint**: Change `'Install: dnf install tesseract'` to
   `'Install tesseract via your distro\'s package manager (pacman -S tesseract / apt install tesseract / dnf install tesseract)'`.

**File 3: `showcase/tauri/sidecar/screen.mjs`**

**Specific Changes:**

6. **`detectTesseract()` error message**: Replace the Debian/Ubuntu package names:
   ```
   Install the `tesseract-ocr` package (and language packs like
   `tesseract-ocr-ara`/`tesseract-ocr-eng` for Arabic/English)
   ```
   with distro-agnostic text:
   ```
   Install `tesseract` and the needed language data via your distro's package manager
   (e.g., `pacman -S tesseract tesseract-data-eng` on Arch,
   `apt install tesseract-ocr tesseract-ocr-eng` on Debian/Ubuntu,
   `dnf install tesseract tesseract-langpack-eng` on Fedora)
   ```

**File 4: `showcase/tauri/sidecar/platform.mjs`**

**Specific Changes:**

7. **`platformLine()` distro-aware package manager hint**: Extract a helper that maps the
   `distro` string to a package manager, and use it in the Linux branch:
   ```js
   function pkgManager(distro) {
     const d = String(distro || '').toLowerCase();
     if (/arch|omarch|omarchy|manjaro|endeavour/.test(d)) return 'pacman';
     if (/ubuntu|debian|mint|pop/.test(d)) return 'apt';
     if (/fedora|rhel|centos|rocky|alma/.test(d)) return 'dnf';
     if (/opensuse|suse/.test(d)) return 'zypper';
     return null;
   }
   ```
   Then in `platformLine()` for `platform === 'linux'`:
   - If `pkgManager(distro)` returns a string, use it: `"Software comes from ${pm} or Flatpak…"`.
   - If it returns `null`, keep the existing text: `"Software comes from the distro's own
     package manager (apt, dnf, pacman, zypper) or Flatpak or Snap: check which is there…"`.

**File 5: `showcase/tauri/src-tauri/src/linux.rs`** — No changes required.

The audio-unlock call uses the `webkit2gtk` crate's `WebSettings` struct. The same type and
method name exist in `webkit2gtk 0.20.x` / feature `v2_40`. The Rust code compiles without
modification once the crate version in `Cargo.toml` is corrected.

## Testing Strategy

### Validation Approach

The testing strategy follows a two-phase approach: first, surface counterexamples that
demonstrate the bug on unfixed code, then verify the fix works correctly and preserves
existing behavior.

### Exploratory Bug Condition Checking

**Goal**: Surface counterexamples that demonstrate each bug BEFORE implementing the fix.
Confirm or refute the root cause analysis. If we refute, we will need to re-hypothesize.

**Test Plan**: For the Rust build failure, attempt `cargo build` on Omarchy before the
`Cargo.toml` change to observe the pkg-config error. For the JS bugs, run `--doctor` and
inspect the output for wrong package manager names and incorrect `FAIL` for `ara`. For
`platformLine()`, write a unit test that calls the current function with `distro: 'Omarchy'`
and asserts the output does NOT contain "pacman" (it currently doesn't — that is the bug).

**Test Cases:**

1. **Rust build on Omarchy (Bug 1/4)**: Run `cargo build` before fix — expects
   `Package 'webkit2gtk-4.0' was not found` error. (Will fail on unfixed code.)
2. **--doctor output on Arch (Bug 2/3)**: Run `node index.mjs --doctor` and grep for `dnf` —
   expects no `dnf` references after fix. (Will find `dnf` on unfixed code.)
3. **platformLine distro narrowing (Bug 5)**: Call `platformLine('linux', { distro: 'Omarchy' })`
   and assert result contains `pacman` and does NOT contain `apt, dnf`. (Will fail on
   unfixed code.)
4. **tesseract ara optional (Bug 3)**: Run `--doctor` with only `eng` installed — expects
   exit 0, not exit 1. (Will exit 1 on unfixed code if ara is absent.)

**Expected Counterexamples:**

- pkg-config reports `webkit2gtk-4.0` not found, confirming Bug 1.
- `--doctor` output contains `dnf install ydotool`, confirming Bug 2.
- `--doctor` exits non-zero solely because `ara` is absent, confirming Bug 3.
- `platformLine` output lists all four package managers for Omarchy, confirming Bug 5.

### Fix Checking

**Goal**: Verify that for all inputs where the bug condition holds, the fixed code produces
the expected behavior.

**Pseudocode:**
```
FOR ALL input WHERE isBugCondition(input) DO
  result := fixedCode(input)
  ASSERT expectedBehavior(result)
END FOR
```

### Preservation Checking

**Goal**: Verify that for all inputs where the bug condition does NOT hold, the fixed code
produces the same result as the original code.

**Pseudocode:**
```
FOR ALL input WHERE NOT isBugCondition(input) DO
  ASSERT originalCode(input) = fixedCode(input)
END FOR
```

**Testing Approach**: Property-based testing is recommended for `platformLine()` and
`backendOrder()` preservation because:

- It generates many distro/session combinations automatically.
- It catches edge cases like empty distro strings, mixed-case names, or unknown desktops.
- It provides strong guarantees that the existing behavior for non-Arch platforms is unchanged.

**Test Plan**: Write unit tests for `platformLine()` with Fedora, Ubuntu, and empty distro
inputs to confirm the existing text is preserved. Write a test for `backendOrder()` with
various combinations of flags to confirm the order is unchanged.

**Test Cases:**

1. **platformLine Fedora preservation**: `platformLine('linux', { distro: 'Fedora' })` MUST
   contain `dnf` and produce the same result as the original.
2. **platformLine Ubuntu preservation**: `platformLine('linux', { distro: 'Ubuntu' })` MUST
   contain `apt`.
3. **platformLine empty distro**: `platformLine('linux', { distro: '' })` MUST preserve the
   original "check which is there" fallback text.
4. **backendOrder X11 unchanged**: `backendOrder({ wayland: false, xdotool: true, ... })`
   MUST continue to return xdotool first.
5. **ocrImage ara preserved**: When `ara` is in the available list, `ocrImage()` MUST still
   prefer it over `eng`.

### Unit Tests

- Test `pkgManager()` helper with Arch, Ubuntu, Fedora, openSUSE, and unknown distro strings.
- Test `platformLine()` for all four distro families and the unknown fallback.
- Test that `detectTesseract()` returns a distro-agnostic error message (no `apt`, `dnf`
  package names in the string).
- Test `--doctor` exit code is 0 when only `eng` tesseract data is present.

### Property-Based Tests

- Generate random `distro` strings: for strings matching Arch patterns, verify `platformLine`
  contains `pacman`; for strings matching none, verify it contains the fallback text.
- Generate random `{ wayland, portal, ydotool, xdotool }` flag combinations and verify
  `backendOrder()` output is unchanged from the original function.
- Generate random preferred OCR language lists and available language lists: verify `ocrImage()`
  never crashes and always uses a language that is in the available set.

### Integration Tests

- On Omarchy: `cargo build` completes without pkg-config errors after the `Cargo.toml` fix.
- On Omarchy: `node index.mjs --doctor` exits 0 and contains no `dnf` references.
- On Omarchy: `ocrImage()` with `preferred: ['ara', 'eng']` returns a successful OCR result
  using `eng`.
- On a system with `webkit2gtk-4.0` present (or CI with the old library): verify the build
  still compiles (requires a CI matrix or a Docker container with the older library).
