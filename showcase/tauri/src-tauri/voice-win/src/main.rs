// Voice helper for Roamies on Windows and Linux: the twin of voice/main.swift, with the same JSON lines in and out.
// Watches the talk chord (GetAsyncKeyState on Windows, the X server on Linux X11 sessions; neither needs a
// permission), records the default microphone and
// transcribes on this PC with NVIDIA Parakeet TDT 0.6B v3 (int8 ONNX via parakeet-rs). Parakeet isn't a
// streaming model, so live text comes from re-reading the take about once a second.
// Hold the chord = push-to-talk (release sends). Quick tap = hands-free (ends on a pause or another tap).
// While the chord is held, moving the cursor round something circles it (ink.rs); the circled area goes out with
// what was said, as on macOS (Windows only). On Wayland no app can watch the keyboard, so there {"cmd":"toggle"}
// (sent for `roamies --talk`, which people bind to a key) starts a take, and sends it when it comes again or on a
// pause. Exits when stdin closes.
//
// roamies-voice --model <dir> [--chord control,option] [--mic NAME] [--take-audio]   normal use (Roamies starts it)
// --take-audio (or {"cmd":"audio","on":true}): each take's audio rides along with its final message, as a base64
// WAV, for hearing that happens elsewhere (Gemini). Off unless asked: the default is on-device only.
// roamies-voice --perms                                   prints {"type":"perms","mic":…}
// roamies-voice --devices                                 prints {"type":"devices",…}: every mic, the default, formats
// roamies-voice --record 2 [--out mic.wav] [--mic NAME]   dev: records the mic and says which device it used
// {"cmd":"mic","name":"…"} (stdin, "" for the default) switches the microphone while it runs
// roamies-voice --model <dir> --transcribe <wav>          dev: transcribe a file and exit
// roamies-voice --model <dir> --test-audio <wav>          dev: a file stands in for the mic ({"cmd":"listen"} starts)

mod audio;
mod ink;
mod keys;

use audio::{MicError, Sink, Source};
use parakeet_rs::{ExecutionConfig, ParakeetTDT, Transcriber};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

pub const RATE: u32 = 16_000;

pub fn emit(v: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

pub fn log(s: &str) {
    eprintln!("[voice] {s}");
}

/// The error the app shows when the microphone can't be used; `reason` picks what the Roamie says.
fn mic_error(e: &MicError) -> Value {
    json!({ "type": "error", "code": "no_input", "reason": e.reason, "message": e.detail })
}

pub enum Ev {
    Cmd(Value),
    StdinClosed,
    Level(f64),
    StreamChunk { pcm_s16le: Vec<u8>, level: f64 },
    AudioFailed(MicError),
    Text { take: u64, text: String, last: bool },
    EngineFailed(String),
}

pub fn parse_stream_chunk_ms(msg: &Value) -> u32 {
    let raw = msg
        .get("chunkMs")
        .and_then(Value::as_u64)
        .map(|n| n.min(u32::MAX as u64) as u32)
        .unwrap_or(audio::DEFAULT_STREAM_CHUNK_MS);
    audio::clamp_chunk_ms(raw)
}

// ---------- transcription (its own thread: loading and reading never stall the hotkey loop) ----------

struct Job {
    take: u64,
    audio: Vec<f32>,
    last: bool,
}

fn model_present(dir: &Path) -> bool {
    dir.join("vocab.txt").is_file() && dir.join("encoder-model.int8.onnx").is_file() && dir.join("decoder_joint-model.int8.onnx").is_file()
}

static ORT_ENV: OnceLock<parakeet_rs::ort::environment::Environment> = OnceLock::new();

fn ort_environment() -> Result<parakeet_rs::ort::environment::Environment, String> {
    if let Some(env) = ORT_ENV.get() {
        return Ok(env.clone());
    }
    let built = parakeet_rs::ort::init()
        .with_name("roamies-voice")
        .build()
        .map_err(|e| e.to_string())?;
    // Another thread may have won the race; either way, reuse the single process-wide environment.
    let _ = ORT_ENV.set(built.clone());
    ORT_ENV.get().cloned().ok_or_else(|| "ort environment unavailable".to_string())
}

fn load_model(dir: &Path) -> Result<ParakeetTDT, String> {
    // Half the cores: quick enough to read a minute of speech in a second or two, without starving the PC.
    let threads = thread::available_parallelism().map(|n| n.get() / 2).unwrap_or(2).clamp(1, 8);
    let t0 = Instant::now();
    let env = ort_environment()?;
    let config = ExecutionConfig::new().with_environment(env).with_intra_threads(threads);
    let mut asr = ParakeetTDT::from_pretrained(dir, Some(config)).map_err(|e| e.to_string())?;
    // One short warm-up run, so the first real request doesn't pay for ONNX Runtime's setup.
    let _ = asr.transcribe_samples(vec![0.0; RATE as usize / 2], RATE, 1, None);
    log(&format!("model ready in {:.1}s ({threads} threads)", t0.elapsed().as_secs_f64()));
    Ok(asr)
}

fn transcribe(asr: &mut ParakeetTDT, audio: Vec<f32>) -> String {
    if audio.len() < RATE as usize / 5 {
        return String::new();
    }
    match asr.transcribe_samples(audio, RATE, 1, None) {
        Ok(r) => r.text.split_whitespace().collect::<Vec<_>>().join(" "),
        Err(e) => {
            log(&format!("transcribe: {e}"));
            String::new()
        }
    }
}

fn spawn_engine(dir: PathBuf, tx: Sender<Ev>) -> (Sender<Job>, thread::JoinHandle<()>) {
    let (jtx, jrx) = mpsc::channel::<Job>();
    let handle = thread::spawn(move || {
        let mut asr = match load_model(&dir) {
            Ok(a) => a,
            Err(e) => {
                log(&format!("model failed to load: {e}"));
                let _ = tx.send(Ev::EngineFailed(e));
                return;
            }
        };
        while let Ok(first) = jrx.recv() {
            // Only the newest live read matters; a closing read always runs.
            let mut jobs = vec![first];
            jobs.extend(jrx.try_iter());
            let job = match jobs.iter().rposition(|j| j.last) {
                Some(i) => jobs.swap_remove(i),
                None => jobs.pop().expect("at least one job"),
            };
            let text = transcribe(&mut asr, job.audio);
            if tx.send(Ev::Text { take: job.take, text, last: job.last }).is_err() {
                return;
            }
        }
    });
    (jtx, handle)
}

// ---------- the talk session (port of the Voice class in voice/main.swift) ----------

#[derive(Clone, Copy, PartialEq, Debug)]
enum Phase {
    Idle,
    Armed,
    Holding,
    HandsFree,
    Finishing,
}

const TAP_LIMIT: f64 = 0.25;
// A release must last this long to count, so one glitchy frame of key state can't end a session.
const RELEASE_DEBOUNCE: f64 = 0.09;
const PAUSE_ENDS: f64 = 1.5;
const MAX_SESSION: f64 = 60.0;
// Keep the mic open a moment after release so a word said while letting go isn't clipped.
const TAIL: f64 = 0.3;
const FINAL_TIMEOUT: f64 = 30.0;
const READ_EVERY: f64 = 0.8;
// Parakeet makes up words ("Thank you.") from silence, so a take is only read once the mic heard a voice:
// about -49 dBFS, above room noise and below quiet speech.
const SPEECH_LEVEL: f64 = 0.15;
// Unload the on-device speech model after this many idle seconds to reclaim RAM (0 disables).
const DEFAULT_IDLE_UNLOAD_SECS: f64 = 90.0;

struct Voice {
    phase: Phase,
    chord: u8,
    chord_at: f64,
    listen_at: f64,
    heard_at: f64,
    voice_at: f64,
    level_at: f64,
    released_at: Option<f64>,
    blocked: bool,
    prev_chord: bool,
    report_empty: bool,
    spoke: bool,
    best: String,
    // Each session gets a new take number; results for older takes are ignored.
    take: u64,
    buf: Arc<Mutex<Vec<f32>>>,
    // The microphone the user picked (None: the system default). It's asked for by name on every take, so a device
    // that comes back is used again, and one that's gone falls back to the default instead of breaking listening.
    mic: Option<String>,
    source: Option<Source>,
    model_dir: Option<PathBuf>,
    engine: Option<Sender<Job>>,
    engine_thread: Option<thread::JoinHandle<()>>,
    engine_error: Option<String>,
    idle_unload_secs: f64,
    last_active_at: f64,
    tts_speaking: bool,
    reading: bool,
    read_at: f64,
    read_len: usize,
    tail_until: Option<f64>,
    final_until: Option<f64>,
    test_audio: Option<PathBuf>,
    ink: ink::Ink,
    // Whether this take's audio rides along with its final message, and the take's WAV while it finishes (for
    // hearing that happens elsewhere: Gemini's transcription). Off by default: the default is on-device only.
    take_audio: bool,
    take_wav: Option<String>,
    // Mute the default output while a take records (the app's "Mute while JARVIS talks" setting): music or a
    // video then doesn't drown out the speaker or end up in the transcript. Only what this helper muted is put
    // back, and never a sink the user muted by hand. The two fn fields are how the tests replace pactl.
    mute_output: bool,
    output_muted: bool,
    speaker_set: fn(bool) -> bool,
    speaker_muted: fn() -> Option<bool>,
    // Live Screen Call continuous 16 kHz PCM streaming mode (mutually exclusive with turn-based dictation).
    streaming: bool,
    stream_chunk_ms: u32,
    tx: Sender<Ev>,
    t0: Instant,
}

impl Voice {
    fn new(engine: Option<Sender<Job>>, test_audio: Option<PathBuf>, tx: Sender<Ev>, mic: Option<String>) -> Voice {
        Voice {
            phase: Phase::Idle,
            chord: keys::mask(&["control".into(), "option".into()]).expect("default chord"),
            chord_at: 0.0,
            listen_at: 0.0,
            heard_at: 0.0,
            voice_at: 0.0,
            level_at: 0.0,
            released_at: None,
            blocked: false,
            prev_chord: false,
            report_empty: false,
            spoke: false,
            best: String::new(),
            take: 0,
            buf: Arc::new(Mutex::new(Vec::new())),
            mic,
            source: None,
            model_dir: None,
            engine,
            engine_thread: None,
            engine_error: None,
            idle_unload_secs: DEFAULT_IDLE_UNLOAD_SECS,
            last_active_at: 0.0,
            tts_speaking: false,
            reading: false,
            read_at: 0.0,
            read_len: 0,
            tail_until: None,
            final_until: None,
            test_audio,
            ink: ink::Ink::default(),
            take_audio: false,
            take_wav: None,
            mute_output: false,
            output_muted: false,
            speaker_set: platform_speaker_set,
            speaker_muted: platform_speaker_muted,
            streaming: false,
            stream_chunk_ms: audio::DEFAULT_STREAM_CHUNK_MS,
            tx,
            t0: Instant::now(),
        }
    }

    fn set_model_dir(&mut self, dir: Option<PathBuf>) {
        self.model_dir = dir;
    }

    fn has_model(&self) -> bool {
        self.engine.is_some() || self.model_dir.as_ref().is_some_and(|d| model_present(d))
    }

    /// Lazily spawn the local STT worker thread on demand so idle RAM stays minimal.
    fn ensure_engine(&mut self) -> bool {
        if self.engine.is_some() {
            return true;
        }
        let Some(dir) = self.model_dir.clone().filter(|d| model_present(d)) else {
            return false;
        };
        if let Some(h) = self.engine_thread.take() {
            let _ = h.join();
        }
        let (jobs, handle) = spawn_engine(dir, self.tx.clone());
        self.engine = Some(jobs);
        self.engine_thread = Some(handle);
        self.engine_error = None;
        self.last_active_at = self.now();
        emit(json!({ "type": "model_state", "loaded": true, "reason": "demand" }));
        true
    }

    /// Drop the local STT worker so ONNX Runtime releases model RAM while idle.
    fn unload_engine(&mut self, reason: &str) -> bool {
        if self.engine.is_none() || self.phase != Phase::Idle || self.streaming {
            return false;
        }
        self.engine = None;
        if let Some(h) = self.engine_thread.take() {
            let _ = h.join();
        }
        log(&format!("speech model unloaded ({reason})"));
        emit(json!({ "type": "model_state", "loaded": false, "reason": reason }));
        true
    }

    /// Hand each take's audio over (or stop): the app says this when the user picks a hearing service that runs
    /// elsewhere. Nothing is recorded differently; the take is simply kept once more, as a WAV.
    fn set_take_audio(&mut self, on: bool) {
        self.take_audio = on;
        if !on {
            self.take_wav = None;
        }
    }

    fn now(&self) -> f64 {
        self.t0.elapsed().as_secs_f64()
    }

    fn set_chord(&mut self, names: &[String]) {
        let Some(m) = keys::mask(names) else { return log(&format!("ignored chord {names:?}")) };
        if self.phase != Phase::Idle {
            self.cancel();
        }
        self.chord = m;
        self.blocked = true;
        log(&format!("talk chord: {}", names.join("+")));
    }

    fn tick(&mut self) {
        if self.streaming {
            return;
        }
        let now = self.now();
        self.tick_keys(now);
        self.ink.set_armed(matches!(self.phase, Phase::Armed | Phase::Holding), now);
        self.ink.follow(now);
        match self.phase {
            Phase::Idle => {
                if self.engine.is_some() && self.idle_unload_secs > 0.0 && now - self.last_active_at >= self.idle_unload_secs {
                    self.unload_engine("idle");
                }
            }
            Phase::Holding | Phase::HandsFree => self.maybe_read(now),
            Phase::Finishing => {
                if self.tail_until.is_some_and(|t| now >= t) {
                    self.tail_until = None;
                    self.close_take(now);
                } else if self.final_until.is_some_and(|t| now >= t) {
                    log("final read timed out");
                    self.finalize();
                }
            }
            _ => {}
        }
    }

    fn tick_keys(&mut self, now: f64) {
        let f = keys::held();
        let held = f.mods & self.chord;
        let down = held == self.chord; // once talking, a stray extra modifier doesn't count as letting go
        let extra = f.mods & !self.chord != 0 || f.altgr;
        let chord = down && !extra;
        let prev = self.prev_chord;
        self.prev_chord = chord;
        if held == 0 {
            self.blocked = false;
        }
        let released = if down {
            self.released_at = None;
            false
        } else {
            let at = *self.released_at.get_or_insert(now);
            now - at >= RELEASE_DEBOUNCE
        };

        match self.phase {
            Phase::Idle => {
                if chord && !prev && !self.blocked {
                    self.arm(now);
                }
            }
            Phase::Armed => {
                // Only the first moment decides shortcut vs. talk: the chord plus a key or another modifier is a shortcut.
                if down && (extra || keys::other_key_down()) {
                    log("not a talk: the chord was part of a shortcut");
                    self.cancel();
                    self.blocked = true;
                } else if released {
                    self.phase = Phase::HandsFree;
                    self.show_listening("handsfree", now);
                } else if down && now - self.chord_at >= TAP_LIMIT {
                    self.phase = Phase::Holding;
                    self.show_listening("hold", now);
                }
            }
            Phase::Holding => {
                if released {
                    self.end("released", now);
                    self.finish();
                } else if now - self.listen_at > MAX_SESSION {
                    self.end("max length", now);
                    self.finish();
                }
            }
            Phase::HandsFree => {
                // Pressing again switches to push-to-talk; letting go then sends.
                if chord && !prev && !self.blocked {
                    self.phase = Phase::Holding;
                    self.released_at = None;
                    return;
                }
                let quiet = now - self.heard_at.max(self.voice_at);
                if !self.best.is_empty() && quiet > PAUSE_ENDS {
                    self.end("pause", now);
                    self.finish();
                } else if self.best.is_empty() && !self.reading && now - self.listen_at > 8.0 && now - self.voice_at > PAUSE_ENDS {
                    self.end("nothing heard", now);
                    self.cancel();
                } else if now - self.listen_at > MAX_SESSION {
                    self.end("max length", now);
                    self.finish();
                }
            }
            Phase::Finishing => {}
        }
    }

    fn end(&self, why: &str, now: f64) {
        log(&format!("session end: {why} after {:.1}s", now - self.listen_at));
    }

    fn arm(&mut self, now: f64) {
        self.phase = Phase::Armed;
        self.chord_at = now;
        self.last_active_at = now;
        self.best.clear();
        self.spoke = false;
        self.take += 1;
        self.reading = false;
        self.read_len = 0;
        self.ensure_engine();
        // Start the mic now so the first word isn't lost (a shortcut cancels it a moment later).
        if self.engine.is_some() && keys::mic_allowed() {
            self.start_audio();
        }
    }

    fn show_listening(&mut self, mode: &str, now: f64) {
        self.listen_at = now;
        self.heard_at = now;
        self.voice_at = now;
        self.read_at = now;
        self.last_active_at = now;
        self.ensure_engine();
        // No speech model is fine when the take is handed over: the words are written down somewhere else, and
        // this is only the recorder.
        if self.engine.is_none() && !self.take_audio {
            let code = if self.engine_error.is_some() { "recognition" } else { "model_missing" };
            emit(json!({ "type": "error", "code": code, "message": self.engine_error.clone().unwrap_or_default() }));
            return self.cancel();
        }
        if !keys::mic_allowed() {
            emit(json!({ "type": "error", "code": "permission", "what": "microphone" }));
            return self.cancel();
        }
        if self.source.is_none() {
            self.start_audio();
            if self.phase == Phase::Idle {
                return;
            }
        }
        emit(json!({ "type": "state", "state": "listening", "mode": mode }));
        if !self.best.is_empty() {
            emit(json!({ "type": "partial", "text": self.best }));
        }
    }

    fn start_audio(&mut self) {
        self.buf.lock().unwrap().clear();
        let sink = Sink::new(self.buf.clone(), self.tx.clone());
        let picked = self.mic.clone();
        let started = match &self.test_audio {
            Some(p) => audio::play_file(p, sink).map_err(|e| MicError::new("failed", e)),
            None => audio::open_mic(sink, picked.as_deref()),
        };
        match started {
            Ok((s, info)) => {
                // Which microphone is really recording, and whether it's the one picked (the panel shows this).
                emit(json!({
                    "type": "mic",
                    "state": if info.wanted.is_none() { "default" } else if info.fallback { "fallback" } else { "picked" },
                    "name": info.used, "wanted": info.wanted,
                }));
                self.source = Some(s);
                self.mute_output_for_take();
            }
            Err(e) => {
                log(&format!("audio: {} ({})", e.detail, e.reason));
                emit(mic_error(&e));
                self.cancel();
            }
        }
    }

    /// The panel picked another microphone ("" for the system default). A take under way moves to it at once.
    fn set_mic(&mut self, name: Option<String>) {
        let name = name.map(|n| n.trim().to_owned()).filter(|n| !n.is_empty());
        if name == self.mic {
            return;
        }
        log(&format!("mic: {}", name.as_deref().unwrap_or("default")));
        self.mic = name;
        if self.streaming {
            let chunk_ms = self.stream_chunk_ms;
            self.stop_audio();
            self.open_stream_audio(chunk_ms);
        } else if matches!(self.phase, Phase::Armed | Phase::Holding | Phase::HandsFree) && self.source.is_some() {
            // The take keeps what it has; the rest comes from the new device.
            self.stop_audio();
            self.start_audio();
        } else {
            // Not listening: nothing to open, but the panel's status should say what will be used.
            emit(json!({ "type": "mic", "state": if self.mic.is_none() { "default" } else { "saved" }, "name": self.mic.clone().unwrap_or_default(), "wanted": self.mic.clone() }));
        }
    }

    fn open_stream_audio(&mut self, chunk_ms: u32) {
        let sink = Sink::streaming(self.tx.clone(), chunk_ms);
        let picked = self.mic.clone();
        let started = match &self.test_audio {
            Some(p) => audio::play_file(p, sink).map_err(|e| MicError::new("failed", e)),
            None => audio::open_mic(sink, picked.as_deref()),
        };
        match started {
            Ok((s, info)) => {
                self.source = Some(s);
                self.streaming = true;
                self.stream_chunk_ms = chunk_ms;
                emit(json!({
                    "type": "stream_state",
                    "active": true,
                    "rate": RATE,
                    "chunkMs": chunk_ms,
                    "device": info.used,
                }));
            }
            Err(e) => {
                log(&format!("live stream audio: {} ({})", e.detail, e.reason));
                self.streaming = false;
                self.stop_audio();
                emit(json!({ "type": "stream_error", "reason": e.reason, "message": e.detail }));
                emit(json!({ "type": "stream_state", "active": false }));
            }
        }
    }

    fn stream_start(&mut self, chunk_ms: u32) {
        let chunk_ms = audio::clamp_chunk_ms(chunk_ms);
        if self.phase != Phase::Idle {
            self.cancel();
        }
        if self.streaming {
            self.stop_audio();
            self.streaming = false;
        }
        if !keys::mic_allowed() && self.test_audio.is_none() {
            emit(json!({ "type": "stream_error", "reason": "blocked", "message": "Microphone permission denied" }));
            emit(json!({ "type": "stream_state", "active": false }));
            return;
        }
        self.open_stream_audio(chunk_ms);
    }

    fn stream_stop(&mut self) {
        if !self.streaming && self.source.is_none() {
            emit(json!({ "type": "stream_state", "active": false }));
            return;
        }
        self.stop_audio();
        self.streaming = false;
        emit(json!({ "type": "stream_state", "active": false }));
    }

    fn stop_audio(&mut self) {
        self.source = None;
        self.unmute_output();
    }

    /// The app's speaker-mute setting. Turning it off puts back what a take muted.
    fn set_mute_output(&mut self, on: bool) {
        self.mute_output = on;
        if !on {
            self.unmute_output();
        }
    }

    /// Silence the default output while this take records, when the setting is on. Says nothing happened when
    /// the desktop has no pactl: listening still works, it is only quieter for the speaker.
    fn mute_output_for_take(&mut self) {
        // Already muted (by the user or a previous take): nothing to mute, and nothing of ours to put back.
        if !self.mute_output || self.output_muted || (self.speaker_muted)() == Some(true) {
            return;
        }
        if (self.speaker_set)(true) {
            self.output_muted = true;
            log("output muted while listening");
        }
    }

    /// Put back output this helper muted, and only if it is still muted: the user may have unmuted it by hand.
    fn unmute_output(&mut self) {
        if !self.output_muted {
            return;
        }
        self.output_muted = false;
        if (self.speaker_muted)() != Some(false) && (self.speaker_set)(false) {
            log("output restored");
        }
    }

    // While listening: re-read the whole take now and then, for live text and pause detection.
    fn maybe_read(&mut self, now: f64) {
        let Some(engine) = &self.engine else { return };
        if !self.spoke || self.reading || now - self.read_at < READ_EVERY {
            return;
        }
        let audio = self.buf.lock().unwrap().clone();
        if audio.len() < RATE as usize / 2 || audio.len() < self.read_len + RATE as usize * 3 / 10 {
            return;
        }
        self.read_at = now;
        self.read_len = audio.len();
        self.reading = engine.send(Job { take: self.take, audio, last: false }).is_ok();
    }

    fn finish(&mut self) {
        if !matches!(self.phase, Phase::Armed | Phase::Holding | Phase::HandsFree) {
            return;
        }
        let shown = self.phase != Phase::Armed;
        self.report_empty = shown;
        self.phase = Phase::Finishing;
        self.ink.capture(self.now());
        if shown {
            emit(json!({ "type": "state", "state": "processing" }));
        }
        if self.source.is_none() {
            return self.finalize();
        }
        self.tail_until = Some(self.now() + TAIL);
    }

    // Mic off, then one last read of the whole take; its result ends the session.
    fn close_take(&mut self, now: f64) {
        self.stop_audio();
        let audio = std::mem::take(&mut *self.buf.lock().unwrap());
        // The take as a WAV, before it's read here, when something else is going to hear it. Its silent ends are
        // trimmed, so a long quiet take isn't uploaded as mostly silence.
        self.take_wav = if self.take_audio {
            let words = trim_take(&audio, RATE);
            (!words.is_empty()).then(|| base64(&wav_bytes(words, RATE)))
        } else {
            None
        };
        match &self.engine {
            Some(engine) if self.spoke && engine.send(Job { take: self.take, audio, last: true }).is_ok() => self.final_until = Some(now + FINAL_TIMEOUT),
            _ => self.finalize(),
        }
    }

    fn on_text(&mut self, take: u64, text: String, last: bool) {
        if take != self.take {
            return;
        }
        if !last {
            self.reading = false;
        }
        // A closing read that came back empty keeps whatever the live reads heard.
        if !text.is_empty() && text != self.best {
            self.best = text;
            self.heard_at = self.now();
            if !matches!(self.phase, Phase::Idle | Phase::Armed) {
                emit(json!({ "type": "partial", "text": self.best }));
            }
        }
        if last && self.phase == Phase::Finishing {
            self.finalize();
        }
    }

    fn on_level(&mut self, v: f64) {
        let now = self.now();
        // Suppress TTS playback echo during hands-free listening so JARVIS never triggers itself.
        let suppress_echo = self.tts_speaking && self.phase == Phase::HandsFree;
        if !suppress_echo {
            if v > 0.2 {
                self.voice_at = now;
            }
            if v > SPEECH_LEVEL && self.phase != Phase::Idle {
                self.spoke = true;
            }
        }
        if !matches!(self.phase, Phase::Holding | Phase::HandsFree) || now - self.level_at < 0.05 {
            return;
        }
        self.level_at = now;
        emit(json!({ "type": "level", "v": (v * 100.0).round() / 100.0 }));
    }

    fn finalize(&mut self) {
        if self.phase != Phase::Finishing {
            return;
        }
        self.stop_audio();
        self.tail_until = None;
        self.final_until = None;
        self.take += 1;
        self.phase = Phase::Idle;
        self.last_active_at = self.now();
        let text = self.best.trim().to_string();
        let area = self.ink.take();
        // A take with no words of its own can still be worth sending: its audio is what someone else reads.
        let handed_over = self.take_wav.is_some();
        if !text.is_empty() || handed_over {
            // What was circled on screen while talking rides along with the words, and so does the take's audio
            // when the app asked for it (a hearing service that runs elsewhere reads it too).
            let mut msg = json!({ "type": "final", "text": text });
            if let Some(a) = area {
                msg["area"] = a;
                log("sent what was said, with the circled area");
            }
            if let Some(audio) = self.take_wav.take() {
                msg["audio"] = json!(audio);
                msg["rate"] = json!(RATE);
                log("sent the take's audio with it");
            }
            emit(msg);
        } else if let Some(f) = area.as_ref().and_then(|a| a["file"].as_str()) {
            // Circled something but said nothing: drop it quietly (no "I didn't hear you").
            let _ = std::fs::remove_file(f);
            log("nothing said, dropped the circled area");
            self.report_empty = false;
        }
        emit(json!({ "type": "state", "state": "idle" }));
        // Listened but got no words (and nothing was handed over): say so instead of closing silently.
        if text.is_empty() && !handed_over && self.report_empty {
            emit(json!({ "type": "error", "code": "nothing_heard", "spoke": self.voice_at > self.listen_at + 0.05 }));
        }
        self.report_empty = false;
    }

    fn cancel(&mut self) {
        self.stop_audio();
        self.buf.lock().unwrap().clear();
        self.take_wav = None;
        self.tail_until = None;
        self.final_until = None;
        self.take += 1;
        self.reading = false;
        self.phase = Phase::Idle;
        self.report_empty = false;
        let now = self.now();
        self.last_active_at = now;
        self.ink.clear(now);
        emit(json!({ "type": "state", "state": "idle", "cancelled": true }));
    }

    /// Start listening hands-free without a key press (after an area snap). Ends on a pause or a tap.
    fn listen_now(&mut self) {
        if self.streaming {
            return;
        }
        self.take_wav = None;
        if self.phase != Phase::Idle {
            return;
        }
        let now = self.now();
        self.arm(now);
        self.phase = Phase::HandsFree;
        self.blocked = true; // the snap shortcut's keys may still be held: don't read them as a tap
        self.show_listening("handsfree", now);
    }

    /// The talk shortcut where the keys can't be watched (`roamies --talk`): the first one starts listening
    /// hands-free, the next one sends what was said (so does a pause).
    fn toggle(&mut self) {
        if self.streaming {
            return;
        }
        match self.phase {
            Phase::Idle => self.listen_now(),
            Phase::Armed | Phase::Holding | Phase::HandsFree => {
                let now = self.now();
                self.end("toggled", now);
                self.finish();
            }
            Phase::Finishing => {}
        }
    }

    /// Talk key released: if held (>= 0.35 s) end and send right away; a quick tap stays in HandsFree mode
    /// (ends on a speech pause or a second press).
    fn end_now(&mut self) {
        if self.streaming {
            return;
        }
        if matches!(self.phase, Phase::Armed | Phase::Holding | Phase::HandsFree) {
            let now = self.now();
            if now - self.listen_at >= 0.35 {
                self.end("released", now);
                self.finish();
            }
        }
    }

    /// Talk key pressed: starts listening when idle, or ends & sends if already listening (hands-free second tap).
    fn talk_press(&mut self) {
        self.toggle();
    }

    /// Roamies saw its show/hide shortcut: that chord press was a shortcut, not a request to talk.
    fn external_cancel(&mut self) {
        if matches!(self.phase, Phase::Armed | Phase::Holding | Phase::HandsFree) {
            self.cancel();
        }
        self.blocked = true;
    }

    /// Returns true when Roamies has gone (stdin closed) and the helper should exit.
    fn handle(&mut self, ev: Ev) -> bool {
        match ev {
            Ev::Cmd(msg) => match msg.get("cmd").and_then(Value::as_str) {
                Some("cancel") => self.external_cancel(),
                Some("listen") => self.listen_now(),
                Some("end") => self.end_now(),
                Some("talk_press") => self.talk_press(),
                Some("toggle") => self.toggle(),
                Some("chord") => {
                    let mods: Vec<String> = msg.get("mods").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect()).unwrap_or_default();
                    self.set_chord(&mods);
                }
                Some("mic") => self.set_mic(msg.get("name").and_then(Value::as_str).map(str::to_owned)),
                Some("audio") => self.set_take_audio(msg.get("on").and_then(Value::as_bool) == Some(true)),
                Some("mute") => self.set_mute_output(msg.get("on").and_then(Value::as_bool).unwrap_or(false)),
                Some("stream_start") => self.stream_start(parse_stream_chunk_ms(&msg)),
                Some("stream_stop") => self.stream_stop(),
                Some("tts_speaking") => {
                    self.tts_speaking = msg.get("on").and_then(Value::as_bool) == Some(true);
                }
                Some("unload") => {
                    self.unload_engine("manual");
                }
                Some("idle_unload") => {
                    if let Some(secs) = msg.get("secs").and_then(Value::as_f64) {
                        self.idle_unload_secs = secs.max(0.0);
                    }
                }
                // The chime (sound) is macOS-only for now; any other command is ignored rather than fatal.
                _ => {}
            },
            Ev::StdinClosed => {
                if self.streaming {
                    self.stream_stop();
                } else {
                    self.stop_audio();
                }
                return true;
            }
            Ev::Level(v) => self.on_level(v),
            Ev::StreamChunk { pcm_s16le, level } => {
                if self.streaming {
                    emit(json!({
                        "type": "stream_chunk",
                        "pcm": base64(&pcm_s16le),
                        "level": (level * 100.0).round() / 100.0,
                    }));
                }
            }
            Ev::AudioFailed(e) => {
                log(&format!("audio stream: {} ({})", e.detail, e.reason));
                if self.streaming {
                    self.stop_audio();
                    self.streaming = false;
                    emit(json!({ "type": "stream_error", "reason": e.reason, "message": e.detail }));
                    emit(json!({ "type": "stream_state", "active": false }));
                } else if matches!(self.phase, Phase::Armed | Phase::Holding | Phase::HandsFree) {
                    emit(mic_error(&e));
                    self.cancel();
                }
            }
            Ev::Text { take, text, last } => self.on_text(take, text, last),
            Ev::EngineFailed(e) => {
                self.engine = None;
                self.engine_error = Some(e);
            }
        }
        false
    }
}

impl Drop for Voice {
    fn drop(&mut self) {
        self.unmute_output();
    }
}

// ---------- the take, as audio ----------
// Only used when something elsewhere is going to hear it (Gemini): a base64 WAV, 16-bit mono at the mic's rate,
// with the silent ends trimmed. Nothing here is logged: the audio is the user's voice.
const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let n = ((chunk[0] as u32) << 16)
            | ((*chunk.get(1).unwrap_or(&0) as u32) << 8)
            | (*chunk.get(2).unwrap_or(&0) as u32);
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
}

/// The take without its silent ends (a little kept either side): a speech model invents words from a long silence.
fn trim_take(samples: &[f32], rate: u32) -> &[f32] {
    let loud = |v: f32| v.abs() >= 0.012;
    let mut a = 0;
    let mut b = samples.len();
    while a < b && !loud(samples[a]) {
        a += 1;
    }
    if a == b {
        return &samples[0..0];
    }
    while b > a + 1 && !loud(samples[b - 1]) {
        b -= 1;
    }
    let pad = (rate as f32 * 0.18) as usize;
    &samples[a.saturating_sub(pad)..(b + pad).min(samples.len())]
}

fn wav_bytes(samples: &[f32], rate: u32) -> Vec<u8> {
    let n = samples.len() as u32;
    let mut out = Vec::with_capacity(44 + (n as usize) * 2);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + n * 2).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(n * 2).to_le_bytes());
    for s in samples {
        out.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes());
    }
    out
}

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--perms") {
        emit(json!({ "type": "perms", "mic": if keys::mic_allowed() { "granted" } else { "denied" }, "input": audio::has_input() }));
        return;
    }
    if args.iter().any(|a| a == "--devices") {
        let mut v = audio::devices();
        v["mic_allowed"] = json!(keys::mic_allowed());
        emit(v);
        return;
    }
    // Which microphone a take would record from, and how loud it was: the whole input path, no model, no window.
    if let Some(secs) = arg(&args, "--record") {
        let secs: f64 = secs.parse().unwrap_or(2.0);
        let out = arg(&args, "--out").map(PathBuf::from).unwrap_or_else(|| std::env::temp_dir().join("roamies-mic.wav"));
        match audio::record(secs, arg(&args, "--mic").as_deref(), &out) {
            Ok(v) => emit(v),
            Err(e) => {
                emit(json!({ "type": "record", "error": e.detail, "reason": e.reason }));
                std::process::exit(1);
            }
        }
        return;
    }
    let model = arg(&args, "--model").map(PathBuf::from);
    // Cursor positions and captures in real pixels on every monitor (ink.rs turns them into screen points).
    #[cfg(windows)]
    // SAFETY: a plain call at startup, before any window or thread exists.
    unsafe {
        windows_sys::Win32::UI::HiDpi::SetProcessDpiAwarenessContext(windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }

    if let Some(wav) = arg(&args, "--transcribe") {
        let dir = model.expect("--transcribe needs --model <dir>");
        let mut asr = load_model(&dir).unwrap_or_else(|e| panic!("model: {e}"));
        let (samples, rate) = audio::read_wav(Path::new(&wav)).unwrap_or_else(|e| panic!("{wav}: {e}"));
        let t0 = Instant::now();
        let text = transcribe(&mut asr, samples.clone());
        emit(json!({ "text": text, "seconds": (t0.elapsed().as_secs_f64() * 100.0).round() / 100.0, "audio": samples.len() as f64 / rate as f64 }));
        return;
    }

    let (tx, rx): (Sender<Ev>, Receiver<Ev>) = mpsc::channel();
    let mut voice = Voice::new(None, arg(&args, "--test-audio").map(PathBuf::from), tx.clone(), arg(&args, "--mic"));
    if let Some(dir) = model {
        if model_present(&dir) {
            // Lazy load on first take so idle RAM stays minimal on 8 GiB machines.
            voice.set_model_dir(Some(dir));
        } else {
            log("speech model not downloaded yet");
        }
    } else {
        log("speech model not downloaded yet");
    }
    if let Some(secs) = arg(&args, "--idle-unload").and_then(|s| s.parse::<f64>().ok()) {
        voice.idle_unload_secs = secs.max(0.0);
    }
    voice.set_take_audio(args.iter().any(|a| a == "--take-audio"));
    if let Some(c) = arg(&args, "--chord") {
        voice.set_chord(&c.split(',').map(str::to_owned).collect::<Vec<_>>());
    }

    let stdin_tx = tx.clone();
    thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                let _ = stdin_tx.send(Ev::Cmd(v));
            }
        }
        let _ = stdin_tx.send(Ev::StdinClosed);
    });

    emit(json!({ "type": "ready", "engine": "parakeet", "model": voice.has_model(), "loaded": voice.engine.is_some() }));
    loop {
        let timeout = if voice.phase == Phase::Idle {
            if keys::can_watch_keys() {
                Duration::from_millis(35)
            } else {
                Duration::from_millis(250)
            }
        } else {
            Duration::from_millis(16)
        };
        let quit = match rx.recv_timeout(timeout) {
            Ok(ev) => {
                let mut quit = voice.handle(ev);
                while let Ok(ev) = rx.try_recv() {
                    quit |= voice.handle(ev);
                }
                quit
            }
            Err(RecvTimeoutError::Timeout) => false,
            Err(RecvTimeoutError::Disconnected) => true,
        };
        if quit {
            break;
        }
        voice.tick();
    }
    // Let the engine thread finish (a model still loading included) before exiting: tearing ONNX Runtime
    // down under it crashes.
    let engine_thread = voice.engine_thread.take();
    drop(voice);
    if let Some(h) = engine_thread {
        let _ = h.join();
    }
}

/// Mute or unmute the default output. Linux goes through pactl, which PipeWire and PulseAudio both answer;
/// other platforms have no equivalent wired up yet and report that nothing was done.
fn platform_speaker_set(on: bool) -> bool {
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("pactl")
            .args(["set-sink-mute", "@DEFAULT_SINK@", if on { "1" } else { "0" }])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = on;
        false
    }
}

/// Whether the default output is muted now: Some(true/false) when the desktop can tell, None when it cannot.
fn platform_speaker_muted() -> Option<bool> {
    #[cfg(target_os = "linux")]
    {
        let out = std::process::Command::new("pactl")
            .args(["get-sink-mute", "@DEFAULT_SINK@"])
            .stderr(std::process::Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout).to_lowercase();
        if text.contains("yes") {
            Some(true)
        } else if text.contains("no") {
            Some(false)
        } else {
            None
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A Voice with a stand-in engine (the test reads its jobs) and a short WAV in place of the microphone.
    fn voice() -> (Voice, Receiver<Job>, PathBuf) {
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let wav = std::env::temp_dir().join(format!("roamies-voice-test-{}-{}.wav", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        let spec = hound::WavSpec { channels: 1, sample_rate: RATE, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
        let mut w = hound::WavWriter::create(&wav, spec).expect("test wav");
        for i in 0..RATE / 2 {
            w.write_sample(((i as f32 * 0.2).sin() * 8000.0) as i16).expect("sample");
        }
        w.finalize().expect("wav written");
        let (jobs, jrx) = mpsc::channel();
        let (tx, _events) = mpsc::channel();
        (Voice::new(Some(jobs), Some(wav.clone()), tx, None), jrx, wav)
    }

    #[test]
    fn toggle_starts_a_take_and_the_next_one_sends_it() {
        let (mut v, jobs, wav) = voice();
        v.toggle();
        assert_eq!(v.phase, Phase::HandsFree, "the first toggle listens hands-free");
        assert!(v.source.is_some(), "the microphone is on");
        v.on_level(0.5);
        v.on_text(v.take, "hello there".into(), false);
        v.toggle();
        assert_eq!(v.phase, Phase::Finishing, "the second toggle ends the take");
        v.toggle();
        assert_eq!(v.phase, Phase::Finishing, "a third one while it finishes changes nothing");
        // The mic's tail is over: the whole take goes for one last read.
        v.tail_until = Some(0.0);
        v.tick();
        let job = jobs.try_recv().expect("a closing read");
        assert!(job.last && job.take == v.take);
        assert!(v.source.is_none(), "the microphone is off");
        v.on_text(job.take, "hello there friend".into(), true);
        assert_eq!(v.phase, Phase::Idle);
        assert_eq!(v.best, "hello there friend");
        // And it's ready to go again.
        v.toggle();
        assert_eq!(v.phase, Phase::HandsFree);
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn toggle_without_a_speech_model_stays_idle() {
        let (tx, _events) = mpsc::channel();
        let mut v = Voice::new(None, None, tx, None);
        v.toggle();
        assert_eq!(v.phase, Phase::Idle);
        assert!(v.source.is_none());
    }

    #[test]
    fn a_toggled_take_with_nothing_said_ends_without_a_read() {
        let (mut v, jobs, wav) = voice();
        v.toggle();
        v.toggle();
        v.tail_until = Some(0.0);
        v.tick();
        assert!(jobs.try_recv().is_err(), "silence isn't read (Parakeet makes words up from it)");
        assert_eq!(v.phase, Phase::Idle);
        let _ = std::fs::remove_file(wav);
    }

    // The panel's pick: kept for the next take, blank means the system default again, and it's trimmed.
    #[test]
    fn the_mic_pick_is_kept_and_cleared() {
        let (tx, _events) = mpsc::channel();
        let mut v = Voice::new(None, None, tx, Some("Pro 10s".into()));
        v.handle(Ev::Cmd(json!({ "cmd": "mic", "name": " Unknown Studio Mic " })));
        assert_eq!(v.mic.as_deref(), Some("Unknown Studio Mic"));
        v.handle(Ev::Cmd(json!({ "cmd": "mic", "name": "  " })));
        assert_eq!(v.mic, None, "blank means the system default");
    }

    // "Mute while JARVIS talks" now reaches this helper: the output is muted for the take and put back after it,
    // and only output the helper muted is unmuted (a sink the user muted by hand stays muted).
    #[test]
    fn the_setting_mutes_the_output_for_the_take_and_restores_it() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        static NOW_MUTED: AtomicBool = AtomicBool::new(false);
        static CALLS: AtomicUsize = AtomicUsize::new(0);
        static USER_MUTED: AtomicBool = AtomicBool::new(false);
        fn set(on: bool) -> bool {
            CALLS.fetch_add(1, Ordering::SeqCst);
            NOW_MUTED.store(on, Ordering::SeqCst);
            true
        }
        fn muted() -> Option<bool> {
            Some(NOW_MUTED.load(Ordering::SeqCst) || USER_MUTED.load(Ordering::SeqCst))
        }
        let (mut v, _jobs, wav) = voice();
        v.speaker_set = set;
        v.speaker_muted = muted;
        v.handle(Ev::Cmd(json!({ "cmd": "mute", "on": true })));
        v.toggle();
        assert!(NOW_MUTED.load(Ordering::SeqCst), "the output is muted while the take records");
        v.cancel();
        assert!(!NOW_MUTED.load(Ordering::SeqCst), "and put back when the take ends");
        let calls = CALLS.load(Ordering::SeqCst);
        // A sink the user muted by hand is never touched by the helper.
        USER_MUTED.store(true, Ordering::SeqCst);
        v.toggle();
        v.cancel();
        assert_eq!(CALLS.load(Ordering::SeqCst), calls, "a sink the user muted is never touched");
        assert!(USER_MUTED.load(Ordering::SeqCst) && !NOW_MUTED.load(Ordering::SeqCst), "the user's own mute stays");
        // The setting off means no muting at all.
        USER_MUTED.store(false, Ordering::SeqCst);
        v.handle(Ev::Cmd(json!({ "cmd": "mute", "on": false })));
        let calls = CALLS.load(Ordering::SeqCst);
        v.toggle();
        v.cancel();
        assert_eq!(CALLS.load(Ordering::SeqCst), calls, "nothing is muted when the setting is off");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn closing_or_dropping_voice_restores_muted_output() {
        use std::sync::atomic::{AtomicBool, Ordering};
        static NOW_MUTED: AtomicBool = AtomicBool::new(false);
        fn set(on: bool) -> bool {
            NOW_MUTED.store(on, Ordering::SeqCst);
            true
        }
        fn muted() -> Option<bool> {
            Some(NOW_MUTED.load(Ordering::SeqCst))
        }
        NOW_MUTED.store(false, Ordering::SeqCst);
        let (mut v, _jobs, wav) = voice();
        v.speaker_set = set;
        v.speaker_muted = muted;
        v.handle(Ev::Cmd(json!({ "cmd": "mute", "on": true })));
        v.toggle();
        assert!(NOW_MUTED.load(Ordering::SeqCst), "output is muted during active take");
        assert!(v.handle(Ev::StdinClosed), "stdin close requests exit");
        assert!(!NOW_MUTED.load(Ordering::SeqCst), "stdin close restores muted output");

        // Dropping directly while muted must also restore output.
        let (mut v2, _jobs2, wav2) = voice();
        v2.speaker_set = set;
        v2.speaker_muted = muted;
        v2.handle(Ev::Cmd(json!({ "cmd": "mute", "on": true })));
        v2.toggle();
        assert!(NOW_MUTED.load(Ordering::SeqCst), "output is muted again during take");
        drop(v2);
        assert!(!NOW_MUTED.load(Ordering::SeqCst), "Drop restores muted output");
        let _ = std::fs::remove_file(wav);
        let _ = std::fs::remove_file(wav2);
    }

    // The take handed to a hearing service elsewhere: a base64 WAV, its silent ends trimmed.
    #[test]
    fn the_take_becomes_a_wav_with_its_silence_trimmed() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        let samples = vec![0.5f32; 1600];
        let wav = wav_bytes(&samples, RATE);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]), RATE, "the mic's rate, stated");
        assert_eq!(u16::from_le_bytes([wav[22], wav[23]]), 1, "mono");
        assert_eq!(wav.len(), 44 + 3200);
        let mut quiet = vec![0.0f32; 8000];
        for s in &mut quiet[4000..4400] {
            *s = 0.4;
        }
        // A second of audio either side of the words: 0.18 s of air is kept at each end, no more.
        let t = trim_take(&quiet, 1000);
        assert!(t.len() > 400 && t.len() < 800, "only the words and a little air ({})", t.len());
        assert!(trim_take(&vec![0.0f32; 1000], RATE).is_empty(), "silence is nothing to hand over");
    }

    #[test]
    fn a_take_is_handed_over_only_when_asked() {
        let (mut v, jobs, wav) = voice();
        v.set_take_audio(true);
        v.toggle();
        v.on_level(0.5);
        // Half a second of speech in the take (the test-audio file feeds a thread of its own).
        v.buf.lock().unwrap().extend(std::iter::repeat(0.3f32).take(RATE as usize / 2));
        v.on_text(v.take, "hello".into(), false);
        v.toggle();
        v.tail_until = Some(0.0);
        v.tick();
        let _job = jobs.try_recv().expect("a closing read");
        assert!(v.take_wav.clone().is_some_and(|s| s.starts_with("UklGR")), "the take's audio, as a RIFF WAV in base64");
        let _ = std::fs::remove_file(wav);
        // Not asked for: on-device hearing only, so no audio is kept at all.
        let (mut v2, _jobs2, wav2) = voice();
        v2.toggle();
        v2.on_level(0.5);
        v2.on_text(v2.take, "hello".into(), false);
        v2.toggle();
        v2.tail_until = Some(0.0);
        v2.tick();
        assert!(v2.take_wav.is_none(), "nothing is handed over unless the app asked");
        let _ = std::fs::remove_file(wav2);
    }

    // With the take handed over, the recorder alone is enough: no 650 MB model is needed to hear Arabic.
    #[test]
    fn a_handed_over_take_runs_without_the_speech_model() {
        let wav = std::env::temp_dir().join(format!("roamies-voice-nomodel-{}.wav", std::process::id()));
        let spec = hound::WavSpec { channels: 1, sample_rate: RATE, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
        let mut w = hound::WavWriter::create(&wav, spec).expect("test wav");
        for i in 0..RATE / 2 {
            w.write_sample(((i as f32 * 0.2).sin() * 8000.0) as i16).expect("sample");
        }
        w.finalize().expect("wav written");
        let (tx, _events) = mpsc::channel();
        let mut v = Voice::new(None, Some(wav.clone()), tx, None);
        v.set_take_audio(true);
        v.toggle();
        assert_eq!(v.phase, Phase::HandsFree, "a take starts with no model when its audio is handed over");
        v.buf.lock().unwrap().extend(std::iter::repeat(0.3f32).take(RATE as usize / 2));
        v.toggle();
        v.tail_until = Some(0.0);
        v.tick();
        assert_eq!(v.phase, Phase::Idle, "and it ends with the take's audio, no words of its own");
        assert!(v.best.is_empty());
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn a_mic_error_tells_the_app_why() {
        let v = mic_error(&MicError::new("busy", "device in use"));
        assert_eq!(v["code"], "no_input", "the code older app builds already handle");
        assert_eq!(v["reason"], "busy");
        assert_eq!(v["message"], "device in use");
    }

    #[test]
    fn losing_the_mic_mid_take_ends_it_and_idle_ignores_it() {
        let (mut v, _jobs, wav) = voice();
        v.handle(Ev::AudioFailed(MicError::new("lost", "unplugged")));
        assert_eq!(v.phase, Phase::Idle, "nothing to end while idle");
        v.toggle();
        assert_eq!(v.phase, Phase::HandsFree);
        v.handle(Ev::AudioFailed(MicError::new("lost", "unplugged")));
        assert_eq!(v.phase, Phase::Idle, "the take ends");
        assert!(v.source.is_none(), "the microphone is off");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn stream_command_parsing_clamps_and_defaults() {
        assert_eq!(parse_stream_chunk_ms(&json!({ "cmd": "stream_start" })), 40);
        assert_eq!(parse_stream_chunk_ms(&json!({ "cmd": "stream_start", "chunkMs": 60 })), 60);
        assert_eq!(parse_stream_chunk_ms(&json!({ "cmd": "stream_start", "chunkMs": 5 })), 20);
        assert_eq!(parse_stream_chunk_ms(&json!({ "cmd": "stream_start", "chunkMs": 500 })), 100);
    }

    #[test]
    fn stream_mode_is_mutually_exclusive_with_dictation_and_releases_mic_on_stop() {
        let (mut v, _jobs, wav) = voice();
        // Starting stream while a dictation take is active cancels the take first.
        v.toggle();
        assert_eq!(v.phase, Phase::HandsFree);
        v.handle(Ev::Cmd(json!({ "cmd": "stream_start", "chunkMs": 40 })));
        assert_eq!(v.phase, Phase::Idle, "dictation was cancelled");
        assert!(v.streaming, "live streaming is active");
        assert!(v.source.is_some(), "mic source is open");
        assert_eq!(v.stream_chunk_ms, 40);

        // Dictation triggers are ignored while streaming.
        v.toggle();
        v.listen_now();
        assert_eq!(v.phase, Phase::Idle, "dictation stays off while streaming");
        assert!(v.streaming);

        // Stopping releases the mic immediately.
        v.handle(Ev::Cmd(json!({ "cmd": "stream_stop" })));
        assert!(!v.streaming);
        assert!(v.source.is_none(), "mic source dropped on stream_stop");

        // AudioFailed while streaming exits streaming cleanly.
        v.handle(Ev::Cmd(json!({ "cmd": "stream_start", "chunkMs": 20 })));
        assert!(v.streaming);
        v.handle(Ev::AudioFailed(MicError::new("lost", "unplugged")));
        assert!(!v.streaming);
        assert!(v.source.is_none());

        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn manual_and_idle_unload_drop_engine_only_when_idle() {
        let (mut v, _jobs, wav) = voice();
        assert!(v.engine.is_some());
        // Cannot unload while actively listening.
        v.toggle();
        assert_eq!(v.phase, Phase::HandsFree);
        assert!(!v.unload_engine("manual"), "must not unload during active take");
        assert!(v.engine.is_some());
        v.cancel();
        assert_eq!(v.phase, Phase::Idle);
        // Manual unload command drops the engine when idle.
        v.handle(Ev::Cmd(json!({ "cmd": "unload" })));
        assert!(v.engine.is_none(), "manual unload drops engine when idle");

        // Idle timeout unloads automatically on tick.
        let (mut v2, _jobs2, wav2) = voice();
        v2.handle(Ev::Cmd(json!({ "cmd": "idle_unload", "secs": 0.01 })));
        v2.last_active_at = -1.0;
        v2.tick();
        assert!(v2.engine.is_none(), "idle timeout drops engine on tick");

        let _ = std::fs::remove_file(wav);
        let _ = std::fs::remove_file(wav2);
    }

    #[test]
    fn tts_speaking_suppresses_handsfree_echo_trigger() {
        let (mut v, _jobs, wav) = voice();
        v.toggle();
        assert_eq!(v.phase, Phase::HandsFree);
        v.spoke = false;
        v.handle(Ev::Cmd(json!({ "cmd": "tts_speaking", "on": true })));
        v.on_level(0.5);
        assert!(!v.spoke, "TTS playback echo must not mark hands-free speech");
        v.handle(Ev::Cmd(json!({ "cmd": "tts_speaking", "on": false })));
        v.on_level(0.5);
        assert!(v.spoke, "user speech registers once TTS finishes");
        v.cancel();
        let _ = std::fs::remove_file(wav);
    }
}
