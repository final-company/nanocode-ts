use std::{sync::Arc, time::Duration};

use nanocode::{
    durability::{SessionStore, StoreError},
    session_host::{
        EventLog, Guarded, ImportedTurn, LogEntry, LogPage, LoggedEvent, Recording, Replaced,
        Started, Submission, Submitted, TurnLog, TurnRecord, TurnState,
    },
    turnlog::{EffectClass, EffectGate, OneLog},
};
use nanocode_code_mode::{code_mode::CellJournals, embedded::HostFuture};
use serde_json::{Map, Value, value::RawValue};

use super::gates::Gates;

type Logged<'a, T> = HostFuture<'a, Result<T, StoreError>>;

pub enum Log {
    Gates(Gates),
    One(Arc<OneLog>),
}

impl Log {
    pub fn settle_durably(&self) {
        if let Self::One(log) = self {
            log.settle_durably();
        }
    }

    pub fn declare(&self, tool: impl Into<String>, class: EffectClass) {
        match self {
            Self::Gates(gates) => gates.declare(tool, class),
            Self::One(log) => log.declare(tool, class),
        }
    }

    pub fn session_store(&self) -> Result<SessionStore, String> {
        match self {
            Self::Gates(gates) => gates.session_store(),
            Self::One(log) => nanocode::session_store(log.store())
                .map(SessionStore::with_logged_prompts)
                .map_err(|error| error.to_string()),
        }
    }

    pub fn gate(&self) -> Arc<dyn EffectGate> {
        match self {
            Self::Gates(gates) => gates.gate(),
            Self::One(log) => log.gate(),
        }
    }

    pub async fn journals(&self) -> Result<CellJournals, StoreError> {
        match self {
            Self::Gates(_) => Ok(CellJournals::new()),
            Self::One(log) => log.journals().await,
        }
    }

    pub async fn effect(&self, key: &str, value: Box<RawValue>) -> Result<u64, StoreError> {
        match self {
            Self::Gates(_) => Err(Gates::refused("hand effect rows")),
            Self::One(log) => log.effect(key, value).await,
        }
    }

    pub async fn submit(&self, submission: &Submission) -> Result<Submitted, StoreError> {
        match self {
            Self::Gates(gates) => gates.turns()?.submit(submission).await,
            Self::One(log) => log.submit(submission).await,
        }
    }

    pub async fn submit_buffered(&self, submission: &Submission) -> Result<Submitted, StoreError> {
        match self {
            Self::Gates(gates) => gates.turns()?.submit(submission).await,
            Self::One(log) => log.submit_buffered(submission).await,
        }
    }

    pub async fn append(&self, entries: &[LogEntry]) -> Result<Vec<LoggedEvent>, StoreError> {
        match self {
            Self::Gates(_) => Err(Gates::refused("host events")),
            Self::One(log) => log.append(entries).await,
        }
    }

    pub async fn turn(&self, request_id: &str) -> Result<Option<TurnRecord>, StoreError> {
        match self {
            Self::Gates(gates) => TurnLog::turn(gates.turns()?, request_id).await,
            Self::One(log) => log.turn(request_id).await,
        }
    }

    pub async fn pending(&self) -> Result<Vec<TurnRecord>, StoreError> {
        match self {
            Self::Gates(gates) => TurnLog::pending(gates.turns()?).await,
            Self::One(log) => log.pending().await,
        }
    }

    pub async fn finish(
        &self,
        request_id: &str,
        state: TurnState,
        fields: &Map<String, Value>,
    ) -> Result<Option<(TurnRecord, LoggedEvent)>, StoreError> {
        match self {
            Self::Gates(gates) => TurnLog::finish(gates.turns()?, request_id, state, fields).await,
            Self::One(log) => log.finish(request_id, state, fields).await,
        }
    }

    pub async fn cancel(
        &self,
        request_id: &str,
        fields: &Map<String, Value>,
    ) -> Result<Option<(TurnRecord, Option<LoggedEvent>)>, StoreError> {
        match self {
            Self::Gates(gates) => TurnLog::cancel(gates.turns()?, request_id, fields).await,
            Self::One(log) => log.cancel(request_id, fields).await,
        }
    }

    pub async fn interrupted(&self, request_id: &str, note: &str) -> Result<(), StoreError> {
        match self {
            Self::Gates(_) => Err(Gates::refused("interruption notes")),
            Self::One(log) => log.interrupted(request_id, note).await,
        }
    }

    pub async fn retry(
        &self,
        request_id: &str,
        error: &str,
        kind: &str,
        retry_at: u64,
    ) -> Result<Option<(TurnRecord, Option<LoggedEvent>)>, StoreError> {
        match self {
            Self::Gates(_) => Err(Gates::refused("turn retries")),
            Self::One(log) => log.retry(request_id, error, kind, retry_at).await,
        }
    }

    pub async fn import(&self, turns: &[ImportedTurn]) -> Result<usize, StoreError> {
        match self {
            Self::Gates(_) => Err(Gates::refused("imported turns")),
            Self::One(log) => log.import(turns).await,
        }
    }

    pub async fn import_events(
        &self,
        after: u64,
        events: &[LoggedEvent],
    ) -> Result<u64, StoreError> {
        match self {
            Self::Gates(_) => Err(Gates::refused("imported events")),
            Self::One(log) => log.import_events(after, events).await,
        }
    }

    pub async fn replace_queued(
        &self,
        request_id: &str,
        edit_id: &str,
        text: &str,
    ) -> Result<Replaced, StoreError> {
        match self {
            Self::Gates(_) => Err(Gates::refused("queued edits")),
            Self::One(log) => log.replace_queued(request_id, edit_id, text).await,
        }
    }

    pub async fn page(&self, after: u64, limit: usize) -> Result<LogPage, StoreError> {
        match self {
            Self::Gates(_) => Err(Gates::refused("event pages")),
            Self::One(log) => log.page(after, limit).await,
        }
    }

    pub async fn page_bounded(
        &self,
        after: u64,
        limit: usize,
        max_bytes: usize,
    ) -> Result<LogPage, StoreError> {
        match self {
            Self::Gates(_) => Err(Gates::refused("event pages")),
            Self::One(log) => log.page_bounded(after, limit, max_bytes).await,
        }
    }

    pub async fn turn_page(
        &self,
        request_id: &str,
        after: u64,
        limit: usize,
    ) -> Result<LogPage, StoreError> {
        match self {
            Self::Gates(_) => Err(Gates::refused("event pages")),
            Self::One(log) => log.turn_page(request_id, after, limit).await,
        }
    }

    pub async fn turn_page_bounded(
        &self,
        request_id: &str,
        after: u64,
        limit: usize,
        max_bytes: usize,
    ) -> Result<LogPage, StoreError> {
        match self {
            Self::Gates(_) => Err(Gates::refused("event pages")),
            Self::One(log) => {
                log.turn_page_bounded(request_id, after, limit, max_bytes)
                    .await
            }
        }
    }
}

impl EventLog for Log {
    fn record<'a>(
        &'a self,
        recording: Recording<'a>,
    ) -> HostFuture<'a, Result<Vec<LoggedEvent>, String>> {
        match self {
            Self::Gates(gates) => match gates.turns() {
                Ok(turns) => EventLog::record(turns, recording),
                Err(error) => Box::pin(async move { Err(error.to_string()) }),
            },
            Self::One(log) => EventLog::record(log.as_ref(), recording),
        }
    }

    fn flush(&self) -> Logged<'_, ()> {
        match self {
            Self::Gates(gates) => match gates.turns() {
                Ok(turns) => EventLog::flush(turns),
                Err(error) => Box::pin(async move { Err(error) }),
            },
            Self::One(log) => EventLog::flush(log.as_ref()),
        }
    }

    fn tick(&self) -> Option<Duration> {
        match self {
            Self::Gates(gates) => gates.turns().ok().and_then(EventLog::tick),
            Self::One(log) => EventLog::tick(log.as_ref()),
        }
    }
}

fn opened<'a, T: 'a>(
    gates: &'a Gates,
    call: impl FnOnce(&'a nanocode::gates::GateLog) -> Logged<'a, T>,
) -> Logged<'a, T> {
    match gates.turns() {
        Ok(turns) => call(turns),
        Err(error) => Box::pin(async move { Err(error) }),
    }
}

impl TurnLog for Log {
    fn turn<'a>(&'a self, request_id: &'a str) -> Logged<'a, Option<TurnRecord>> {
        match self {
            Self::Gates(gates) => opened(gates, |turns| TurnLog::turn(turns, request_id)),
            Self::One(log) => TurnLog::turn(log.as_ref(), request_id),
        }
    }

    fn pending(&self) -> Logged<'_, Vec<TurnRecord>> {
        match self {
            Self::Gates(gates) => opened(gates, TurnLog::pending),
            Self::One(log) => TurnLog::pending(log.as_ref()),
        }
    }

    fn start<'a>(&'a self, request_id: &'a str) -> Logged<'a, Option<Started>> {
        match self {
            Self::Gates(gates) => opened(gates, |turns| TurnLog::start(turns, request_id)),
            Self::One(log) => TurnLog::start(log.as_ref(), request_id),
        }
    }

    fn finish<'a>(
        &'a self,
        request_id: &'a str,
        state: TurnState,
        fields: &'a Map<String, Value>,
    ) -> Logged<'a, Option<(TurnRecord, LoggedEvent)>> {
        match self {
            Self::Gates(gates) => opened(gates, |turns| {
                TurnLog::finish(turns, request_id, state, fields)
            }),
            Self::One(log) => TurnLog::finish(log.as_ref(), request_id, state, fields),
        }
    }

    fn cancel<'a>(
        &'a self,
        request_id: &'a str,
        fields: &'a Map<String, Value>,
    ) -> Logged<'a, Option<(TurnRecord, Option<LoggedEvent>)>> {
        match self {
            Self::Gates(gates) => opened(gates, |turns| TurnLog::cancel(turns, request_id, fields)),
            Self::One(log) => TurnLog::cancel(log.as_ref(), request_id, fields),
        }
    }

    fn withdraw_steered<'a>(
        &'a self,
        request_id: &'a str,
        digest: &'a str,
    ) -> Logged<'a, Option<(TurnRecord, LoggedEvent)>> {
        match self {
            Self::Gates(gates) => opened(gates, |turns| {
                TurnLog::withdraw_steered(turns, request_id, digest)
            }),
            Self::One(log) => TurnLog::withdraw_steered(log.as_ref(), request_id, digest),
        }
    }

    fn replace_queued<'a>(
        &'a self,
        request_id: &'a str,
        edit_id: &'a str,
        text: &'a str,
        steering: bool,
    ) -> Logged<'a, Guarded<Replaced>> {
        match self {
            Self::Gates(gates) => opened(gates, |turns| {
                TurnLog::replace_queued(turns, request_id, edit_id, text, steering)
            }),
            Self::One(log) => {
                TurnLog::replace_queued(log.as_ref(), request_id, edit_id, text, steering)
            }
        }
    }
}
