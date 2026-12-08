//! JARVIS V2 Security Guardian: the unprivileged observer, correlator and approval manager.
//!
//! Split from the UI and from the AI on purpose. The sidecar talks to it over a 0600 Unix socket with `SO_PEERCRED`
//! checks; the AI never does. Privileged changes go through the separate `jarvis-sec-broker`, and every one of them
//! needs an unexpired, single-use, target-matched approval from a human.
//!
//! Linux is the supported target (procfs, journald, nftables). The crate still compiles on other Unixes for the
//! portable pieces (store, rules, approvals), where the sensors honestly report `unavailable`.

#[cfg(unix)]
pub mod actions;
#[cfg(unix)]
pub mod approvals;
#[cfg(unix)]
pub mod daemon;
#[cfg(unix)]
pub mod ipc;
#[cfg(unix)]
pub mod rules;
#[cfg(unix)]
pub mod schema;
#[cfg(unix)]
pub mod sensors;
#[cfg(unix)]
pub mod service;
#[cfg(unix)]
pub mod store;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const PROTOCOL_VERSION: u32 = 1;
