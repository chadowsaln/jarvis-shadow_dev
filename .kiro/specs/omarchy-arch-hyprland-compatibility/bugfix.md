# Bugfix Requirements Document

## Introduction

The codebase contains several hardcoded assumptions about Fedora/GNOME environments that break on Omarchy (Arch Linux) with the Hyprland Wayland compositor. The failures span the Rust build system (wrong WebKitGTK API version), the Node.js diagnostic tool (Fedora-only package names), error messages that omit the Hyprland portal backend, and setup documentation that only describes GNOME's keyboard-shortcut UI. On this platform the app fails to compile, displays misleading remediation instructions, and silently drops users who follow the guidance given.

## Bug Analysis

### Current Behavior (Defect)

1.1 WHEN building on a system that provides only `webkit2gtk-4.1` (Arch Linux) THEN the build fails because `Cargo.toml` pins `webkit2gtk = "=2.0.2"` which requires the `webkit2gtk-4.0` pkg-config target that is absent on Arch.

1.2 WHEN `tauri-cli` is not installed as a system binary THEN `cargo tauri build` fails with "command not found" because `tauri-cli` is absent from `Cargo.toml` dev-dependencies and no installation guidance exists.

1.3 WHEN `--doctor` runs and `ydotool` is not installed THEN the system displays `Install ydotool (dnf install ydotool)`, a Fedora-specific package manager command that does not work on Arch Linux.

1.4 WHEN `--doctor` runs and `tesseract` is not installed THEN the system displays `Install: dnf install tesseract`, a Fedora-specific command that does not work on Arch Linux.

1.5 WHEN `--doctor` runs and the `eng` Tesseract language pack is missing THEN the system displays `Install: dnf install tesseract-langpack-eng`, the Fedora package name, instead of the Arch package `tesseract-data-eng`.

1.6 WHEN `--doctor` runs and the `ara` Tesseract language pack is missing THEN the system displays `Install: dnf install tesseract-langpack-ara`, the Fedora package name, instead of the Arch package `tesseract-data-ara`.

1.7 WHEN `screen.mjs` reports that Tesseract is not installed THEN the error message references `tesseract-ocr-ara` and `tesseract-ocr-eng` (Debian/Ubuntu package names) rather than `tesseract-data-ara` and `tesseract-data-eng` (Arch package names).

1.8 WHEN the XDG Screenshot portal is unavailable and `portal_screenshot` returns an error THEN the error message in `linux.rs` names only `xdg-desktop-portal-gnome`, `-kde`, and `-wlr` as remediation options, omitting `xdg-desktop-portal-hyprland`, which is the correct backend for Hyprland.

1.9 WHEN the app is running on a Wayland session under Hyprland and global hotkeys are disabled THEN `platform.mjs` instructs the user to bind keys in "the desktop's keyboard settings", a description that applies to GNOME's Settings UI and does not tell Hyprland users where or how to add key bindings.

1.10 WHEN `--doctor` prints its Wayland note THEN it references "GNOME" explicitly as the only desktop that may show a permission prompt for global input, excluding Hyprland users from understanding portal permission behavior on their system.

### Expected Behavior (Correct)

2.1 WHEN building on a system that provides only `webkit2gtk-4.1` THEN the build SHALL succeed because `Cargo.toml` references a `webkit2gtk` crate version compatible with the `webkit2gtk-4.1` pkg-config target (crate version `2.4.x` or higher).

2.2 WHEN `tauri-cli` is not installed as a system binary THEN the build documentation or `Cargo.toml` SHALL provide explicit guidance for installing `tauri-cli` (e.g., as a `[dev-dependencies]` entry or via a documented `cargo install tauri-cli` step) so the build succeeds.

2.3 WHEN `--doctor` runs on Arch Linux and `ydotool` is not installed THEN the system SHALL display `pacman -S ydotool` as the install command.

2.4 WHEN `--doctor` runs on Arch Linux and `tesseract` is not installed THEN the system SHALL display `pacman -S tesseract` as the install command.

2.5 WHEN `--doctor` runs on Arch Linux and the `eng` Tesseract language pack is missing THEN the system SHALL display `pacman -S tesseract-data-eng` as the install command.

2.6 WHEN `--doctor` runs on Arch Linux and the `ara` Tesseract language pack is missing THEN the system SHALL display `pacman -S tesseract-data-ara` as the install command.

2.7 WHEN `screen.mjs` reports that Tesseract is not installed on Arch Linux THEN the error message SHALL reference `tesseract-data-ara` and `tesseract-data-eng` as the correct Arch package names.

2.8 WHEN the XDG Screenshot portal is unavailable THEN the error message in `linux.rs` SHALL list `xdg-desktop-portal-hyprland` alongside `xdg-desktop-portal-gnome`, `-kde`, and `-wlr` as a valid backend option.

2.9 WHEN the app is running on a Wayland session under Hyprland and global hotkeys are disabled THEN `platform.mjs` SHALL provide Hyprland-specific guidance explaining that key bindings are added to `~/.config/hypr/hyprland.conf`, not through a graphical settings panel.

2.10 WHEN `--doctor` prints its Wayland note THEN the note SHALL refer to Wayland compositors generally (or list Hyprland alongside GNOME) so that Hyprland users understand the portal permission behavior applies to them too.

### Unchanged Behavior (Regression Prevention)

3.1 WHEN building on a system that provides `webkit2gtk-4.0` (Fedora, Ubuntu with the old GTK backend) THEN the build SHALL CONTINUE TO succeed without changes to the build commands.

3.2 WHEN `tauri-cli` is already installed THEN the build process SHALL CONTINUE TO work as before.

3.3 WHEN `--doctor` runs on Fedora and packages are missing THEN the system SHALL CONTINUE TO display `dnf install` commands for Fedora users.

3.4 WHEN `--doctor` runs on Debian/Ubuntu and packages are missing THEN the system SHALL CONTINUE TO display `apt install` or the equivalent guidance for those distributions.

3.5 WHEN `screen.mjs` runs on Debian/Ubuntu THEN the error messages SHALL CONTINUE TO reference `tesseract-ocr-ara` and `tesseract-ocr-eng` as the correct package names for that platform.

3.6 WHEN the XDG Screenshot portal is unavailable on GNOME or KDE THEN the error message SHALL CONTINUE TO name `xdg-desktop-portal-gnome` and `xdg-desktop-portal-kde` as remediation options.

3.7 WHEN the app is running under GNOME on Wayland and global hotkeys are disabled THEN `platform.mjs` SHALL CONTINUE TO describe GNOME's keyboard-settings UI as the place to bind keys.

3.8 WHEN the app is running on X11 (any distribution) THEN global hotkey behavior, session detection, overlay placement, and all diagnostic output SHALL CONTINUE TO work as before.

3.9 WHEN the app is running on macOS or Windows THEN all platform-specific behavior and messages SHALL CONTINUE TO be unaffected by these Linux-only changes.

3.10 WHEN `libei` is available and the RemoteDesktop portal provides `ei_text` input capability THEN the input simulation path through `libei` SHALL CONTINUE TO work as before, unaffected by changes to ydotool install hints.
