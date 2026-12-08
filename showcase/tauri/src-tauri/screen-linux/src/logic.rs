// Every piece here is used by the Linux `serve` loop; the crate also builds on macOS and Windows
// (where only `probe` and `clear-token` answer), so the unused ones there must not warn.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

//! The parts of the screen helper that never touch a desktop: what a JSON line means, where a
//! JPEG ends in a pipe of concatenated JPEGs, and which frame is worth sending. No D-Bus, no
//! PipeWire and no gst-launch here, so `cargo test` runs all of it on any platform.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// A frame larger than this without an end-of-image marker is a broken stream, not a picture.
pub const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;

/// The tiny luma thumbnail a frame is compared through: 32 × 18 = 576 bytes.
pub const THUMB_W: usize = 32;
pub const THUMB_H: usize = 18;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ------------------------------------------------------------------ config

#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    pub fps: f32,
    pub max_width: u32,
    pub max_height: u32,
    pub quality: u8,
    pub diff_threshold: f32,
    pub heartbeat_ms: u64,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            fps: 1.0,
            max_width: 1280,
            max_height: 720,
            quality: 65,
            diff_threshold: 0.015,
            heartbeat_ms: 8000,
        }
    }
}

impl Config {
    /// The shortest gap between two sent frames: never faster than two a second, never slower
    /// than one every ten seconds, whatever fps the caller asks for.
    pub fn min_interval_ms(&self) -> u64 {
        let interval = (1000.0 / self.fps.max(0.1)).round() as u64;
        interval.clamp(500, 10_000)
    }

    /// What `gst-launch-1.0` keeps at most, as an integer rate.
    pub fn gst_rate(&self) -> u32 {
        (self.fps.ceil() as u32).clamp(1, 5)
    }
}

// ------------------------------------------------------------------ commands

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Monitor,
    Window,
    MonitorOrWindow,
}

/// Whether Live Screen shares all monitors together (`All`) or a single screen/window (`Single`).
/// On a single-monitor computer both modes stream that one screen directly without compositing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ScreenMode {
    #[default]
    All,
    Single,
}

impl ScreenMode {
    pub fn as_str(self) -> &'static str {
        match self {
            ScreenMode::All => "all",
            ScreenMode::Single => "single",
        }
    }

    pub fn allows_multiple(self) -> bool {
        matches!(self, ScreenMode::All)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    Start { config: Config, source: Source, screen_mode: ScreenMode },
    Pause,
    Resume,
    ForceFrame,
    SetConfig { fps: Option<f32>, diff_threshold: Option<f32>, heartbeat_ms: Option<u64> },
    Ping,
    Stop,
}

/// A number from a command line, clamped into `min..=max`. A missing key keeps `default`.
fn number_in(value: &Value, key: &str, default: f64, min: f64, max: f64) -> Result<f64, String> {
    match value.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(raw) => raw
            .as_f64()
            .filter(|n| n.is_finite())
            .map(|n| n.clamp(min, max))
            .ok_or_else(|| format!("\"{key}\" must be a number")),
    }
}

fn start_config(value: &Value) -> Result<Config, String> {
    let defaults = Config::default();
    Ok(Config {
        fps: number_in(value, "fps", defaults.fps as f64, 0.1, 5.0)? as f32,
        max_width: number_in(value, "maxWidth", defaults.max_width as f64, 64.0, 3840.0)? as u32,
        max_height: number_in(value, "maxHeight", defaults.max_height as f64, 64.0, 2160.0)? as u32,
        quality: number_in(value, "quality", defaults.quality as f64, 1.0, 95.0)? as u8,
        diff_threshold: number_in(value, "diffThreshold", defaults.diff_threshold as f64, 0.0, 1.0)? as f32,
        heartbeat_ms: number_in(value, "heartbeatMs", defaults.heartbeat_ms as f64, 1000.0, 60_000.0)? as u64,
    })
}

fn source_of(value: &Value) -> Result<Source, String> {
    match value.get("source").and_then(Value::as_str) {
        None | Some("monitor_or_window") | Some("monitor-or-window") | Some("either") => Ok(Source::MonitorOrWindow),
        Some("monitor") => Ok(Source::Monitor),
        Some("window") => Ok(Source::Window),
        Some(other) => Err(format!("unknown screen source \"{other}\": use monitor, window or monitor_or_window")),
    }
}

fn screen_mode_of(value: &Value) -> Result<ScreenMode, String> {
    match value.get("screenMode") {
        None | Some(Value::Null) => Ok(ScreenMode::All),
        Some(raw) => match raw.as_str() {
            Some("all") | Some("all_screens") | Some("all-screens") | Some("multi") => Ok(ScreenMode::All),
            Some("single") | Some("one") | Some("single_screen") | Some("single-screen") => Ok(ScreenMode::Single),
            Some(other) => Err(format!("unknown screenMode \"{other}\": use all or single")),
            None => Err("\"screenMode\" must be a string (all or single)".to_string()),
        },
    }
}

/// Read one command line. Everything is validated and clamped here, before any portal call, so a
/// typo can never open a consent dialog or start a pipeline.
pub fn parse_command(value: &Value) -> Result<Command, String> {
    let command = value.get("cmd").and_then(Value::as_str).ok_or_else(|| "missing \"cmd\"".to_string())?;
    match command {
        "start" => Ok(Command::Start {
            config: start_config(value)?,
            source: source_of(value)?,
            screen_mode: screen_mode_of(value)?,
        }),
        "pause" => Ok(Command::Pause),
        "resume" => Ok(Command::Resume),
        "force_frame" | "force" => Ok(Command::ForceFrame),
        "set_config" => {
            let defaults = Config::default();
            let fps = match value.get("fps") {
                None | Some(Value::Null) => None,
                Some(_) => Some(number_in(value, "fps", defaults.fps as f64, 0.1, 5.0)? as f32),
            };
            let diff_threshold = match value.get("diffThreshold") {
                None | Some(Value::Null) => None,
                Some(_) => Some(number_in(value, "diffThreshold", defaults.diff_threshold as f64, 0.0, 1.0)? as f32),
            };
            let heartbeat_ms = match value.get("heartbeatMs") {
                None | Some(Value::Null) => None,
                Some(_) => Some(number_in(value, "heartbeatMs", defaults.heartbeat_ms as f64, 1000.0, 60_000.0)? as u64),
            };
            if fps.is_none() && diff_threshold.is_none() && heartbeat_ms.is_none() {
                return Err("set_config needs at least one of fps, diffThreshold or heartbeatMs".to_string());
            }
            Ok(Command::SetConfig { fps, diff_threshold, heartbeat_ms })
        }
        "ping" => Ok(Command::Ping),
        "stop" => Ok(Command::Stop),
        other => Err(format!(
            "unknown command \"{other}\": use start, pause, resume, force_frame, set_config, ping or stop"
        )),
    }
}

/// One message from the worker threads into the serve loop.
#[derive(Debug)]
pub enum Incoming {
    Line(String),
    Chunk { stream_index: usize, data: Vec<u8> },
    /// One monitor's pipeline exited. The other monitors keep streaming; the capture is only torn
    /// down once every stream has ended (`all_streams_ended`).
    Ended { stream_index: usize, reason: String },
    StdinClosed,
}

/// True when every monitor stream has ended, so the whole capture should be torn down. A single
/// ended monitor is just a dead tile, never the end of a multi-monitor stream.
pub fn all_streams_ended(ended: &[bool]) -> bool {
    ended.iter().all(|&done| done)
}

// ------------------------------------------------------------------ JPEG splitter

#[derive(Debug)]
enum Scan {
    SeekSoi,
    Marker,
    NeedLength { code: u8 },
    SkipPayload { code: u8, remaining: usize },
    Entropy,
}

/// Splits a byte pipe of back-to-back JPEG images into whole frames.
///
/// It walks the marker structure instead of looking for the first `FF D9`, because an EXIF APP1
/// thumbnail has its own `FF D8 … FF D9` inside a segment payload: only the segment length says
/// where that image really ends.
pub struct JpegStreamSplitter {
    buffer: Vec<u8>,
    pos: usize,
    state: Scan,
    started: bool,
    /// Bytes thrown away before a start-of-image marker (a pipeline that is not a clean JPEG
    /// stream), useful in diagnostics and in the tests.
    pub skipped_bytes: u64,
}

impl Default for JpegStreamSplitter {
    fn default() -> Self {
        Self::new()
    }
}

impl JpegStreamSplitter {
    pub fn new() -> JpegStreamSplitter {
        JpegStreamSplitter {
            buffer: Vec::new(),
            pos: 0,
            state: Scan::SeekSoi,
            started: false,
            skipped_bytes: 0,
        }
    }

    /// Forget the current frame and wait for the next start-of-image marker.
    pub fn reset(&mut self) {
        self.buffer.clear();
        self.pos = 0;
        self.state = Scan::SeekSoi;
        self.started = false;
    }

    /// Bytes held for the frame being assembled right now.
    pub fn pending(&self) -> usize {
        self.buffer.len().saturating_sub(self.pos)
    }

    /// Feed one chunk; every complete frame is pushed to `out` in order.
    pub fn push(&mut self, chunk: &[u8], out: &mut Vec<Vec<u8>>) -> Result<(), String> {
        if !chunk.is_empty() {
            self.buffer.extend_from_slice(chunk);
        }
        if !self.started {
            self.trim_to_soi();
        }
        loop {
            if self.pending() > MAX_FRAME_BYTES {
                let held = self.pending();
                self.reset();
                return Err(format!("a frame grew past {MAX_FRAME_BYTES} bytes ({held}) without an end marker; reset the stream"));
            }
            if self.pos >= self.buffer.len() {
                break;
            }
            match self.state {
                Scan::SeekSoi => {
                    self.trim_to_soi();
                    if !self.started {
                        break;
                    }
                }
                Scan::Marker => {
                    if self.pos + 1 >= self.buffer.len() {
                        break;
                    }
                    if self.buffer[self.pos] != 0xFF {
                        self.reset();
                        return Err(format!("lost JPEG sync: expected a marker at byte {}", self.pos));
                    }
                    let code = self.buffer[self.pos + 1];
                    self.pos += 2;
                    match code {
                        0xD8 => {
                            self.reset();
                            return Err("a second start-of-image marker inside one frame".to_string());
                        }
                        0xD9 => self.finish(out),
                        0x00 => {
                            self.reset();
                            return Err("unexpected 0xFF00 outside the scan data".to_string());
                        }
                        0x01 | 0xD0..=0xD7 => {}
                        _ => self.state = Scan::NeedLength { code },
                    }
                }
                Scan::NeedLength { code } => {
                    if self.pos + 1 >= self.buffer.len() {
                        break;
                    }
                    let len = u16::from_be_bytes([self.buffer[self.pos], self.buffer[self.pos + 1]]) as usize;
                    self.pos += 2;
                    if len < 2 {
                        self.reset();
                        return Err(format!("a JPEG segment ({code:#04x}) says it is {len} bytes long"));
                    }
                    self.state = Scan::SkipPayload { code, remaining: len - 2 };
                }
                Scan::SkipPayload { code, remaining } => {
                    let available = self.buffer.len() - self.pos;
                    let take = remaining.min(available);
                    self.pos += take;
                    let remaining = remaining - take;
                    if remaining > 0 {
                        self.state = Scan::SkipPayload { code, remaining };
                        break;
                    }
                    self.state = if code == 0xDA { Scan::Entropy } else { Scan::Marker };
                }
                Scan::Entropy => {
                    let mut at = self.pos;
                    let mut found: Option<(usize, u8)> = None;
                    while at + 1 < self.buffer.len() {
                        if self.buffer[at] != 0xFF {
                            at += 1;
                            continue;
                        }
                        match self.buffer[at + 1] {
                            // Byte stuffing inside the scan data, and restart markers.
                            0x00 | 0xD0..=0xD7 => at += 2,
                            // Fill bytes: a marker prefix may repeat.
                            0xFF => at += 1,
                            other => {
                                found = Some((at, other));
                                break;
                            }
                        }
                    }
                    match found {
                        Some((at, 0xD9)) => {
                            self.pos = at + 2;
                            self.finish(out);
                        }
                        Some((at, _)) => {
                            // Another segment (a progressive image has several scans): parse it
                            // as a marker, starting at its 0xFF.
                            self.pos = at;
                            self.state = Scan::Marker;
                        }
                        None => {
                            self.pos = at;
                            break;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<Vec<u8>>) {
        let end = self.pos.min(self.buffer.len());
        out.push(self.buffer.drain(..end).collect());
        self.pos = 0;
        self.started = false;
        self.state = Scan::SeekSoi;
    }

    /// Drop anything before the start-of-image marker; keep a trailing `FF` that may be the first
    /// half of one.
    fn trim_to_soi(&mut self) {
        if self.started {
            return;
        }
        if let Some(at) = self.buffer.windows(2).position(|w| w == [0xFF, 0xD8]) {
            if at > 0 {
                self.skipped_bytes += at as u64;
                self.buffer.drain(..at);
            }
            self.pos = 2;
            self.started = true;
            self.state = Scan::Marker;
            return;
        }
        let keep = if self.buffer.last() == Some(&0xFF) {
            self.buffer.len().saturating_sub(1)
        } else {
            self.buffer.len()
        };
        self.skipped_bytes += keep as u64;
        if keep > 0 {
            self.buffer.drain(..keep);
        }
        self.pos = 0;
    }
}

// ------------------------------------------------------------------ frame gate

#[derive(Debug, Clone, PartialEq)]
pub struct Decision {
    /// `"first"`, `"change"`, `"heartbeat"` or `"forced"`.
    pub reason: &'static str,
    /// Mean absolute luma difference against the last sent frame, `0.0 ..= 1.0`.
    pub diff: f32,
    pub width: u32,
    pub height: u32,
}

/// Decides which frames are worth sending: the first one, a changed one, a forced one, or a
/// heartbeat so a still screen is still known to be alive.
pub struct FrameGate {
    pub config: Config,
    last_thumb: Option<Vec<u8>>,
    last_emit_ms: u64,
    paused: bool,
    force_next: bool,
    dropped: u64,
    last_drop_report_ms: u64,
    last_width: u32,
    last_height: u32,
}

impl FrameGate {
    pub fn new(config: Config) -> FrameGate {
        FrameGate {
            config,
            last_thumb: None,
            last_emit_ms: 0,
            paused: false,
            force_next: false,
            dropped: 0,
            last_drop_report_ms: 0,
            last_width: 0,
            last_height: 0,
        }
    }

    pub fn set_paused(&mut self, paused: bool) {
        self.paused = paused;
    }

    pub fn force(&mut self) {
        self.force_next = true;
    }

    /// How many frames were dropped since the last report, if it is time to report them.
    pub fn take_drop_report(&mut self, now_ms: u64) -> Option<u64> {
        if self.dropped == 0 || now_ms.saturating_sub(self.last_drop_report_ms) < 10_000 {
            return None;
        }
        let count = self.dropped;
        self.dropped = 0;
        self.last_drop_report_ms = now_ms;
        Some(count)
    }

    /// A heartbeat for a screen that stopped changing: PipeWire sends nothing at all while the
    /// screen is still, so the last picture has to be repeated to prove the call is alive.
    pub fn idle_heartbeat(&mut self, now_ms: u64) -> bool {
        if self.paused || self.last_thumb.is_none() {
            return false;
        }
        if now_ms.saturating_sub(self.last_emit_ms) >= self.config.heartbeat_ms {
            self.last_emit_ms = now_ms;
            true
        } else {
            false
        }
    }

    /// Consider one decoded JPEG (`jpeg` is the frame's bytes). `None` means: do not send it.
    pub fn consider(&mut self, jpeg: &[u8], now_ms: u64) -> Result<Option<Decision>, String> {
        if self.paused {
            self.dropped += 1;
            return Ok(None);
        }
        // Rate cap first, so an unchanged frame never costs a decode. The forced frame and the
        // very first one skip it.
        if !self.force_next
            && self.last_thumb.is_some()
            && now_ms.saturating_sub(self.last_emit_ms) < self.config.min_interval_ms()
        {
            self.dropped += 1;
            return Ok(None);
        }
        let (thumb, width, height) = thumbnail(jpeg)?;
        let diff = match &self.last_thumb {
            None => 1.0,
            Some(previous) => mean_abs_diff(previous, &thumb),
        };
        let reason = if self.last_thumb.is_none() {
            Some("first")
        } else if self.force_next {
            Some("forced")
        } else if diff >= self.config.diff_threshold {
            Some("change")
        } else if now_ms.saturating_sub(self.last_emit_ms) >= self.config.heartbeat_ms {
            Some("heartbeat")
        } else {
            None
        };
        let Some(reason) = reason else {
            self.dropped += 1;
            return Ok(None);
        };
        self.force_next = false;
        self.last_thumb = Some(thumb);
        self.last_emit_ms = now_ms;
        self.last_width = width;
        self.last_height = height;
        Ok(Some(Decision { reason, diff, width, height }))
    }
}

/// Decode one JPEG into a 32 × 18 luma thumbnail (in RAM only, never on disk).
fn thumbnail(jpeg: &[u8]) -> Result<(Vec<u8>, u32, u32), String> {
    let image = image::load_from_memory_with_format(jpeg, image::ImageFormat::Jpeg)
        .map_err(|e| format!("a frame was not a readable JPEG: {e}"))?;
    let (width, height) = (image.width(), image.height());
    let luma = image.to_luma8();
    let small = image::imageops::resize(&luma, THUMB_W as u32, THUMB_H as u32, image::imageops::FilterType::Triangle);
    Ok((small.into_raw(), width, height))
}

fn mean_abs_diff(a: &[u8], b: &[u8]) -> f32 {
    let len = a.len().min(b.len());
    if len == 0 {
        return 1.0;
    }
    let total: u64 = a[..len]
        .iter()
        .zip(&b[..len])
        .map(|(x, y)| x.abs_diff(*y) as u64)
        .sum();
    (total as f64 / len as f64 / 255.0) as f32
}

// ------------------------------------------------------------------ multi-screen compositor

/// Grace period while waiting for all monitors to send their very first frame before emitting a
/// partial composite, so Frame 1 normally shows every monitor together.
pub const INITIAL_COMPOSITE_GRACE_MS: u64 = 350;

/// Position and size of one screen stream in the compositor coordinate space (when reported).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamGeometry {
    pub position: Option<(i32, i32)>,
    pub size: Option<(i32, i32)>,
}

/// Where one monitor tile lands inside the combined output canvas.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TilePlacement {
    pub index: usize,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// Combined layout of one or more monitors scaled into a single canvas, preserving every
/// monitor's aspect ratio.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompositeLayout {
    pub canvas_width: u32,
    pub canvas_height: u32,
    pub tiles: Vec<TilePlacement>,
}

impl CompositeLayout {
    pub fn compute(streams: &[StreamGeometry], max_width: u32, max_height: u32) -> CompositeLayout {
        let max_w = max_width.max(64);
        let max_h = max_height.max(64);
        if streams.is_empty() {
            return CompositeLayout { canvas_width: max_w, canvas_height: max_h, tiles: Vec::new() };
        }
        if streams.len() == 1 {
            let (sw, sh) = streams[0]
                .size
                .filter(|(w, h)| *w > 0 && *h > 0)
                .map(|(w, h)| (w as u32, h as u32))
                .unwrap_or((max_w, max_h));
            let scale = (max_w as f64 / sw as f64).min(max_h as f64 / sh as f64).min(1.0);
            let w = ((sw as f64 * scale).round() as u32).clamp(2, max_w);
            let h = ((sh as f64 * scale).round() as u32).clamp(2, max_h);
            return CompositeLayout {
                canvas_width: w,
                canvas_height: h,
                tiles: vec![TilePlacement { index: 0, x: 0, y: 0, width: w, height: h }],
            };
        }

        // Normalize each monitor into logical desktop space. When the portal reports valid sizes
        // and non-identical positions, honour the real desktop arrangement (side-by-side, stacked,
        // portrait/landscape, negative offsets). Otherwise fall back to a clean horizontal strip.
        let have_positions = streams.iter().all(|s| s.position.is_some());
        let have_sizes = streams.iter().all(|s| matches!(s.size, Some((w, h)) if w > 0 && h > 0));
        let distinct_positions = if have_positions {
            let first = streams[0].position.unwrap();
            streams.iter().skip(1).any(|s| s.position.unwrap() != first)
        } else {
            false
        };

        let raw: Vec<(i64, i64, i64, i64)> = if have_positions && have_sizes && distinct_positions {
            streams
                .iter()
                .map(|s| {
                    let (px, py) = s.position.unwrap();
                    let (sw, sh) = s.size.unwrap();
                    (px as i64, py as i64, sw as i64, sh as i64)
                })
                .collect()
        } else {
            let mut cursor_x: i64 = 0;
            streams
                .iter()
                .map(|s| {
                    let (sw, sh) = s
                        .size
                        .filter(|(w, h)| *w > 0 && *h > 0)
                        .map(|(w, h)| (w as i64, h as i64))
                        .unwrap_or((1920, 1080));
                    let rect = (cursor_x, 0, sw, sh);
                    cursor_x += sw;
                    rect
                })
                .collect()
        };

        let min_x = raw.iter().map(|r| r.0).min().unwrap_or(0);
        let min_y = raw.iter().map(|r| r.1).min().unwrap_or(0);
        let max_x = raw.iter().map(|r| r.0 + r.2).max().unwrap_or(1);
        let max_y = raw.iter().map(|r| r.1 + r.3).max().unwrap_or(1);
        let total_w = (max_x - min_x).max(1) as f64;
        let total_h = (max_y - min_y).max(1) as f64;

        let scale = (max_w as f64 / total_w).min(max_h as f64 / total_h).min(1.0);
        let canvas_w = ((total_w * scale).round() as u32).clamp(64, max_w);
        let canvas_h = ((total_h * scale).round() as u32).clamp(64, max_h);

        let mut tiles = Vec::with_capacity(streams.len());
        for (index, &(rx, ry, rw, rh)) in raw.iter().enumerate() {
            let x = (((rx - min_x) as f64 * scale).round() as u32).min(canvas_w.saturating_sub(2));
            let y = (((ry - min_y) as f64 * scale).round() as u32).min(canvas_h.saturating_sub(2));
            let max_tw = canvas_w.saturating_sub(x).max(2);
            let max_th = canvas_h.saturating_sub(y).max(2);
            let width = ((rw as f64 * scale).round() as u32).clamp(2, max_tw);
            let height = ((rh as f64 * scale).round() as u32).clamp(2, max_th);
            tiles.push(TilePlacement { index, x, y, width, height });
        }

        CompositeLayout { canvas_width: canvas_w, canvas_height: canvas_h, tiles }
    }
}

/// Combines frames from N monitor streams into one in-memory JPEG canvas so multi-monitor desktops
/// are seen together in a single frame. Nothing is ever written to disk.
pub struct ScreenCompositor {
    layout: CompositeLayout,
    canvas: image::RgbImage,
    received: Vec<bool>,
    quality: u8,
    first_update_ms: Option<u64>,
    has_emitted: bool,
}

impl ScreenCompositor {
    pub fn new(layout: CompositeLayout, quality: u8) -> ScreenCompositor {
        let count = layout.tiles.len();
        let canvas = image::RgbImage::from_pixel(
            layout.canvas_width.max(2),
            layout.canvas_height.max(2),
            image::Rgb([13, 17, 23]),
        );
        ScreenCompositor {
            layout,
            canvas,
            received: vec![false; count],
            quality: quality.clamp(1, 95),
            first_update_ms: None,
            has_emitted: false,
        }
    }

    /// Decode one stream's JPEG and blit it into its tile on the shared canvas.
    /// Returns `Ok(true)` when a previously-missing monitor delivered its very first frame after
    /// an earlier partial emit (caller should force-emit immediately so no monitor stays blank).
    pub fn update_tile(&mut self, index: usize, jpeg: &[u8], now_ms: u64) -> Result<bool, String> {
        let tile = *self
            .layout
            .tiles
            .get(index)
            .ok_or_else(|| format!("unknown stream tile index {index}"))?;
        let decoded = image::load_from_memory_with_format(jpeg, image::ImageFormat::Jpeg)
            .map_err(|e| format!("a frame from screen {} was not a readable JPEG: {e}", index + 1))?
            .to_rgb8();

        // Fit inside the tile while preserving aspect ratio (no stretching if the pipeline emitted
        // slightly different dimensions).
        let fitted = if decoded.width() == tile.width && decoded.height() == tile.height {
            decoded
        } else {
            let sw = decoded.width().max(1) as f64;
            let sh = decoded.height().max(1) as f64;
            let scale = (tile.width as f64 / sw).min(tile.height as f64 / sh);
            let nw = ((sw * scale).round() as u32).clamp(1, tile.width);
            let nh = ((sh * scale).round() as u32).clamp(1, tile.height);
            image::imageops::resize(&decoded, nw, nh, image::imageops::FilterType::Triangle)
        };

        // Clear tile area first in case the fitted image is letterboxed, then blit centered.
        let bg = image::Rgb([13, 17, 23]);
        for py in 0..tile.height {
            let cy = tile.y + py;
            if cy >= self.canvas.height() {
                break;
            }
            for px in 0..tile.width {
                let cx = tile.x + px;
                if cx >= self.canvas.width() {
                    break;
                }
                self.canvas.put_pixel(cx, cy, bg);
            }
        }
        let off_x = tile.x + (tile.width.saturating_sub(fitted.width())) / 2;
        let off_y = tile.y + (tile.height.saturating_sub(fitted.height())) / 2;
        image::imageops::replace(&mut self.canvas, &fitted, off_x as i64, off_y as i64);

        // Draw a subtle 1px divider border so monitor boundaries stay visually distinct.
        let border = image::Rgb([48, 54, 61]);
        let max_x = (tile.x + tile.width).min(self.canvas.width());
        let max_y = (tile.y + tile.height).min(self.canvas.height());
        if tile.x < max_x && tile.y < max_y {
            for cx in tile.x..max_x {
                self.canvas.put_pixel(cx, tile.y, border);
                self.canvas.put_pixel(cx, max_y - 1, border);
            }
            for cy in tile.y..max_y {
                self.canvas.put_pixel(tile.x, cy, border);
                self.canvas.put_pixel(max_x - 1, cy, border);
            }
        }

        let was_missing = !self.received[index];
        self.received[index] = true;
        if self.first_update_ms.is_none() {
            self.first_update_ms = Some(now_ms);
        }
        Ok(was_missing && self.has_emitted)
    }

    pub fn all_received(&self) -> bool {
        !self.received.is_empty() && self.received.iter().all(|&seen| seen)
    }

    /// True once every monitor has delivered a frame, or once the initial grace window passed with
    /// at least one monitor ready.
    pub fn ready_to_emit(&self, now_ms: u64) -> bool {
        if self.all_received() {
            return true;
        }
        match self.first_update_ms {
            Some(first) => now_ms.saturating_sub(first) >= INITIAL_COMPOSITE_GRACE_MS,
            None => false,
        }
    }

    /// True when the grace window just elapsed on an idle poll and the first composite hasn't
    /// been sent yet.
    pub fn should_flush_initial(&self, now_ms: u64) -> bool {
        !self.has_emitted && self.ready_to_emit(now_ms)
    }

    /// Encode the combined canvas into one JPEG in memory.
    pub fn encode_jpeg(&mut self) -> Result<Vec<u8>, String> {
        let mut bytes = Vec::new();
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, self.quality);
        encoder
            .encode_image(&self.canvas)
            .map_err(|e| format!("could not encode combined screen frame: {e}"))?;
        self.has_emitted = true;
        Ok(bytes)
    }
}

// ------------------------------------------------------------------ data dir

/// Where the portal restore token lives: `ROAMIES_DATA_DIR`, else `$XDG_DATA_HOME/ai.jarvis.v2`,
/// else `~/.local/share/ai.jarvis.v2`.
pub fn data_dir_for(roamies: Option<&std::ffi::OsStr>, xdg: Option<&std::ffi::OsStr>, home: Option<&std::ffi::OsStr>) -> PathBuf {
    if let Some(dir) = roamies.filter(|d| !d.is_empty()) {
        return PathBuf::from(dir);
    }
    if let Some(dir) = xdg.filter(|d| !d.is_empty()) {
        return PathBuf::from(dir).join("ai.jarvis.v2");
    }
    match home.filter(|h| !h.is_empty()) {
        Some(home) => PathBuf::from(home).join(".local").join("share").join("ai.jarvis.v2"),
        None => std::env::temp_dir().join("ai.jarvis.v2"),
    }
}

pub fn data_dir() -> PathBuf {
    let roamies = std::env::var_os("ROAMIES_DATA_DIR");
    let xdg = std::env::var_os("XDG_DATA_HOME");
    let home = std::env::var_os("HOME");
    data_dir_for(roamies.as_deref(), xdg.as_deref(), home.as_deref())
}

pub fn token_path() -> PathBuf {
    data_dir().join("screen-restore-token")
}

/// Separate restore tokens for single-screen and all-screens modes so switching modes never
/// restores the wrong monitor selection.
pub fn token_path_for(mode: ScreenMode) -> PathBuf {
    match mode {
        ScreenMode::Single => token_path(),
        ScreenMode::All => data_dir().join("screen-restore-token-all"),
    }
}

pub fn all_token_paths() -> [PathBuf; 2] {
    [token_path_for(ScreenMode::Single), token_path_for(ScreenMode::All)]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // ------------------------------------------------------------------ commands

    #[test]
    fn parses_every_command_the_sidecar_sends() {
        let defaults = Config::default();
        assert_eq!(
            parse_command(&json!({"id":1,"cmd":"start"})).unwrap(),
            Command::Start { config: defaults.clone(), source: Source::MonitorOrWindow, screen_mode: ScreenMode::All }
        );
        let start = parse_command(&json!({"cmd":"start","fps":0.5,"maxWidth":800,"maxHeight":600,"quality":50,"source":"monitor","screenMode":"single"})).unwrap();
        match start {
            Command::Start { config, source, screen_mode } => {
                assert_eq!(config.fps, 0.5);
                assert_eq!(config.max_width, 800);
                assert_eq!(config.max_height, 600);
                assert_eq!(config.quality, 50);
                assert_eq!(source, Source::Monitor);
                assert_eq!(screen_mode, ScreenMode::Single);
            }
            other => panic!("expected start, got {other:?}"),
        }
        assert_eq!(parse_command(&json!({"cmd":"pause"})).unwrap(), Command::Pause);
        assert_eq!(parse_command(&json!({"cmd":"resume"})).unwrap(), Command::Resume);
        assert_eq!(parse_command(&json!({"cmd":"force_frame"})).unwrap(), Command::ForceFrame);
        assert_eq!(
            parse_command(&json!({"cmd":"set_config","fps":0.5,"diffThreshold":0.02,"heartbeatMs":10000})).unwrap(),
            Command::SetConfig { fps: Some(0.5), diff_threshold: Some(0.02), heartbeat_ms: Some(10_000) }
        );
        assert_eq!(parse_command(&json!({"cmd":"ping"})).unwrap(), Command::Ping);
        assert_eq!(parse_command(&json!({"cmd":"stop"})).unwrap(), Command::Stop);
        assert_eq!(parse_command(&json!({"cmd":"start","source":"window","screenMode":"all"})).unwrap(), Command::Start {
            config: defaults,
            source: Source::Window,
            screen_mode: ScreenMode::All,
        });
    }

    #[test]
    fn refuses_bad_commands_before_they_reach_the_desktop() {
        assert!(parse_command(&json!({"cmd":"nope"})).unwrap_err().contains("unknown command"));
        assert!(parse_command(&json!({})).is_err(), "no command at all");
        assert!(parse_command(&json!({"cmd":"start","fps":"fast"})).is_err(), "fps must be a number");
        assert!(parse_command(&json!({"cmd":"start","source":"television"})).is_err());
        assert!(parse_command(&json!({"cmd":"start","screenMode":"triple"})).is_err());
        assert!(parse_command(&json!({"cmd":"start","screenMode":2})).is_err());
        assert!(parse_command(&json!({"cmd":"set_config"})).is_err(), "set_config with nothing to set");
        let bad = parse_command(&json!({"cmd":"set_config","heartbeatMs":"soon"})).unwrap_err();
        assert!(bad.contains("heartbeatMs"), "the error names the field: {bad}");
    }

    #[test]
    fn start_values_are_clamped_into_what_the_pipeline_can_do() {
        match parse_command(&json!({"cmd":"start","fps":100,"maxWidth":10,"maxHeight":99999,"quality":0})).unwrap() {
            Command::Start { config, .. } => {
                assert_eq!(config.fps, 5.0);
                assert_eq!(config.max_width, 64);
                assert_eq!(config.max_height, 2160);
                assert_eq!(config.quality, 1);
            }
            other => panic!("expected start, got {other:?}"),
        }
        match parse_command(&json!({"cmd":"start","fps":-3,"quality":500})).unwrap() {
            Command::Start { config, .. } => {
                assert_eq!(config.fps, 0.1);
                assert_eq!(config.quality, 95);
            }
            other => panic!("expected start, got {other:?}"),
        }
        match parse_command(&json!({"cmd":"set_config","fps":99,"heartbeatMs":1})).unwrap() {
            Command::SetConfig { fps, heartbeat_ms, .. } => {
                assert_eq!(fps, Some(5.0));
                assert_eq!(heartbeat_ms, Some(1000));
            }
            other => panic!("expected set_config, got {other:?}"),
        }
    }

    #[test]
    fn the_rate_cap_stays_within_half_a_second_and_ten_seconds() {
        let mut config = Config::default();
        assert_eq!(config.min_interval_ms(), 1000);
        config.fps = 5.0;
        assert_eq!(config.min_interval_ms(), 500);
        config.fps = 0.1;
        assert_eq!(config.min_interval_ms(), 10_000);
        config.fps = 1.0;
        assert_eq!(config.gst_rate(), 1);
        config.fps = 0.2;
        assert_eq!(config.gst_rate(), 1, "gst never gets a rate of zero");
        config.fps = 2.5;
        assert_eq!(config.gst_rate(), 3);
    }

    #[test]
    fn the_data_dir_follows_the_environment_it_was_given() {
        use std::ffi::OsStr;
        assert_eq!(data_dir_for(Some(OsStr::new("/data")), None, None), PathBuf::from("/data"));
        assert_eq!(
            data_dir_for(None, Some(OsStr::new("/xdg")), Some(OsStr::new("/home/u"))),
            PathBuf::from("/xdg/ai.jarvis.v2")
        );
        assert_eq!(
            data_dir_for(None, None, Some(OsStr::new("/home/u"))),
            PathBuf::from("/home/u/.local/share/ai.jarvis.v2")
        );
        assert!(data_dir_for(Some(OsStr::new("")), None, Some(OsStr::new("/home/u"))).is_absolute());
    }

    // ------------------------------------------------------------------ JPEG splitting

    /// A real JPEG of one solid colour, encoded in memory.
    fn jpeg(width: u32, height: u32, shade: u8) -> Vec<u8> {
        let image = image::RgbImage::from_pixel(width, height, image::Rgb([shade, shade, shade]));
        let mut bytes = Vec::new();
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 80);
        encoder.encode_image(&image).expect("encode a test JPEG");
        bytes
    }

    /// A JPEG-shaped stream with an APP1 segment whose payload contains a whole `FF D8 … FF D9`
    /// thumbnail: a naive splitter cuts here, a correct one does not.
    fn jpeg_with_exif_thumbnail() -> Vec<u8> {
        let thumbnail: &[u8] = &[0xFF, 0xD8, 0x11, 0x22, 0x33, 0xFF, 0xD9];
        let mut out = vec![0xFF, 0xD8];
        let len = (thumbnail.len() + 2) as u16;
        out.extend_from_slice(&[0xFF, 0xE1]);
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(thumbnail);
        // One more segment: the scan header, then byte-stuffed scan data, then the real end.
        out.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x08, 0x01, 0x02, 0x03, 0x00, 0x3F, 0x00]);
        out.extend_from_slice(&[0x12, 0xFF, 0x00, 0x34, 0xFF, 0xD0, 0x56]);
        out.extend_from_slice(&[0xFF, 0xD9]);
        out
    }

    #[test]
    fn one_jpeg_in_one_chunk_is_one_frame() {
        let bytes = jpeg_with_exif_thumbnail();
        let mut splitter = JpegStreamSplitter::new();
        let mut frames = Vec::new();
        splitter.push(&bytes, &mut frames).unwrap();
        assert_eq!(frames, vec![bytes], "an embedded thumbnail must not cut the frame");
    }

    #[test]
    fn a_frame_split_across_one_byte_chunks_is_still_one_frame() {
        let bytes = jpeg_with_exif_thumbnail();
        let mut splitter = JpegStreamSplitter::new();
        let mut frames = Vec::new();
        for byte in &bytes {
            splitter.push(&[*byte], &mut frames).unwrap();
        }
        assert_eq!(frames, vec![bytes]);
    }

    #[test]
    fn concatenated_jpegs_split_at_every_chunk_size() {
        let first = jpeg(64, 36, 10);
        let second = jpeg(48, 24, 200);
        let third = jpeg(32, 18, 128);
        let mut stream = first.clone();
        stream.extend_from_slice(&second);
        stream.extend_from_slice(&third);
        for chunk in [1usize, 2, 3, 7, 64, 1000, stream.len()] {
            let mut splitter = JpegStreamSplitter::new();
            let mut frames = Vec::new();
            for piece in stream.chunks(chunk) {
                splitter.push(piece, &mut frames).unwrap();
            }
            assert_eq!(frames.len(), 3, "chunk size {chunk}");
            assert_eq!(frames[0], first, "chunk size {chunk}");
            assert_eq!(frames[1], second, "chunk size {chunk}");
            assert_eq!(frames[2], third, "chunk size {chunk}");
            assert_eq!(splitter.pending(), 0);
        }
    }

    #[test]
    fn bytes_before_the_first_start_marker_are_dropped_not_framed() {
        let bytes = jpeg(16, 16, 90);
        let mut splitter = JpegStreamSplitter::new();
        let mut frames = Vec::new();
        let mut noisy = vec![0x13, 0x37, 0x00];
        noisy.extend_from_slice(&bytes);
        splitter.push(&noisy, &mut frames).unwrap();
        assert_eq!(frames, vec![bytes]);
        assert_eq!(splitter.skipped_bytes, 3);
    }

    #[test]
    fn a_malformed_stream_is_an_error_and_resets() {
        // An end-less scan: it has to stop at the cap instead of growing without bound.
        let mut splitter = JpegStreamSplitter::new();
        let mut frames = Vec::new();
        splitter.push(&[0xFF, 0xD8, 0xFF, 0xDA, 0x00, 0x04], &mut frames).unwrap();
        let big = vec![0x11u8; MAX_FRAME_BYTES + 1024];
        let error = splitter.push(&big, &mut frames).unwrap_err();
        assert!(error.contains("past"), "the cap is named: {error}");
        assert_eq!(splitter.pending(), 0, "the buffer is empty again");
        assert!(frames.is_empty());
        // After the reset a good frame still comes through.
        let good = jpeg(16, 16, 5);
        splitter.push(&good, &mut frames).unwrap();
        assert_eq!(frames, vec![good]);

        // A marker where no marker belongs is refused too.
        let mut splitter = JpegStreamSplitter::new();
        let mut frames = Vec::new();
        splitter.push(&[0xFF, 0xD8, 0x12, 0x34], &mut frames).unwrap_err();
    }

    // ------------------------------------------------------------------ frame gate

    fn gate_config() -> Config {
        Config { fps: 1.0, diff_threshold: 0.015, heartbeat_ms: 8000, ..Config::default() }
    }

    #[test]
    fn the_first_frame_always_goes() {
        let mut gate = FrameGate::new(gate_config());
        let frame = jpeg(64, 36, 100);
        let decision = gate.consider(&frame, 1_000).unwrap().expect("the first frame is sent");
        assert_eq!(decision.reason, "first");
        assert_eq!((decision.width, decision.height), (64, 36));
        assert_eq!(decision.diff, 1.0);
    }

    #[test]
    fn an_identical_frame_is_dropped_inside_the_heartbeat() {
        let mut gate = FrameGate::new(gate_config());
        let frame = jpeg(64, 36, 100);
        assert!(gate.consider(&frame, 1_000).unwrap().is_some());
        assert!(gate.consider(&frame, 2_000).unwrap().is_none(), "nothing changed");
        assert!(gate.consider(&frame, 5_000).unwrap().is_none(), "still inside the 8s heartbeat");
    }

    #[test]
    fn an_identical_frame_after_the_heartbeat_goes_as_a_heartbeat() {
        let mut gate = FrameGate::new(gate_config());
        let frame = jpeg(64, 36, 100);
        assert!(gate.consider(&frame, 1_000).unwrap().is_some());
        let decision = gate.consider(&frame, 9_000).unwrap().expect("the heartbeat is sent");
        assert_eq!(decision.reason, "heartbeat");
        assert!(decision.diff < 0.02, "an unchanged thumbnail has ~no difference");
    }

    #[test]
    fn a_changed_frame_goes_and_a_fast_one_is_rate_capped() {
        let mut gate = FrameGate::new(gate_config());
        assert!(gate.consider(&jpeg(64, 36, 20), 1_000).unwrap().is_some());
        // A very different screen, but only 100 ms later: the rate cap holds it back.
        assert!(gate.consider(&jpeg(64, 36, 230), 1_100).unwrap().is_none());
        let decision = gate.consider(&jpeg(64, 36, 230), 2_100).unwrap().expect("a change is sent");
        assert_eq!(decision.reason, "change");
        assert!(decision.diff >= 0.015);
    }

    #[test]
    fn paused_drops_everything_and_force_waits_for_the_resume() {
        let mut gate = FrameGate::new(gate_config());
        let frame = jpeg(64, 36, 100);
        assert!(gate.consider(&frame, 1_000).unwrap().is_some());
        gate.set_paused(true);
        gate.force();
        assert!(gate.consider(&frame, 5_000).unwrap().is_none(), "paused, even when forced");
        assert!(!gate.idle_heartbeat(60_000), "no heartbeat while paused");
        gate.set_paused(false);
        let decision = gate.consider(&frame, 5_100).unwrap().expect("the forced frame comes after the resume");
        assert_eq!(decision.reason, "forced", "and it beats the rate cap and the diff");
    }

    #[test]
    fn force_overrides_the_diff_and_the_rate_cap() {
        let mut gate = FrameGate::new(gate_config());
        let frame = jpeg(64, 36, 100);
        assert!(gate.consider(&frame, 1_000).unwrap().is_some());
        gate.force();
        let decision = gate.consider(&frame, 1_050).unwrap().expect("forced, despite the rate cap");
        assert_eq!(decision.reason, "forced");
        // One force is one frame: the next identical one within the heartbeat is dropped.
        assert!(gate.consider(&frame, 1_100).unwrap().is_none());
        assert!(gate.consider(&frame, 3_000).unwrap().is_none(), "one force does not mean forced forever");
    }

    #[test]
    fn the_idle_heartbeat_only_fires_when_something_was_sent() {
        let mut gate = FrameGate::new(gate_config());
        assert!(!gate.idle_heartbeat(9_000), "nothing sent yet");
        assert!(gate.consider(&jpeg(16, 16, 3), 1_000).unwrap().is_some());
        assert!(!gate.idle_heartbeat(2_000));
        assert!(gate.idle_heartbeat(9_000), "8 s since the last frame");
        assert!(!gate.idle_heartbeat(9_500), "the heartbeat reset the clock");
    }

    #[test]
    fn drop_reports_are_collected_at_most_every_ten_seconds() {
        let mut gate = FrameGate::new(gate_config());
        let frame = jpeg(64, 36, 100);
        assert!(gate.consider(&frame, 1_000).unwrap().is_some());
        for t in 1..5 {
            assert!(gate.consider(&frame, 1_000 + t * 100).unwrap().is_none());
        }
        assert_eq!(gate.take_drop_report(1_500), None, "too soon to report");
        assert_eq!(gate.take_drop_report(20_000), Some(4));
        assert_eq!(gate.take_drop_report(30_000), None, "the count was cleared");
    }

    #[test]
    fn a_frame_that_is_not_a_jpeg_is_an_error_not_a_panic() {
        let mut gate = FrameGate::new(gate_config());
        let error = gate.consider(b"not a jpeg at all", 1_000).unwrap_err();
        assert!(error.contains("JPEG"), "{error}");
    }

    // ------------------------------------------------------------------ multi-screen layout & compositor

    #[test]
    fn screen_modes_have_distinct_tokens_and_multiple_flags() {
        assert!(ScreenMode::All.allows_multiple());
        assert!(!ScreenMode::Single.allows_multiple());
        assert_eq!(ScreenMode::All.as_str(), "all");
        assert_eq!(ScreenMode::Single.as_str(), "single");
        assert_ne!(token_path_for(ScreenMode::Single), token_path_for(ScreenMode::All));
        assert_eq!(token_path_for(ScreenMode::Single), token_path());
    }

    #[test]
    fn single_monitor_layout_scales_without_distorting() {
        let layout = CompositeLayout::compute(
            &[StreamGeometry { position: Some((0, 0)), size: Some((1920, 1080)) }],
            1280,
            720,
        );
        assert_eq!((layout.canvas_width, layout.canvas_height), (1280, 720));
        assert_eq!(layout.tiles.len(), 1);
        assert_eq!(layout.tiles[0], TilePlacement { index: 0, x: 0, y: 0, width: 1280, height: 720 });
    }

    #[test]
    fn dual_side_by_side_monitors_fit_together_with_real_positions() {
        let layout = CompositeLayout::compute(
            &[
                StreamGeometry { position: Some((-1920, 0)), size: Some((1920, 1080)) },
                StreamGeometry { position: Some((0, 0)), size: Some((1920, 1080)) },
            ],
            1920,
            1080,
        );
        assert_eq!((layout.canvas_width, layout.canvas_height), (1920, 540));
        assert_eq!(layout.tiles.len(), 2);
        assert_eq!(layout.tiles[0], TilePlacement { index: 0, x: 0, y: 0, width: 960, height: 540 });
        assert_eq!(layout.tiles[1], TilePlacement { index: 1, x: 960, y: 0, width: 960, height: 540 });
    }

    #[test]
    fn missing_or_overlapping_positions_fall_back_to_side_by_side_strip() {
        let layout = CompositeLayout::compute(
            &[
                StreamGeometry { position: None, size: Some((1920, 1080)) },
                StreamGeometry { position: None, size: Some((1920, 1080)) },
            ],
            1920,
            1080,
        );
        assert_eq!((layout.canvas_width, layout.canvas_height), (1920, 540));
        assert_eq!(layout.tiles[0].x, 0);
        assert_eq!(layout.tiles[1].x, 960);

        // Overlapping identical (0, 0) positions also fall back to side-by-side instead of covering each other.
        let overlap = CompositeLayout::compute(
            &[
                StreamGeometry { position: Some((0, 0)), size: Some((1920, 1080)) },
                StreamGeometry { position: Some((0, 0)), size: Some((1280, 720)) },
            ],
            1920,
            1080,
        );
        assert!(overlap.tiles[1].x > 0, "second monitor must sit beside the first: {overlap:?}");
    }

    #[test]
    fn compositor_combines_two_monitors_into_one_readable_jpeg() {
        let layout = CompositeLayout::compute(
            &[
                StreamGeometry { position: Some((0, 0)), size: Some((128, 64)) },
                StreamGeometry { position: Some((128, 0)), size: Some((128, 64)) },
            ],
            256,
            64,
        );
        let mut comp = ScreenCompositor::new(layout, 85);
        assert!(!comp.ready_to_emit(1_000));

        // Left screen bright, right screen dark.
        let left_jpg = jpeg(128, 64, 240);
        let right_jpg = jpeg(128, 64, 20);
        assert!(!comp.update_tile(0, &left_jpg, 1_000).unwrap());
        assert!(!comp.ready_to_emit(1_100), "still inside initial grace period waiting for monitor 2");
        assert!(comp.ready_to_emit(1_000 + INITIAL_COMPOSITE_GRACE_MS), "grace period elapsed");

        assert!(!comp.update_tile(1, &right_jpg, 1_050).unwrap());
        assert!(comp.all_received());
        assert!(comp.ready_to_emit(1_050));

        let combined = comp.encode_jpeg().unwrap();
        let decoded = image::load_from_memory_with_format(&combined, image::ImageFormat::Jpeg)
            .expect("combined frame is valid JPEG")
            .to_rgb8();
        assert_eq!((decoded.width(), decoded.height()), (256, 64));
        // Sample center of left monitor (bright) and center of right monitor (dark).
        let left_px = decoded.get_pixel(64, 32)[0];
        let right_px = decoded.get_pixel(192, 32)[0];
        assert!(left_px > 200, "left monitor should be bright, got {left_px}");
        assert!(right_px < 60, "right monitor should be dark, got {right_px}");
    }

    #[test]
    fn late_second_monitor_signals_force_emit_after_partial_frame() {
        let layout = CompositeLayout::compute(
            &[
                StreamGeometry { position: Some((0, 0)), size: Some((64, 64)) },
                StreamGeometry { position: Some((64, 0)), size: Some((64, 64)) },
            ],
            128,
            64,
        );
        let mut comp = ScreenCompositor::new(layout, 80);
        assert!(!comp.update_tile(0, &jpeg(64, 64, 200), 1_000).unwrap());
        assert!(comp.should_flush_initial(1_000 + INITIAL_COMPOSITE_GRACE_MS));
        let _ = comp.encode_jpeg().unwrap();
        assert!(!comp.should_flush_initial(2_000));
        // Monitor 2 finally delivers its first frame -> returns true so caller forces immediate emit.
        let needs_force = comp.update_tile(1, &jpeg(64, 64, 50), 2_000).unwrap();
        assert!(needs_force);
    }

    // ------------------------------------------------------------------ per-stream teardown

    #[test]
    fn one_ended_monitor_does_not_end_the_whole_capture() {
        assert!(all_streams_ended(&[]), "nothing left to wait for");
        assert!(!all_streams_ended(&[false]), "a live single stream keeps going");
        assert!(all_streams_ended(&[true]), "the only stream ended");
        assert!(!all_streams_ended(&[true, false]), "the second monitor is still alive");
        assert!(!all_streams_ended(&[false, true, false]));
        assert!(all_streams_ended(&[true, true]));
    }
}
