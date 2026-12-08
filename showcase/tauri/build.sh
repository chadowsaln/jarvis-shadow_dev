#!/bin/bash
# Syncs the shared web files into dist/, then bundles with the Tauri CLI.
# ./build.sh        release bundle (Roamies.app on macOS, the installer on Windows, .AppImage/.deb/.rpm on Linux)
# ./build.sh dev    debug binary only, faster
set -euo pipefail
cd "$(dirname "$0")"
rm -rf dist && mkdir -p dist
cp ../desktop.html dist/
cp -R ../roamies ../onboarding ../panel dist/
../tauri/sidecar/bundle.sh
# Ship a Node.js runtime with the app, for the target being built (--target <triple>, else this machine).
# Linux uses the system Node.js (>=22): the bundled runtime was removed from tauri.linux.conf.json
# (externalBin) to avoid /usr/bin/node conflicts, so fetching it here would only waste time and
# disk space. macOS and Windows still ship their own.
TARGET=""; prev=""; for a in "$@"; do [ "$prev" = "--target" ] && TARGET="$a"; prev="$a"; done
TRIPLE="${TARGET:-$(rustc -vV | sed -n 's/^host: //p')}"
case "$TRIPLE" in
  *-linux-*) ;;
  *) ../tauri/sidecar/fetch-node.sh ${TARGET:+"$TARGET"} ;;
esac
# Windows helpers: voice (Parakeet speech on the PC) and hands (windows, capture, UI Automation, OCR); macOS
# builds its Swift twins in build.rs. Linux has the voice helper only (the same Rust one as Windows).
# Always optimised: a debug voice build is far too slow at reading speech.
TRIPLE="${TARGET:-$(rustc -vV | sed -n 's/^host: //p')}"
case "$TRIPLE" in
  *-windows-*)
    mkdir -p src-tauri/binaries
    for h in voice hands; do
      cargo build --release --locked --manifest-path "src-tauri/$h-win/Cargo.toml" --target "$TRIPLE"
      cp "src-tauri/$h-win/target/$TRIPLE/release/roamies-$h.exe" "src-tauri/binaries/roamies-$h-$TRIPLE.exe"
    done ;;
  *-linux-*)
    mkdir -p src-tauri/binaries
    cargo build --release --locked --manifest-path src-tauri/voice-win/Cargo.toml --target "$TRIPLE"
    cp "src-tauri/voice-win/target/$TRIPLE/release/roamies-voice" "src-tauri/binaries/roamies-voice-$TRIPLE"
    # Input through the desktop portal (libei): the Wayland path with no root, no uinput and no daemon.
    cargo build --release --locked --manifest-path src-tauri/input-linux/Cargo.toml --target "$TRIPLE"
    cp "src-tauri/input-linux/target/$TRIPLE/release/roamies-input" "src-tauri/binaries/roamies-input-$TRIPLE"
    # Live screen streaming through the same portal (ScreenCast + PipeWire): frames on stdout, in memory only.
    cargo build --release --locked --manifest-path src-tauri/screen-linux/Cargo.toml --target "$TRIPLE"
    cp "src-tauri/screen-linux/target/$TRIPLE/release/roamies-screen" "src-tauri/binaries/roamies-screen-$TRIPLE"
    # Security Guardian: the observer daemon (systemd --user unit) and its minimal privileged broker.
    cargo build --release --locked --manifest-path src-tauri/security-daemon/Cargo.toml --target "$TRIPLE"
    cp "src-tauri/security-daemon/target/$TRIPLE/release/jarvis-securityd" "src-tauri/binaries/jarvis-securityd-$TRIPLE"
    cp "src-tauri/security-daemon/target/$TRIPLE/release/jarvis-sec-broker" "src-tauri/binaries/jarvis-sec-broker-$TRIPLE" ;;
esac
cd src-tauri
# macOS signing: APPLE_SIGNING_IDENTITY if set, else the first Developer ID Application certificate in
# the keychain, else ad-hoc. A stable identity keeps macOS permissions across rebuilds.
if [ "$(uname)" = "Darwin" ] && [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  APPLE_SIGNING_IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)"
  export APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}"
fi
# Linux AppImage (linuxdeploy) compatibility on Fedora/Arch/modern glibc distros:
# skip linuxdeploy's outdated strip, locate lib64/libexec GStreamer dirs, and include ~/.local/bin (patchelf).
if [ "$(uname)" = "Linux" ]; then
  export PATH="$HOME/.local/bin:$PATH"
  export NO_STRIP="${NO_STRIP:-true}"
  if [ -z "${GSTREAMER_PLUGINS_DIR:-}" ] && [ ! -d /usr/lib/gstreamer-1.0 ] && [ -d /usr/lib64/gstreamer-1.0 ]; then
    export GSTREAMER_PLUGINS_DIR="/usr/lib64/gstreamer-1.0"
  fi
  if [ -z "${GSTREAMER_HELPERS_DIR:-}" ] && [ ! -d /usr/lib/gstreamer-1.0 ] && [ -d /usr/libexec/gstreamer-1.0 ]; then
    export GSTREAMER_HELPERS_DIR="/usr/libexec/gstreamer-1.0"
  fi
fi
# ./build.sh release --target <triple> builds for one target (used by the release workflow).
# Release bundles go through the Tauri CLI (`cargo tauri build`). If it is not installed yet, install it once with
# `cargo install tauri-cli --version "^2"` (or add `tauri-cli = "=2.12.5"` under [dev-dependencies] in Cargo.toml).
MODE="${1:-}"; [ $# -gt 0 ] && shift
if [ "$MODE" = "dev" ]; then cargo build; else cargo tauri build ${TAURI_BUNDLES:+--bundles $TAURI_BUNDLES} "$@"; fi
