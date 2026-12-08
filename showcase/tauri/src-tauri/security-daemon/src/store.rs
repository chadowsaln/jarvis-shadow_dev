//! The event store: one embedded SQLite database in WAL mode, owned by the daemon.
//!
//! Everything is bounded on purpose. A desktop with 8 GiB of RAM and swap pressure cannot host a search index, so the
//! store keeps a capped event ring (oldest shed first), prunes by age, and records what it dropped instead of lying.

#[cfg(unix)]
use crate::schema::*;
#[cfg(unix)]
use rusqlite::{params, Connection, OptionalExtension};
#[cfg(unix)]
use std::path::Path;
#[cfg(unix)]
use std::sync::Mutex;

pub type R<T> = Result<T, String>;

const MAX_EVENTS: i64 = 50_000;
const DAY_MS: i64 = 86_400_000;

pub struct Store {
    conn: Mutex<Connection>,
}

#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct Counts {
    pub events: i64,
    pub incidents_open: i64,
    pub approvals_pending: i64,
    pub actions: i64,
}

impl Store {
    pub fn open(path: &Path) -> R<Store> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        }
        let conn = Connection::open(path).map_err(|e| e.to_string())?;
        conn.pragma_update(None, "journal_mode", "WAL").map_err(|e| e.to_string())?;
        conn.pragma_update(None, "synchronous", "NORMAL").map_err(|e| e.to_string())?;
        conn.busy_timeout(std::time::Duration::from_millis(3000)).map_err(|e| e.to_string())?;
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS events(
              event_id TEXT PRIMARY KEY, ts INTEGER NOT NULL, source TEXT NOT NULL, event_type TEXT NOT NULL,
              severity TEXT NOT NULL, correlation_key TEXT NOT NULL DEFAULT '',
              process_json TEXT, network_json TEXT, evidence_json TEXT);
            CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
            CREATE INDEX IF NOT EXISTS events_key ON events(correlation_key, ts);

            CREATE TABLE IF NOT EXISTS incidents(
              id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
              severity TEXT NOT NULL, confidence INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open',
              correlation_key TEXT NOT NULL DEFAULT '', first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL,
              count INTEGER NOT NULL DEFAULT 1, evidence_json TEXT NOT NULL DEFAULT '[]',
              analysis_json TEXT, analysis_model TEXT, analysis_ts INTEGER);
            CREATE INDEX IF NOT EXISTS incidents_status ON incidents(status, last_ts);
            CREATE INDEX IF NOT EXISTS incidents_rule ON incidents(rule_id, correlation_key, status);

            CREATE TABLE IF NOT EXISTS approvals(
              id TEXT PRIMARY KEY, action_id TEXT NOT NULL, target_json TEXT NOT NULL, impact TEXT NOT NULL DEFAULT '',
              nonce_hash TEXT NOT NULL, created_ts INTEGER NOT NULL, expires_ts INTEGER NOT NULL,
              status TEXT NOT NULL DEFAULT 'pending', reason TEXT NOT NULL DEFAULT '',
              confirm_required INTEGER NOT NULL DEFAULT 0, result_json TEXT, decided_ts INTEGER);

            CREATE TABLE IF NOT EXISTS actions(
              id TEXT PRIMARY KEY, ts INTEGER NOT NULL, approval_id TEXT NOT NULL, action_id TEXT NOT NULL,
              target_json TEXT NOT NULL, result TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
              rollback_json TEXT, rolled_back_ts INTEGER);

            CREATE TABLE IF NOT EXISTS audit(
              id TEXT PRIMARY KEY, ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
              target TEXT NOT NULL DEFAULT '', result TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '');
            CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts);

            CREATE TABLE IF NOT EXISTS sensors(
              id TEXT PRIMARY KEY, label TEXT NOT NULL, state TEXT NOT NULL, last_event_ts INTEGER NOT NULL DEFAULT 0,
              dropped INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '', updated_ts INTEGER NOT NULL DEFAULT 0);

            CREATE TABLE IF NOT EXISTS fim(
              path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, hash TEXT NOT NULL,
              first_seen INTEGER NOT NULL DEFAULT 0, last_seen INTEGER NOT NULL DEFAULT 0);

            CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS policy(k TEXT PRIMARY KEY, v TEXT NOT NULL);
            "#,
        )
        .map_err(|e| e.to_string())?;
        Ok(Store { conn: Mutex::new(conn) })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ---------- events ----------

    pub fn insert_event(&self, e: &Event) -> R<()> {
        let process = e.process.as_ref().map(|p| serde_json::to_string(p).unwrap_or_default());
        let network = e.network.as_ref().map(|n| serde_json::to_string(n).unwrap_or_default());
        let evidence = serde_json::to_string(&e.evidence).unwrap_or_else(|_| "null".into());
        self.lock()
            .execute(
                "INSERT OR IGNORE INTO events(event_id, ts, source, event_type, severity, correlation_key, process_json, network_json, evidence_json)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                params![e.event_id, e.timestamp, e.source, e.event_type, e.severity.as_str(), e.correlation_key, process, network, evidence],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn row_to_event(row: &rusqlite::Row<'_>) -> rusqlite::Result<Event> {
        let process: Option<String> = row.get("process_json")?;
        let network: Option<String> = row.get("network_json")?;
        let evidence: String = row.get("evidence_json")?;
        let severity: String = row.get("severity")?;
        Ok(Event {
            event_id: row.get("event_id")?,
            timestamp: row.get("ts")?,
            source: row.get("source")?,
            event_type: row.get("event_type")?,
            severity: Severity::parse(&severity),
            process: process.and_then(|s| serde_json::from_str(&s).ok()),
            network: network.and_then(|s| serde_json::from_str(&s).ok()),
            evidence: serde_json::from_str(&evidence).unwrap_or(serde_json::Value::Null),
            correlation_key: row.get("correlation_key")?,
        })
    }

    pub fn recent_events(&self, limit: usize, min: Option<Severity>) -> R<Vec<Event>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT * FROM events ORDER BY ts DESC LIMIT ?1").map_err(|e| e.to_string())?;
        // Severity ranks are compared in Rust, not SQL, so a future severity cannot silently fall out of the query.
        let min_rank = min.map(|s| s.rank());
        let rows = stmt.query_map(params![limit as i64], Store::row_to_event).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            let ev = r.map_err(|e| e.to_string())?;
            if let Some(m) = min_rank {
                if ev.severity.rank() < m {
                    continue;
                }
            }
            out.push(ev);
        }
        Ok(out)
    }

    pub fn events_by_ids(&self, ids: &[String]) -> R<Vec<Event>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT * FROM events WHERE event_id = ?1").map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for id in ids.iter().take(60) {
            if let Some(ev) = stmt.query_row(params![id], Store::row_to_event).optional().map_err(|e| e.to_string())? {
                out.push(ev);
            }
        }
        Ok(out)
    }

    // ---------- incidents ----------

    pub fn open_incident(&self, rule_id: &str, key: &str) -> R<Option<Incident>> {
        let conn = self.lock();
        conn.query_row(
            "SELECT * FROM incidents WHERE rule_id=?1 AND correlation_key=?2 AND status='open' ORDER BY last_ts DESC LIMIT 1",
            params![rule_id, key],
            Store::row_to_incident,
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    fn row_to_incident(row: &rusqlite::Row<'_>) -> rusqlite::Result<Incident> {
        let severity: String = row.get("severity")?;
        let evidence: String = row.get("evidence_json")?;
        let analysis: Option<String> = row.get("analysis_json").ok().flatten();
        Ok(Incident {
            id: row.get("id")?,
            rule_id: row.get("rule_id")?,
            title: row.get("title")?,
            summary: row.get("summary")?,
            severity: Severity::parse(&severity),
            confidence: row.get::<_, i64>("confidence")? as u8,
            status: row.get("status")?,
            correlation_key: row.get("correlation_key")?,
            first_ts: row.get("first_ts")?,
            last_ts: row.get("last_ts")?,
            count: row.get::<_, i64>("count")? as u32,
            evidence_ids: serde_json::from_str(&evidence).unwrap_or_default(),
            analysis: analysis.and_then(|s| serde_json::from_str(&s).ok()),
        })
    }

    pub fn save_incident(&self, inc: &Incident, new: bool) -> R<()> {
        let evidence = serde_json::to_string(&inc.evidence_ids).unwrap_or_else(|_| "[]".into());
        let conn = self.lock();
        if new {
            conn.execute(
                "INSERT INTO incidents(id, rule_id, title, summary, severity, confidence, status, correlation_key, first_ts, last_ts, count, evidence_json)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                params![inc.id, inc.rule_id, inc.title, inc.summary, inc.severity.as_str(), inc.confidence as i64,
                        inc.status, inc.correlation_key, inc.first_ts, inc.last_ts, inc.count as i64, evidence],
            )
            .map_err(|e| e.to_string())?;
        } else {
            conn.execute(
                "UPDATE incidents SET title=?2, summary=?3, severity=?4, confidence=?5, last_ts=?6, count=?7, evidence_json=?8 WHERE id=?1",
                params![inc.id, inc.title, inc.summary, inc.severity.as_str(), inc.confidence as i64, inc.last_ts,
                        inc.count as i64, evidence],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn incidents(&self, limit: usize, status: Option<&str>) -> R<Vec<Incident>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare("SELECT * FROM incidents WHERE (?1 IS NULL OR status = ?1) ORDER BY last_ts DESC LIMIT ?2")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![status, limit as i64], Store::row_to_incident).map_err(|e| e.to_string())?;
        rows.map(|r| r.map_err(|e| e.to_string())).collect()
    }

    pub fn incident(&self, id: &str) -> R<Option<Incident>> {
        let conn = self.lock();
        conn.query_row("SELECT * FROM incidents WHERE id=?1", params![id], Store::row_to_incident)
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn set_incident_status(&self, id: &str, status: &str) -> R<bool> {
        let n = self
            .lock()
            .execute("UPDATE incidents SET status=?2 WHERE id=?1", params![id, status])
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub fn save_analysis(&self, id: &str, a: &Analysis) -> R<bool> {
        let json = serde_json::to_string(a).map_err(|e| e.to_string())?;
        let n = self
            .lock()
            .execute(
                "UPDATE incidents SET analysis_json=?2, analysis_model=?3, analysis_ts=?4 WHERE id=?1",
                params![id, json, a.model, a.ts],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    // ---------- approvals ----------

    pub fn insert_approval(&self, a: &Approval, nonce_hash: &str) -> R<()> {
        let target = serde_json::to_string(&a.target).map_err(|e| e.to_string())?;
        self.lock()
            .execute(
                "INSERT INTO approvals(id, action_id, target_json, impact, nonce_hash, created_ts, expires_ts, status, reason, confirm_required)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,'pending',?8,?9)",
                params![a.id, a.action_id, target, a.impact, nonce_hash, a.created_ts, a.expires_ts, a.reason,
                        if a.confirm_required { 1 } else { 0 }],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn row_to_approval(row: &rusqlite::Row<'_>) -> rusqlite::Result<Approval> {
        let target: String = row.get("target_json")?;
        Ok(Approval {
            id: row.get("id")?,
            action_id: row.get("action_id")?,
            target: serde_json::from_str(&target).unwrap_or_default(),
            impact: row.get("impact")?,
            created_ts: row.get("created_ts")?,
            expires_ts: row.get("expires_ts")?,
            status: row.get("status")?,
            reason: row.get("reason")?,
            confirm_required: row.get::<_, i64>("confirm_required").unwrap_or(0) != 0,
        })
    }

    pub fn pending_approvals(&self, now: i64) -> R<Vec<Approval>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare("SELECT * FROM approvals WHERE status='pending' AND expires_ts > ?1 ORDER BY created_ts DESC")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![now], Store::row_to_approval).map_err(|e| e.to_string())?;
        rows.map(|r| r.map_err(|e| e.to_string())).collect()
    }

    pub fn approval(&self, id: &str) -> R<Option<Approval>> {
        let conn = self.lock();
        conn.query_row("SELECT * FROM approvals WHERE id=?1", params![id], Store::row_to_approval)
            .optional()
            .map_err(|e| e.to_string())
    }

    /// Single use, verified against the stored hash, and expired on read. Returns the approval it consumed.
    pub fn consume_approval(&self, id: &str, nonce_hash: &str, now: i64) -> R<Approval> {
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let found: Option<(Approval, String)> = tx
            .query_row("SELECT * FROM approvals WHERE id=?1", params![id], |row| {
                Ok((Store::row_to_approval(row)?, row.get::<_, String>("nonce_hash")?))
            })
            .optional()
            .map_err(|e| e.to_string())?;
        let (a, hash) = found.ok_or_else(|| "unknown approval".to_string())?;
        if a.status != "pending" {
            tx.execute("UPDATE approvals SET status='revoked' WHERE id=?1 AND status='pending'", params![id]).ok();
            tx.commit().ok();
            return Err(format!("approval is {}", a.status));
        }
        if a.expires_ts <= now {
            tx.execute("UPDATE approvals SET status='expired', decided_ts=?2 WHERE id=?1", params![id, now]).ok();
            tx.commit().ok();
            return Err("approval expired".into());
        }
        if !constant_time_eq(hash.as_bytes(), nonce_hash.as_bytes()) {
            tx.execute("UPDATE approvals SET status='revoked', decided_ts=?2 WHERE id=?1", params![id, now]).ok();
            tx.commit().ok();
            return Err("approval proof mismatch".into());
        }
        tx.execute(
            "UPDATE approvals SET status='consumed', decided_ts=?2 WHERE id=?1 AND status='pending'",
            params![id, now],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(a)
    }

    pub fn decide_approval(&self, id: &str, decision: &str, now: i64) -> R<bool> {
        let n = self
            .lock()
            .execute(
                "UPDATE approvals SET status=?2, decided_ts=?3 WHERE id=?1 AND status='pending' AND expires_ts > ?3",
                params![id, decision, now],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub fn finish_approval(&self, id: &str, status: &str, result: &serde_json::Value) -> R<()> {
        let result = result.to_string();
        self.lock()
            .execute("UPDATE approvals SET status=?2, result_json=?3 WHERE id=?1", params![id, status, result])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn expire_approvals(&self, now: i64) -> R<u64> {
        let n = self
            .lock()
            .execute("UPDATE approvals SET status='expired', decided_ts=?1 WHERE status='pending' AND expires_ts <= ?1", params![now])
            .map_err(|e| e.to_string())?;
        Ok(n as u64)
    }

    // ---------- actions & audit ----------

    pub fn insert_action(&self, r: &ActionRecord) -> R<()> {
        let target = serde_json::to_string(&r.target).unwrap_or_default();
        let rollback = r.rollback.as_ref().map(|x| serde_json::to_string(x).unwrap_or_default());
        self.lock()
            .execute(
                "INSERT INTO actions(id, ts, approval_id, action_id, target_json, result, detail, rollback_json)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                params![r.id, r.ts, r.approval_id, r.action_id, target, r.result, r.detail, rollback],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn row_to_action(row: &rusqlite::Row<'_>) -> rusqlite::Result<ActionRecord> {
        let target: String = row.get("target_json")?;
        let rollback: Option<String> = row.get("rollback_json")?;
        Ok(ActionRecord {
            id: row.get("id")?,
            ts: row.get("ts")?,
            approval_id: row.get("approval_id")?,
            action_id: row.get("action_id")?,
            target: serde_json::from_str(&target).unwrap_or_default(),
            result: row.get("result")?,
            detail: row.get("detail")?,
            rollback: rollback.and_then(|s| serde_json::from_str(&s).ok()),
            rolled_back_ts: row.get("rolled_back_ts").ok(),
        })
    }

    pub fn action(&self, id: &str) -> R<Option<ActionRecord>> {
        let conn = self.lock();
        conn.query_row("SELECT * FROM actions WHERE id=?1", params![id], Store::row_to_action)
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn actions(&self, limit: usize) -> R<Vec<ActionRecord>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT * FROM actions ORDER BY ts DESC LIMIT ?1").map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![limit as i64], Store::row_to_action).map_err(|e| e.to_string())?;
        rows.map(|r| r.map_err(|e| e.to_string())).collect()
    }

    pub fn mark_rolled_back(&self, id: &str, ts: i64) -> R<()> {
        self.lock()
            .execute("UPDATE actions SET rolled_back_ts=?2 WHERE id=?1", params![id, ts])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn audit(&self, actor: &str, action: &str, target: &str, result: &str, detail: &str) -> R<()> {
        self.lock()
            .execute(
                "INSERT INTO audit(id, ts, actor, action, target, result, detail) VALUES(?1,?2,?3,?4,?5,?6,?7)",
                params![new_id("aud"), now_ms(), actor, action, clip(target, 200), result, clip(detail, MAX_TEXT)],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn audit_tail(&self, limit: usize) -> R<Vec<AuditEntry>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT * FROM audit ORDER BY ts DESC LIMIT ?1").map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![limit as i64], |row| {
                Ok(AuditEntry {
                    id: row.get("id")?,
                    ts: row.get("ts")?,
                    actor: row.get("actor")?,
                    action: row.get("action")?,
                    target: row.get("target")?,
                    result: row.get("result")?,
                    detail: row.get("detail")?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.map(|r| r.map_err(|e| e.to_string())).collect()
    }

    // ---------- sensors, FIM, meta, policy ----------

    pub fn upsert_sensor(&self, s: &SensorHealth, updated_ts: i64) -> R<()> {
        self.lock()
            .execute(
                "INSERT INTO sensors(id, label, state, last_event_ts, dropped, detail, updated_ts)
                 VALUES(?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(id) DO UPDATE SET label=?2, state=?3, last_event_ts=?4, dropped=?5, detail=?6, updated_ts=?7",
                params![s.id, s.label, s.state, s.last_event_ts, s.dropped as i64, clip(&s.detail, MAX_TEXT), updated_ts],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn sensors(&self) -> R<Vec<SensorHealth>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT * FROM sensors ORDER BY id").map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(SensorHealth {
                    id: row.get("id")?,
                    label: row.get("label")?,
                    state: row.get("state")?,
                    last_event_ts: row.get("last_event_ts")?,
                    dropped: row.get::<_, i64>("dropped")? as u64,
                    detail: row.get("detail")?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.map(|r| r.map_err(|e| e.to_string())).collect()
    }

    pub fn fim_get(&self, path: &str) -> R<Option<(i64, i64, String)>> {
        let conn = self.lock();
        conn.query_row("SELECT size, mtime, hash FROM fim WHERE path=?1", params![path], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .optional()
        .map_err(|e| e.to_string())
    }

    pub fn fim_paths(&self) -> R<Vec<String>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT path FROM fim ORDER BY path").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0)).map_err(|e| e.to_string())?;
        rows.map(|r| r.map_err(|e| e.to_string())).collect()
    }

    pub fn fim_put(&self, path: &str, size: i64, mtime: i64, hash: &str, now: i64) -> R<()> {
        self.lock()
            .execute(
                "INSERT INTO fim(path, size, mtime, hash, first_seen, last_seen) VALUES(?1,?2,?3,?4,?5,?5)
                 ON CONFLICT(path) DO UPDATE SET size=?2, mtime=?3, hash=?4, last_seen=?5",
                params![path, size, mtime, hash, now],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn meta_get(&self, k: &str) -> R<Option<String>> {
        let conn = self.lock();
        conn.query_row("SELECT v FROM meta WHERE k=?1", params![k], |row| row.get(0)).optional().map_err(|e| e.to_string())
    }

    pub fn meta_set(&self, k: &str, v: &str) -> R<()> {
        self.lock()
            .execute("INSERT INTO meta(k,v) VALUES(?1,?2) ON CONFLICT(k) DO UPDATE SET v=?2", params![k, v])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn policy_get(&self, k: &str) -> R<Option<String>> {
        let conn = self.lock();
        conn.query_row("SELECT v FROM policy WHERE k=?1", params![k], |row| row.get(0)).optional().map_err(|e| e.to_string())
    }

    pub fn policy_set(&self, k: &str, v: &str) -> R<()> {
        self.lock()
            .execute("INSERT INTO policy(k,v) VALUES(?1,?2) ON CONFLICT(k) DO UPDATE SET v=?2", params![k, v])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn counts(&self, now: i64) -> R<Counts> {
        let conn = self.lock();
        let events: i64 = conn.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0)).map_err(|e| e.to_string())?;
        let incidents_open: i64 = conn
            .query_row("SELECT COUNT(*) FROM incidents WHERE status='open'", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let approvals_pending: i64 = conn
            .query_row("SELECT COUNT(*) FROM approvals WHERE status='pending' AND expires_ts > ?1", params![now], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let actions: i64 = conn.query_row("SELECT COUNT(*) FROM actions", [], |r| r.get(0)).map_err(|e| e.to_string())?;
        Ok(Counts { events, incidents_open, approvals_pending, actions })
    }

    /// Bounded retention: age-based, then a hard cap on the event ring, then a WAL checkpoint. Returns counts pruned.
    pub fn prune(&self, now: i64) -> R<(u64, u64)> {
        let conn = self.lock();
        let mut pruned_events = 0u64;
        for (cutoff, sev) in [
            (now - 7 * DAY_MS, None),
            (now - 2 * DAY_MS, Some("'info','low'")),
        ] {
            let sql = match sev {
                Some(list) => format!("DELETE FROM events WHERE ts < {cutoff} AND severity IN ({list})"),
                None => format!("DELETE FROM events WHERE ts < {cutoff}"),
            };
            pruned_events += conn.execute(&sql, []).map_err(|e| e.to_string())? as u64;
        }
        let over: i64 = conn
            .query_row("SELECT MAX(0, COUNT(*) - ?1) FROM events", params![MAX_EVENTS], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if over > 0 {
            pruned_events += conn
                .execute(
                    "DELETE FROM events WHERE event_id IN (SELECT event_id FROM events ORDER BY ts ASC LIMIT ?1)",
                    params![over],
                )
                .map_err(|e| e.to_string())? as u64;
        }
        let pruned_incidents = conn
            .execute("DELETE FROM incidents WHERE status != 'open' AND last_ts < ?1", params![now - 30 * DAY_MS])
            .map_err(|e| e.to_string())? as u64;
        conn.execute("DELETE FROM approvals WHERE status != 'pending' AND created_ts < ?1", params![now - 7 * DAY_MS]).ok();
        conn.execute("DELETE FROM actions WHERE ts < ?1", params![now - 90 * DAY_MS]).ok();
        conn.execute("DELETE FROM audit WHERE ts < ?1", params![now - 90 * DAY_MS]).ok();
        conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);").ok();
        Ok((pruned_events, pruned_incidents))
    }

    pub fn db_bytes(&self) -> u64 {
        let conn = self.lock();
        conn.query_row("PRAGMA page_count", [], |r| r.get::<_, i64>(0)).unwrap_or(0) as u64
            * conn.query_row("PRAGMA page_size", [], |r| r.get::<_, i64>(0)).unwrap_or(0) as u64
    }
}

/// Constant-time comparison for the approval proof (length differences are not secret here, values are).
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
