use std::cell::Cell;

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
}

pub(crate) fn save() -> (bool, bool) {
    let saved = (LIVE.get(), PUBLISHED.get());
    LIVE.set(true);
    PUBLISHED.set(true);
    saved
}

pub(crate) fn restore(saved: (bool, bool)) {
    LIVE.set(saved.0);
    PUBLISHED.set(saved.1);
}

pub fn configure(live: bool, published: bool) {
    LIVE.set(live);
    PUBLISHED.set(published);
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
            24 + event.request_id.as_ref().map_or(0, String::len) + event.event.get().len()
        })
        .sum::<usize>();
    let mut frame = Vec::with_capacity(5 + size);
    frame.push(EVENTS_FRAME);
    frame.extend_from_slice(
        &u32::try_from(events.len())
            .map_err(|error| error.to_string())?
            .to_le_bytes(),
    );
    for event in &events {
        frame.extend_from_slice(&(event.seq as f64).to_le_bytes());
        frame.extend_from_slice(&(event.created_at as f64).to_le_bytes());
        match &event.request_id {
            Some(id) => {
                frame.extend_from_slice(
                    &u32::try_from(id.len())
                        .map_err(|error| error.to_string())?
                        .to_le_bytes(),
                );
                frame.extend_from_slice(id.as_bytes());
            }
            None => frame.extend_from_slice(&u32::MAX.to_le_bytes()),
        }
        let body = event.event.get().as_bytes();
        frame.extend_from_slice(
            &u32::try_from(body.len())
                .map_err(|error| error.to_string())?
                .to_le_bytes(),
        );
        frame.extend_from_slice(body);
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
