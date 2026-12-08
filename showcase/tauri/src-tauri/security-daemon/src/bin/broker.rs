//! `jarvis-sec-broker`: the minimal privileged half of the Security Guardian.
//!
//! It is started by `jarvis-securityd` for one privileged action — or by systemd's socket unit, one process per
//! connection — and reads a single JSON envelope on stdin (never argv, so the proof is not world-readable), asks the
//! daemon to consume the approval (single use, TTL, target binding), checks the envelope against what came back,
//! re-verifies the target one more time, and then performs only the typed action.
//!
//! It never reads a command string and never invokes a shell.

#[cfg(unix)]
fn main() {
    std::process::exit(run());
}

#[cfg(not(unix))]
fn main() {
    eprintln!("jarvis-sec-broker is a Unix helper");
    std::process::exit(1);
}

#[cfg(unix)]
fn run() -> i32 {
    use std::io::Read;
    let args: Vec<String> = std::env::args().skip(1).collect();
    // `--from-daemon`: started by the daemon with the envelope on a pipe. `--stdio`: the same envelope, on the socket
    // systemd accepted for the installed root broker (StandardInput=socket). Both read one JSON document and stop.
    if !args.iter().any(|a| a == "--from-daemon" || a == "--stdio") {
        eprintln!("jarvis-sec-broker is started by jarvis-securityd (--from-daemon) or by its socket unit (--stdio); it takes no other commands.");
        return 2;
    }
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        return fail("could not read the envelope");
    }
    let envelope: serde_json::Value = match serde_json::from_str(&input) {
        Ok(v) => v,
        Err(e) => return fail(&format!("envelope: {e}")),
    };
    let field = |k: &str| envelope.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let approval_id = field("approval_id");
    let nonce = field("nonce");
    let action_id = field("action_id");
    let socket = std::path::PathBuf::from(field("socket"));
    let data_dir = std::path::PathBuf::from(field("data_dir"));
    let target: jarvis_securityd::schema::ActionTarget = envelope
        .get("target")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();

    use jarvis_securityd::{actions, ipc, schema::Approval};

    // 1. Consume the proof. Anything wrong here (used, expired, mismatched, wrong policy) and nothing runs.
    let reply = match ipc::request(
        &socket,
        "consume_approval",
        serde_json::json!({ "id": approval_id, "nonce": nonce }),
    ) {
        Ok(v) => v,
        Err(e) => return fail(&format!("approval refused: {e}")),
    };
    let approval: Approval = match reply.get("approval").cloned().and_then(|v| serde_json::from_value(v).ok()) {
        Some(a) => a,
        None => return fail("approval reply did not parse"),
    };

    // 2. The envelope the broker was handed must be exactly the one that was approved.
    if !ipc::approval_matches(&approval, &action_id, &target) {
        return fail("envelope does not match the approval (action or target changed)");
    }

    // 3. Last check against live state, then the typed action only.
    if let Err(e) = actions::verify_target(&approval.target) {
        return fail(&e);
    }
    match actions::execute(&approval.action_id, &approval.target, &data_dir) {
        Ok(outcome) => {
            println!(
                "{}",
                serde_json::json!({
                    "ok": true,
                    "result": outcome.result,
                    "detail": outcome.detail,
                    "rollback": outcome.rollback,
                })
            );
            0
        }
        Err(e) => fail(&e),
    }
}

#[cfg(unix)]
fn fail(message: &str) -> i32 {
    println!("{}", serde_json::json!({ "ok": false, "error": message }));
    1
}
