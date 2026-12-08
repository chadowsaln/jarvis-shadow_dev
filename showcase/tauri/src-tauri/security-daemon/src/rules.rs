//! Deterministic detection and correlation. Runs entirely offline: no model, no network, no clock beyond the event's.
//!
//! Two events are "the same thing" when their correlation key matches — a process key `(pid, start_time, exe)`, a
//! file path, or a listening address — never a pid alone. Severity (how bad it would be) and confidence (how sure the
//! evidence is) are scored separately, and repeats raise an incident's count instead of its severity.

#[cfg(unix)]
use crate::schema::*;
#[cfg(unix)]
use std::collections::{HashMap, VecDeque};

/// How long a repeating finding (an exposed listener that is still up) stays quiet before it is recorded again.
const SUPPRESS_MS: i64 = 30 * 60 * 1000;
const AUTH_WINDOW_MS: i64 = 120_000;

#[derive(Clone, Debug)]
pub struct Finding {
    pub rule_id: &'static str,
    pub title: String,
    pub summary: String,
    pub severity: Severity,
    pub confidence: u8,
    pub correlation_key: String,
    pub event: Event,
}

#[derive(Default)]
pub struct RuleEngine {
    suppressed: HashMap<String, i64>,
    auth_failures: VecDeque<i64>,
}

impl RuleEngine {
    fn suppress(&mut self, fingerprint: &str, now: i64) -> bool {
        if let Some(at) = self.suppressed.get(fingerprint) {
            if now - *at < SUPPRESS_MS {
                return true;
            }
        }
        self.suppressed.insert(fingerprint.to_string(), now);
        // Keep the map small: an unbounded one is a leak on a machine with churn.
        if self.suppressed.len() > 2000 {
            let cutoff = now - SUPPRESS_MS;
            self.suppressed.retain(|_, at| *at >= cutoff);
        }
        false
    }

    pub fn evaluate(&mut self, event: &Event, now: i64) -> Vec<Finding> {
        let mut out = Vec::new();
        match event.event_type.as_str() {
            "socket.listen" => {
                let port = event.evidence.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
                let local = event.evidence.get("local").and_then(|v| v.as_str()).unwrap_or("");
                let process = event.evidence.get("process").and_then(|v| v.as_str()).unwrap_or("");
                let is_new = event.evidence.get("new_listener").and_then(|v| v.as_bool()).unwrap_or(false);
                let fingerprint = format!("listen:{}:{}", local, port);
                if self.suppress(&fingerprint, now) {
                    return out;
                }
                let (rule_id, title, severity, confidence) = if risky_listen_port(port).is_some() {
                    (
                        "listener.risky",
                        format!("{} exposed on all interfaces ({})", risky_listen_port(port).unwrap_or("service"), port),
                        Severity::High,
                        85,
                    )
                } else if is_new {
                    ("listener.new", format!("New listener on all interfaces ({port})"), Severity::Medium, 70)
                } else {
                    ("listener.open", format!("Listener on all interfaces ({port})"), Severity::Low, 60)
                };
                out.push(Finding {
                    rule_id,
                    title,
                    summary: if process.is_empty() {
                        format!("Something is reachable from the network on port {port}.")
                    } else {
                        format!("{} is reachable from the network on port {port}.", clip(process, 60))
                    },
                    severity,
                    confidence,
                    correlation_key: format!("listen:{}", port),
                    event: event.clone(),
                });
            }
            "socket.connect" => {
                let port = event.evidence.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
                let peer = event.evidence.get("peer").and_then(|v| v.as_str()).unwrap_or("");
                let process = event.evidence.get("process").and_then(|v| v.as_str()).unwrap_or("");
                let fingerprint = format!("connect:{}:{}", peer, port);
                if self.suppress(&fingerprint, now) {
                    return out;
                }
                out.push(Finding {
                    rule_id: "network.outbound_suspicious",
                    title: format!("Outbound connection to a known command-and-control port ({port})"),
                    summary: format!("{} is connected to {}:{}.", if process.is_empty() { "A process" } else { process }, clip(peer, 60), port),
                    severity: Severity::High,
                    confidence: 60,
                    correlation_key: format!("connect:{}:{}", peer, port),
                    event: event.clone(),
                });
            }
            "file.modified" | "file.deleted" => {
                let path = event.evidence.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let kind = event.evidence.get("kind").and_then(|v| v.as_str()).unwrap_or("config");
                let verb = if event.event_type == "file.deleted" { "removed" } else { "changed" };
                let (rule_id, title, severity, confidence) = match kind {
                    "key" => ("fim.key", format!("A key or credential file was {verb}"), Severity::High, 90),
                    "autostart" => ("fim.autostart", format!("An autostart entry was {verb}"), Severity::Medium, 80),
                    _ => ("fim.config", format!("A watched file was {verb}"), Severity::Low, 70),
                };
                out.push(Finding {
                    rule_id,
                    title,
                    summary: clip(path, 220),
                    severity,
                    confidence,
                    correlation_key: format!("fim:{}", path),
                    event: event.clone(),
                });
            }
            "auth.failure" => {
                self.auth_failures.push_back(now);
                while self.auth_failures.front().is_some_and(|t| now - *t > AUTH_WINDOW_MS) {
                    self.auth_failures.pop_front();
                }
                if self.auth_failures.len() < 3 {
                    return out;
                }
                let identifier = event.evidence.get("identifier").and_then(|v| v.as_str()).unwrap_or("login");
                let fingerprint = format!("auth-burst:{}", identifier);
                if self.suppress(&fingerprint, now) {
                    return out;
                }
                out.push(Finding {
                    rule_id: "auth.burst",
                    title: format!("Repeated authentication failures ({})", clip(identifier, 40)),
                    summary: format!("{} failed attempts in two minutes; the journal keeps each line.", self.auth_failures.len()),
                    severity: Severity::High,
                    confidence: 65,
                    correlation_key: format!("auth:{}", identifier),
                    event: event.clone(),
                });
            }
            "process.start" => {
                let tool = event.evidence.get("tool").and_then(|v| v.as_str()).unwrap_or("");
                let fingerprint = event.process.as_ref().map(|p| p.key()).unwrap_or_else(|| format!("tool:{tool}"));
                if self.suppress(&fingerprint, now) {
                    return out;
                }
                out.push(Finding {
                    rule_id: "process.watchtool",
                    title: format!("Network tool started: {tool}"),
                    summary: event.evidence.get("cmdline").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    severity: Severity::Medium,
                    confidence: 55,
                    correlation_key: fingerprint,
                    event: event.clone(),
                });
            }
            _ => {}
        }
        out
    }
}

/// The incident body for a finding: a fresh incident, or the counts merged into the one already open.
pub fn incident_for(f: &Finding, existing: Option<Incident>) -> (Incident, bool) {
    match existing {
        Some(mut inc) => {
            inc.count = inc.count.saturating_add(1);
            inc.last_ts = f.event.timestamp;
            inc.severity = if f.severity.rank() > inc.severity.rank() { f.severity } else { inc.severity };
            inc.confidence = inc.confidence.max(f.confidence);
            if !inc.evidence_ids.contains(&f.event.event_id) && inc.evidence_ids.len() < 50 {
                inc.evidence_ids.push(f.event.event_id.clone());
            }
            (inc, false)
        }
        None => (
            Incident {
                id: new_id("inc"),
                rule_id: f.rule_id.to_string(),
                title: f.title.clone(),
                summary: f.summary.clone(),
                severity: f.severity,
                confidence: f.confidence,
                status: "open".into(),
                correlation_key: f.correlation_key.clone(),
                first_ts: f.event.timestamp,
                last_ts: f.event.timestamp,
                count: 1,
                evidence_ids: vec![f.event.event_id.clone()],
                analysis: None,
            },
            true,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(t: &str, sev: Severity, evidence: serde_json::Value) -> Event {
        Event::new("test", t, sev).with_evidence(evidence)
    }

    #[test]
    fn risky_listener_is_high_with_two_events() {
        let mut e = RuleEngine::default();
        let f = e.evaluate(&ev("socket.listen", Severity::High, serde_json::json!({"port":6379,"local":"0.0.0.0:6379","process":"redis-server"})), 1000);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].rule_id, "listener.risky");
        assert_eq!(f[0].severity, Severity::High);
        assert_eq!(f[0].confidence, 85);
    }

    #[test]
    fn repeats_are_suppressed_then_recorded_again_later() {
        let mut e = RuleEngine::default();
        let event = ev("socket.listen", Severity::High, serde_json::json!({"port":6379,"local":"0.0.0.0:6379"}));
        assert_eq!(e.evaluate(&event, 1000).len(), 1);
        assert_eq!(e.evaluate(&event, 2000).len(), 0);
        assert_eq!(e.evaluate(&event, 1000 + SUPPRESS_MS + 1).len(), 1);
    }

    #[test]
    fn auth_burst_needs_three_in_the_window() {
        let mut e = RuleEngine::default();
        let fail = || ev("auth.failure", Severity::Medium, serde_json::json!({"identifier":"sshd","message":"Failed password"}));
        assert!(e.evaluate(&fail(), 10_000).is_empty());
        assert!(e.evaluate(&fail(), 11_000).is_empty());
        let f = e.evaluate(&fail(), 12_000);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].rule_id, "auth.burst");
        // Outside the window, the count starts over.
        assert!(e.evaluate(&fail(), 12_000 + AUTH_WINDOW_MS + 1).is_empty());
    }

    #[test]
    fn key_file_change_is_high_and_correlates_by_path() {
        let mut e = RuleEngine::default();
        let f = e.evaluate(&ev("file.modified", Severity::High, serde_json::json!({"path":"/home/x/.ssh/id_ed25519","kind":"key"})), 1);
        assert_eq!(f[0].rule_id, "fim.key");
        assert_eq!(f[0].correlation_key, "fim:/home/x/.ssh/id_ed25519");
        assert_eq!(f[0].confidence, 90);
    }

    #[test]
    fn merges_into_the_open_incident_instead_of_duplicating() {
        let mut e = RuleEngine::default();
        let f = e.evaluate(&ev("socket.connect", Severity::High, serde_json::json!({"port":4444,"peer":"45.33.32.156:4444"})), 1).remove(0);
        let (first, new) = incident_for(&f, None);
        assert!(new);
        let (merged, new) = incident_for(&f, Some(first.clone()));
        assert!(!new);
        assert_eq!(merged.id, first.id);
        assert_eq!(merged.count, 2);
        assert_eq!(merged.severity, Severity::High);
    }
}
