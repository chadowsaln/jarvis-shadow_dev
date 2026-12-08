//! `roamies-screen` — Linux live screen stream for JARVIS V2.
//!
//! The sidecar starts it with `serve` and talks JSON lines on stdin/stdout: a command per line
//! (`{"id":1,"cmd":"start","fps":1}`) and a reply per line (`{"id":1,"ok":true,"stream":{…}}`),
//! plus unsolicited `frame` events carrying one base64 JPEG each. The screen is shared through
//! the XDG `ScreenCast` portal, once, and the stream is then held open for as long as this
//! process runs.
//!
//! Other modes:
//!   probe        what this desktop offers, without any prompt (JSON)
//!   clear-token  forget the remembered portal consent
//!
//! Frames only ever exist in memory: nothing is written to disk and nothing is logged.

mod logic;

#[cfg(target_os = "linux")]
mod capture;

use serde_json::{json, Value};
use std::io::Write;

use logic::Config;
#[cfg(target_os = "linux")]
use logic::Command;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str).unwrap_or("serve") {
        "serve" => match serve_config(&args[1..]) {
            Ok(config) => serve(config),
            Err(reason) => {
                eprintln!("roamies-screen: {reason}");
                std::process::exit(2);
            }
        },
        "probe" => {
            let value = probe();
            println!("{value}");
        }
        "clear-token" => {
            let mut cleared = false;
            for path in logic::all_token_paths() {
                if std::fs::remove_file(path).is_ok() {
                    cleared = true;
                }
            }
            println!("{}", json!({ "ok": true, "cleared": cleared }));
        }
        "help" | "--help" | "-h" => {
            println!(
                "roamies-screen — Linux live screen stream for JARVIS V2\n\n  serve [--fps 1] [--max-width 1280] [--max-height 720] [--quality 65]\n        [--diff-threshold 0.015] [--heartbeat-ms 8000]\n                read JSON commands on stdin, answer and stream frames on stdout\n  probe         print what this desktop offers, without asking for consent\n  clear-token   forget the remembered screen-sharing consent\n"
            );
        }
        other => {
            eprintln!("roamies-screen: unknown command \"{other}\" (use serve, probe or clear-token)");
            std::process::exit(2);
        }
    }
}

/// One JSON line per message, one writer at a time.
fn emit(value: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

/// The flags `serve` starts with; a `start` command can still change all of them.
fn serve_config(args: &[String]) -> Result<Config, String> {
    let mut config = Config::default();
    let mut at = 0;
    while at < args.len() {
        let flag = args[at].as_str();
        let value = args
            .get(at + 1)
            .ok_or_else(|| format!("\"{flag}\" needs a value"))?;
        let number: f64 = value
            .parse()
            .map_err(|_| format!("\"{flag}\" needs a number (got {value})"))?;
        if !number.is_finite() {
            return Err(format!("\"{flag}\" needs a finite number"));
        }
        let clamped = |min: f64, max: f64| number.clamp(min, max);
        match flag {
            "--fps" => config.fps = clamped(0.1, 5.0) as f32,
            "--max-width" => config.max_width = clamped(64.0, 3840.0) as u32,
            "--max-height" => config.max_height = clamped(64.0, 2160.0) as u32,
            "--quality" => config.quality = clamped(1.0, 95.0) as u8,
            "--diff-threshold" => config.diff_threshold = clamped(0.0, 1.0) as f32,
            "--heartbeat-ms" => config.heartbeat_ms = clamped(1000.0, 60_000.0) as u64,
            other => return Err(format!("unknown option \"{other}\" (see roamies-screen help)")),
        }
        at += 2;
    }
    Ok(config)
}

#[cfg(target_os = "linux")]
fn probe() -> Value {
    capture::probe()
}

#[cfg(not(target_os = "linux"))]
fn probe() -> Value {
    json!({
        "ok": false,
        "backend": "portal-pipewire-gst",
        "portalVersion": Value::Null,
        "pipewiresrc": false,
        "token": false,
        "remediation": Value::Null,
        "reason": "roamies-screen streams the screen on Linux only",
    })
}

#[cfg(not(target_os = "linux"))]
fn serve(config: Config) {
    let _ = config;
    emit(json!({
        "event": "error",
        "code": "unsupported_platform",
        "message": "roamies-screen streams the screen on Linux only",
        "remediation": Value::Null,
    }));
    std::process::exit(2);
}

#[cfg(target_os = "linux")]
fn serve(config: Config) {
    use capture::Capture;
    use logic::{now_ms, FrameGate, Incoming, JpegStreamSplitter, ScreenCompositor};
    use std::sync::mpsc::{channel, RecvTimeoutError};
    use std::time::Duration;

    let (sender, receiver) = channel::<Incoming>();
    let stdin_sender = sender.clone();
    std::thread::spawn(move || {
        use std::io::BufRead;
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            match line {
                Ok(line) => {
                    if stdin_sender.send(Incoming::Line(line)).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = stdin_sender.send(Incoming::StdinClosed);
    });

    let mut gate = FrameGate::new(config.clone());
    let mut splitters: Vec<JpegStreamSplitter> = Vec::new();
    let mut ended_streams: Vec<bool> = Vec::new();
    let mut compositor: Option<ScreenCompositor> = None;
    let mut capture: Option<Capture> = None;
    let mut seq: u64 = 0;
    let mut last_frame: Option<(Vec<u8>, u32, u32)> = None;
    let mut decode_errors: u32 = 0;

    let send_frames = |frames: Vec<Vec<u8>>, gate: &mut FrameGate, seq: &mut u64, last: &mut Option<(Vec<u8>, u32, u32)>, decode_errors: &mut u32| {
        for frame in frames {
            match gate.consider(&frame, now_ms()) {
                Ok(Some(decision)) => {
                    *seq += 1;
                    *last = Some((frame.clone(), decision.width, decision.height));
                    emit(frame_event(*seq, decision.reason, decision.diff, decision.width, decision.height, &frame));
                }
                Ok(None) => {}
                Err(reason) => {
                    if *decode_errors < 3 {
                        *decode_errors += 1;
                        emit(json!({ "event": "error", "code": "frame_decode", "message": reason, "remediation": null }));
                    }
                }
            }
        }
    };

    'serve: loop {
        match receiver.recv_timeout(Duration::from_millis(120)) {
            Ok(Incoming::Line(line)) => {
                if line.trim().is_empty() {
                    continue;
                }
                let value: Value = match serde_json::from_str(&line) {
                    Ok(value) => value,
                    Err(error) => {
                        emit(json!({ "ok": false, "reason": format!("not JSON: {error}") }));
                        continue;
                    }
                };
                let id = value.get("id").cloned().unwrap_or(Value::Null);
                match logic::parse_command(&value) {
                    Err(reason) => emit(json!({ "id": id, "ok": false, "reason": reason })),
                    Ok(Command::Stop) => {
                        emit(json!({ "id": id, "ok": true }));
                        if let Some(mut running) = capture.take() {
                            running.stop();
                        }
                        break 'serve;
                    }
                    Ok(Command::Ping) => emit(json!({ "id": id, "ok": true })),
                    Ok(Command::Pause) => {
                        gate.set_paused(true);
                        emit(json!({ "event": "paused", "paused": true }));
                        emit(json!({ "id": id, "ok": true }));
                    }
                    Ok(Command::Resume) => {
                        gate.set_paused(false);
                        emit(json!({ "event": "paused", "paused": false }));
                        emit(json!({ "id": id, "ok": true }));
                    }
                    Ok(Command::ForceFrame) => {
                        gate.force();
                        emit(json!({ "id": id, "ok": true }));
                    }
                    Ok(Command::SetConfig { fps, diff_threshold, heartbeat_ms }) => {
                        if let Some(fps) = fps {
                            gate.config.fps = fps;
                        }
                        if let Some(threshold) = diff_threshold {
                            gate.config.diff_threshold = threshold;
                        }
                        if let Some(heartbeat) = heartbeat_ms {
                            gate.config.heartbeat_ms = heartbeat;
                        }
                        emit(json!({ "id": id, "ok": true, "config": {
                            "fps": gate.config.fps,
                            "diffThreshold": gate.config.diff_threshold,
                            "heartbeatMs": gate.config.heartbeat_ms,
                        }}));
                    }
                    Ok(Command::Start { config, source, screen_mode }) => {
                        if let Some(mut previous) = capture.take() {
                            previous.stop();
                        }
                        splitters.clear();
                        ended_streams.clear();
                        compositor = None;
                        gate = FrameGate::new(config.clone());
                        seq = 0;
                        last_frame = None;
                        decode_errors = 0;
                        match Capture::open(&config, source, screen_mode, sender.clone()) {
                            Ok(started) => {
                                let info = started.info();
                                let count = info.streams.len().max(1);
                                splitters = (0..count).map(|_| JpegStreamSplitter::new()).collect();
                                ended_streams = vec![false; count];
                                compositor = info.layout.clone().map(|layout| ScreenCompositor::new(layout, config.quality));
                                let streams_json: Vec<Value> = info
                                    .streams
                                    .iter()
                                    .map(|s| {
                                        json!({
                                            "nodeId": s.node_id,
                                            "x": s.x,
                                            "y": s.y,
                                            "width": s.width,
                                            "height": s.height,
                                            "sourceType": s.source_type,
                                        })
                                    })
                                    .collect();
                                let stream = json!({
                                    "nodeId": info.node_id,
                                    "width": info.width,
                                    "height": info.height,
                                    "sourceType": info.source_type,
                                    "tokenSaved": info.token_saved,
                                    "screenMode": info.screen_mode.as_str(),
                                    "screenCount": info.streams.len(),
                                    "streams": streams_json,
                                });
                                capture = Some(started);
                                emit(json!({ "id": id, "ok": true, "stream": stream }));
                            }
                            Err(failure) => {
                                let code = failure.code;
                                let message = failure.message;
                                let remediation = failure.remediation;
                                emit(json!({
                                    "id": id,
                                    "ok": false,
                                    "code": code,
                                    "reason": message,
                                    "remediation": remediation,
                                }));
                                emit(json!({
                                    "event": "error",
                                    "code": code,
                                    "message": message,
                                    "remediation": remediation,
                                }));
                            }
                        }
                    }
                }
            }
            Ok(Incoming::Chunk { stream_index, data }) => {
                if capture.is_none()
                    || stream_index >= splitters.len()
                    || ended_streams.get(stream_index).copied().unwrap_or(true)
                {
                    continue;
                }
                let mut frames = Vec::new();
                if let Err(reason) = splitters[stream_index].push(&data, &mut frames) {
                    emit(json!({ "event": "error", "code": "frame_stream", "message": reason, "remediation": null }));
                    continue;
                }
                if frames.is_empty() {
                    continue;
                }
                if let Some(comp) = compositor.as_mut() {
                    let latest = frames.last().unwrap();
                    let now = now_ms();
                    match comp.update_tile(stream_index, latest, now) {
                        Ok(needs_force) => {
                            if needs_force {
                                gate.force();
                            }
                            if comp.ready_to_emit(now) {
                                match comp.encode_jpeg() {
                                    Ok(combined) => send_frames(vec![combined], &mut gate, &mut seq, &mut last_frame, &mut decode_errors),
                                    Err(reason) => {
                                        if decode_errors < 3 {
                                            decode_errors += 1;
                                            emit(json!({ "event": "error", "code": "frame_encode", "message": reason, "remediation": null }));
                                        }
                                    }
                                }
                            }
                        }
                        Err(reason) => {
                            if decode_errors < 3 {
                                decode_errors += 1;
                                emit(json!({ "event": "error", "code": "frame_decode", "message": reason, "remediation": null }));
                            }
                        }
                    }
                } else {
                    send_frames(frames, &mut gate, &mut seq, &mut last_frame, &mut decode_errors);
                }
            }
            Ok(Incoming::Ended { stream_index, reason }) => {
                if capture.is_none() {
                    continue;
                }
                // One monitor's pipeline exiting only kills that tile: the others keep streaming and
                // the capture is torn down once every stream has ended.
                if let Some(ended) = ended_streams.get_mut(stream_index) {
                    *ended = true;
                }
                emit(json!({ "event": "stream_ended", "stream": stream_index, "reason": reason }));
                if !logic::all_streams_ended(&ended_streams) {
                    continue;
                }
                let detail = capture.as_ref().map(|running| running.stderr_tail()).filter(|tail| !tail.is_empty());
                if let Some(mut running) = capture.take() {
                    running.stop();
                }
                splitters.clear();
                ended_streams.clear();
                compositor = None;
                let mut event = json!({ "event": "ended", "reason": reason });
                if let Some(detail) = detail {
                    event["detail"] = Value::String(detail);
                }
                emit(event);
            }
            Ok(Incoming::StdinClosed) => break,
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }

        let now = now_ms();
        // If multi-monitor capture was waiting on a slow secondary screen during startup and the
        // initial grace window has now elapsed, flush the combined canvas with the frames we have.
        if let Some(comp) = compositor.as_mut() {
            if comp.should_flush_initial(now) {
                if let Ok(combined) = comp.encode_jpeg() {
                    send_frames(vec![combined], &mut gate, &mut seq, &mut last_frame, &mut decode_errors);
                }
            }
        }

        // A still screen sends nothing at all: repeat the last picture so the call stays alive.
        if gate.idle_heartbeat(now) {
            if let Some((bytes, width, height)) = &last_frame {
                seq += 1;
                emit(frame_event(seq, "heartbeat", 0.0, *width, *height, bytes));
            }
        }
        if let Some(count) = gate.take_drop_report(now) {
            emit(json!({ "event": "dropped", "count": count, "reason": "unchanged" }));
        }
    }

    if let Some(mut running) = capture.take() {
        running.stop();
    }
}

#[cfg(target_os = "linux")]
fn frame_event(seq: u64, reason: &str, diff: f32, width: u32, height: u32, bytes: &[u8]) -> Value {
    use base64::Engine;
    json!({
        "event": "frame",
        "seq": seq,
        "ts": logic::now_ms(),
        "width": width,
        "height": height,
        "bytes": bytes.len(),
        "diff": diff,
        "reason": reason,
        "mime": "image/jpeg",
        "data": base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serve_flags_are_read_and_clamped() {
        let args: Vec<String> = ["--fps", "0.5", "--quality", "40", "--max-width", "800"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let config = serve_config(&args).unwrap();
        assert_eq!(config.fps, 0.5);
        assert_eq!(config.quality, 40);
        assert_eq!(config.max_width, 800);
        assert_eq!(config.max_height, Config::default().max_height, "unset flags keep their default");

        let too_fast: Vec<String> = ["--fps", "60"].iter().map(|s| s.to_string()).collect();
        assert_eq!(serve_config(&too_fast).unwrap().fps, 5.0);

        let missing: Vec<String> = ["--fps"].iter().map(|s| s.to_string()).collect();
        assert!(serve_config(&missing).unwrap_err().contains("needs a value"));

        let unknown: Vec<String> = ["--turbo", "1"].iter().map(|s| s.to_string()).collect();
        assert!(serve_config(&unknown).unwrap_err().contains("unknown option"));

        let not_a_number: Vec<String> = ["--quality", "best"].iter().map(|s| s.to_string()).collect();
        assert!(serve_config(&not_a_number).unwrap_err().contains("number"));
        assert!(serve_config(&[]).unwrap() == Config::default());
    }
}
