use std::cell::{Cell, RefCell};

use nanocode::session_host::{InboxHost, LoggedEvent};
use nanocode_code_mode::embedded::HostFuture;
#[cfg(not(nanocode_gates_only))]
use nanocode_code_mode::remote::CodeModeExecutors;
use serde::Serialize;
use serde_json::{Map, Value, json};

use super::bridge::{call_with, monotonic_ms, notify_bytes, notify_with};
#[cfg(not(nanocode_gates_only))]
use super::remote;

thread_local! {
    static LIVE: Cell<bool> = const { Cell::new(true) };
    static PUBLISHED: Cell<bool> = const { Cell::new(true) };
    static READS: RefCell<Option<Vec<String>>> = const { RefCell::new(None) };
}

pub(crate) struct Saved {
    live: bool,
    published: bool,
    reads: Option<Vec<String>>,
}

pub(crate) fn save() -> Saved {
    let saved = Saved {
        live: LIVE.get(),
        published: PUBLISHED.get(),
        reads: READS.take(),
    };
    LIVE.set(true);
    PUBLISHED.set(true);
    saved
}

pub(crate) fn restore(saved: Saved) {
    LIVE.set(saved.live);
    PUBLISHED.set(saved.published);
    READS.set(saved.reads);
}

pub fn configure(live: bool, published: bool, reads: Option<Vec<String>>) {
    LIVE.set(live);
    PUBLISHED.set(published);
    READS.set(reads);
}

pub fn read(reads: Option<Vec<String>>) {
    READS.set(reads);
}

const AGENT_PREFIX: &str = r#"{"source":"agent","event":{"type":""#;

fn unread(body: &str) -> Option<&str> {
    let rest = body.strip_prefix(AGENT_PREFIX)?;
    let kind = &rest[..rest.find('"')?];
    READS
        .with_borrow(|reads| {
            reads
                .as_ref()
                .is_some_and(|reads| !reads.iter().any(|read| read == kind))
        })
        .then_some(kind)
}

fn length(bytes: usize) -> Result<[u8; 4], String> {
    u32::try_from(bytes)
        .map(u32::to_le_bytes)
        .map_err(|error| error.to_string())
}

pub struct WorkerInbox {
    runtime_id: String,
    started_ms: f64,
    #[cfg(not(nanocode_gates_only))]
    executors: CodeModeExecutors,
    live_deltas: bool,
}

impl WorkerInbox {
    #[cfg(not(nanocode_gates_only))]
    pub const fn new(
        runtime_id: String,
        started_ms: f64,
        executors: CodeModeExecutors,
        live_deltas: bool,
    ) -> Self {
        Self {
            runtime_id,
            started_ms,
            executors,
            live_deltas,
        }
    }

    #[cfg(nanocode_gates_only)]
    pub const fn new(runtime_id: String, started_ms: f64, live_deltas: bool) -> Self {
        Self {
            runtime_id,
            started_ms,
            live_deltas,
        }
    }
}

const EVENTS_FRAME: u8 = 1;

pub async fn publish(events: Vec<LoggedEvent>) -> Result<(), String> {
    if events.is_empty() || !PUBLISHED.get() {
        return Ok(());
    }
    let size = events
        .iter()
        .map(|event| {
            28 + event.request_id.as_ref().map_or(0, String::len) + event.event.get().len()
        })
        .sum::<usize>();
    let mut frame = Vec::with_capacity(5 + size);
    frame.push(EVENTS_FRAME);
    frame.extend_from_slice(&length(events.len())?);
    for event in &events {
        frame.extend_from_slice(&(event.seq as f64).to_le_bytes());
        frame.extend_from_slice(&(event.created_at as f64).to_le_bytes());
        match &event.request_id {
            Some(id) => {
                frame.extend_from_slice(&length(id.len())?);
                frame.extend_from_slice(id.as_bytes());
            }
            None => frame.extend_from_slice(&u32::MAX.to_le_bytes()),
        }
        let body = event.event.get();
        match unread(body) {
            Some(kind) => {
                frame.extend_from_slice(&u32::MAX.to_le_bytes());
                frame.extend_from_slice(&length(kind.len())?);
                frame.extend_from_slice(kind.as_bytes());
            }
            None => {
                frame.extend_from_slice(&length(body.len())?);
                frame.extend_from_slice(body.as_bytes());
            }
        }
    }
    notify_bytes(&frame);
    Ok(())
}

#[derive(Serialize)]
struct Live<'a> {
    op: &'static str,
    events: &'a [LoggedEvent],
}

impl InboxHost for WorkerInbox {
    fn publish(&self, events: Vec<LoggedEvent>) -> HostFuture<'_, Result<(), String>> {
        Box::pin(publish(events))
    }

    fn live_deltas(&self) -> bool {
        self.live_deltas && LIVE.get()
    }

    fn live_progress(&self) -> bool {
        LIVE.get()
    }

    fn publish_live(&self, events: Vec<LoggedEvent>) -> HostFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if events.is_empty() || !LIVE.get() {
                return Ok(());
            }
            notify_with(&Live {
                op: "live_events",
                events: &events,
            })
        })
    }

    fn annotate(&self) -> Map<String, Value> {
        let mut annotation = Map::new();
        annotation.insert(
            "host_timing".into(),
            json!({"runtime_id": self.runtime_id, "received_ms": monotonic_ms() - self.started_ms}),
        );
        annotation
    }

    fn finishing(&self, request_id: &str) -> HostFuture<'_, Map<String, Value>> {
        let request = json!({"op": "turn_finished", "request_id": request_id});
        Box::pin(async move {
            match call_with(&request).await {
                Ok(Value::Object(fields)) => fields,
                _ => Map::new(),
            }
        })
    }

    #[cfg(not(nanocode_gates_only))]
    fn place(&self, session_id: &str, hand: Option<&str>) {
        self.executors.select_prompt_hand(session_id, hand);
        self.executors.await_replacement(false);
    }

    #[cfg(nanocode_gates_only)]
    fn place(&self, _session_id: &str, _hand: Option<&str>) {}

    #[cfg(not(nanocode_gates_only))]
    fn idle(&self) -> bool {
        !remote::busy()
    }

    #[cfg(nanocode_gates_only)]
    fn idle(&self) -> bool {
        true
    }
}
