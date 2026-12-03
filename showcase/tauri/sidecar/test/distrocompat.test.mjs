// Omarchy/Arch + Hyprland runtime compatibility: distro-correct hints and XWayland guidance.
// Source-scan properties from .kiro/specs/omarchy-runtime-compat (tasks 1 and 2).
// Run: node test/distrocompat.test.mjs (also part of `npm test`)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectTesseract } from '../screen.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sidecar = path.resolve(here, '..');
const tauri = path.resolve(sidecar, '..');
const read = (rel) => fs.readFileSync(path.join(tauri, rel), 'utf8');

const cargo = read('src-tauri/Cargo.toml');
const doctor = read('sidecar/computer-control/index.mjs');
const screen = read('sidecar/screen.mjs');
const linuxRs = read('src-tauri/src/linux.rs');

// The Linux dependency table and the `--doctor` diagnostics block, as text.
const linuxDeps = cargo.slice(cargo.indexOf("[target.'cfg(target_os = \"linux\")'.dependencies]"))
  .split('\n[')[0];
const doctorBlock = doctor.slice(doctor.indexOf("process.argv.includes('--doctor')"));
const detectTesseractSrc = screen.slice(screen.indexOf('export async function detectTesseract'))
  .split('export async function tesseractLanguages')[0];
const initSrc = linuxRs.slice(linuxRs.indexOf('pub(crate) fn init()'))
  .split('\nfn trace()')[0];

// --- Property 1: Bug condition — Arch/Omarchy is served correctly ---

// The webkit2gtk crate 2.0.2 looks up pkg-config module `webkit2gtk-4.1` (all Arch/Omarchy has) and its
// newest feature level is v2_40, the one Tauri 2 itself turns on. There is no v2_42 feature in 2.0.2.
{
  const line = linuxDeps.split('\n').find((l) => l.trimStart().startsWith('webkit2gtk'));
  assert.ok(line, 'Cargo.toml still lists webkit2gtk under the Linux dependencies');
  const features = (/(features\s*=\s*\[([^\]]*)\])/.exec(line) || [])[2] || '';
  assert.match(features, /"v2_40"/, `webkit2gtk features must include v2_40, got: ${features || '(none)'}`);
  assert.doesNotMatch(features, /"v2_30"/, `webkit2gtk features must not be held back at v2_30, got: ${features}`);
}

// Arch/Omarchy installs ydotool with pacman, so the doctor hint must not be Fedora-only.
{
  const hint = doctorBlock.split('\n').find((l) => l.includes("'ydotool installed"));
  assert.ok(hint, 'the --doctor block still checks for ydotool');
  assert.match(doctorBlock, /pacman -S/,
    'the --doctor install hints must offer pacman (Arch/Omarchy)');
  assert.match(hint, /pkg\('ydotool'\)/,
    'the ydotool hint must come from the distro-aware package hint');
}

// Arch names the OCR language packs tesseract-data-ara / tesseract-data-eng.
{
  const enoent = detectTesseractSrc.split('ok: true')[0];
  assert.match(enoent, /tesseract-data-ara/,
    'the tesseract ENOENT reason must name the Arch package tesseract-data-ara');
  assert.match(enoent, /tesseract-data-eng/,
    'the tesseract ENOENT reason must name the Arch package tesseract-data-eng');
}

// Hyprland does not start XWayland unless told to; the warning must say how.
{
  assert.match(initSrc, /XWayland/, 'the DISPLAY-absent Wayland warning must mention XWayland');
  assert.match(initSrc, /exec-once/, 'the warning must name the Hyprland exec-once option');
  assert.match(initSrc, /DISPLAY=:0/, 'the warning must offer the DISPLAY=:0 workaround');
}

// Hyprland ships xdg-desktop-portal-hyprland; the no-screenshot-portal error must name it (bug 1.8).
{
  assert.match(linuxRs, /xdg-desktop-portal-hyprland/,
    'the no-screenshot-portal error must name xdg-desktop-portal-hyprland');
}

// The --doctor global-input note must speak to Wayland compositors generally, not GNOME alone (bug 1.10).
{
  const waylandNote = doctorBlock.split('\n').find((l) => l.includes('Global input'));
  assert.ok(waylandNote, 'the --doctor block still prints a global-input note');
  assert.match(waylandNote, /Hyprland/,
    'the global-input note must include Hyprland, not GNOME alone');
  assert.doesNotMatch(waylandNote, /GNOME may show/,
    'the note must not single out GNOME as the only compositor that prompts');
}

// --- Property 2: Preservation — Fedora/Debian and the working branches unchanged ---

// Fedora and Debian users keep their package manager commands.
{
  assert.match(doctorBlock, /dnf install/, 'the --doctor hints still offer dnf (Fedora)');
  assert.match(doctorBlock, /apt install/, 'the --doctor hints still offer apt (Debian/Ubuntu)');
  assert.match(doctorBlock, /tesseract-langpack-ara/, 'Fedora tesseract language packs still named');
  assert.match(doctorBlock, /tesseract-ocr-ara/, 'Debian tesseract language packs still named');
}

// detectTesseract() keeps its contract and the retry-free ok branch.
{
  assert.match(detectTesseractSrc, /\{ ok: true, version:/, 'the ok: true branch is intact');
  assert.match(detectTesseractSrc, /Linux only/, 'the non-Linux branch is intact');
  const det = await detectTesseract();
  assert.equal(typeof det.ok, 'boolean');
  if (det.ok) assert.equal(typeof det.version, 'string');
  else assert.match(String(det.reason || ''), /tesseract/i);
}

// The DISPLAY-present branch still pins GTK to X11, and the X11 session path is untouched.
{
  assert.match(initSrc, /if env\("DISPLAY"\)\.is_some_and\(\|d\| !d\.is_empty\(\)\)/,
    'the DISPLAY-present guard is unchanged');
  assert.match(initSrc, /set_var\("GDK_BACKEND", "x11"\)/,
    'the DISPLAY-present branch still sets GDK_BACKEND=x11');
  assert.match(initSrc, /if s == Session::Wayland/, 'the X11 session path still skips the Wayland block');
}

// The Linux table keeps its other dependencies and the exact crate version.
{
  assert.match(linuxDeps, /^gtk = "=0\.18\.2"/m, 'gtk stays pinned');
  assert.match(linuxDeps, /^x11rb = "=0\.13\.2"/m, 'x11rb stays pinned');
  assert.match(linuxDeps, /^zbus = "=5\.19\.0"/m, 'zbus stays pinned');
  assert.match(linuxDeps, /webkit2gtk = \{ version = "=2\.0\.2"/,
    'webkit2gtk stays on the version Tauri uses');
}

console.log('distrocompat: ok');
