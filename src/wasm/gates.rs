use std::sync::{Arc, Mutex, OnceLock};

use nanocode::{
    durability::{SessionStore, StoreError},
    session_host::{LoggedEvent, Started, TurnState},
    gates::{
        Decided, Extract, Extracted, GateConfig, GateEffects, GateFactLog, GateFacts, GateLog,
        GateStateStore, Intended, Policy, SharedGates, Summarized, Tools, Used, Window,
        log::{
            AtRisk, Block, Codec, Dictionary, Key, LEVEL_MIN, Level, SqlGates, Status,
            ThinkingRetention,
        },
    },
    tool_contract::ToolOutput,
};
use nanocode_tool_host::{
    effects::{EffectGate, Recovered},
    embedded::HostFuture,
};
use nanocode_turnlog::{EffectClass, Effects};
use nanocode_sync::Atom;
use serde_json::value::RawValue;

use super::{shard::HostShards, store::GateWorker};

pub const CODE_MODE_TOOLS: [&str; 2] = ["exec", "wait"];

const UNSET: &str = "the gate log reads no model output before its session opens";

#[derive(Default)]
pub struct HostExtract(OnceLock<Arc<dyn Extract>>);

impl HostExtract {
    fn inner(&self) -> Result<&dyn Extract, String> {
        self.0
            .get()
            .map(AsRef::as_ref)
            .ok_or_else(|| UNSET.to_owned())
    }
}

impl Extract for HostExtract {
    fn blocks(&self, response: &RawValue) -> Result<Extracted, String> {
        self.inner()?.blocks(response)
    }

    fn response(&self, blocks: &[Block]) -> Result<Box<RawValue>, String> {
        self.inner()?.response(blocks)
    }

    fn intended(&self, blocks: &[Block], block: usize) -> Option<Intended> {
        self.inner().ok()?.intended(blocks, block)
    }

    fn native(&self, blocks: &[Block], block: usize) -> Option<Used> {
        self.inner().ok()?.native(blocks, block)
    }

    fn tools(&self) -> Option<&[String]> {
        self.inner().ok()?.tools()
    }

    fn unlisted(&self, id: &str, tool: &str, input: &[u8]) -> Result<Block, String> {
        self.inner()?.unlisted(id, tool, input)
    }

    fn arguments(&self, input: &[u8]) -> Result<Vec<u8>, String> {
        self.inner()?.arguments(input)
    }

    fn unlisted_arguments(&self, native: &[u8]) -> Result<Vec<u8>, String> {
        self.inner()?.unlisted_arguments(native)
    }

    fn result(&self, output: &RawValue) -> Result<(Status, Vec<u8>), String> {
        self.inner()?.result(output)
    }

    fn result_bytes<'a>(
        &self,
        output: &'a RawValue,
    ) -> Result<(Status, std::borrow::Cow<'a, [u8]>), String> {
        self.inner()?.result_bytes(output)
    }

    fn output(&self, status: Status, bytes: &[u8]) -> Result<Box<RawValue>, String> {
        self.inner()?.output(status, bytes)
    }

    fn content(&self, output: &RawValue) -> Option<(Status, Vec<u8>)> {
        self.inner().ok()?.content(output)
    }

    fn contained(&self, status: Status, bytes: &[u8]) -> Result<Box<RawValue>, String> {
        self.inner()?.contained(status, bytes)
    }

    fn recovered(&self, output: &ToolOutput) -> Option<Box<RawValue>> {
        self.inner().ok()?.recovered(output)
    }

    fn failed(&self, text: &str) -> Result<Box<RawValue>, String> {
        self.inner()?.failed(text)
    }

    fn decided(&self, decision: &RawValue) -> Decided {
        self.inner()
            .map_or(Decided::Template, |inner| inner.decided(decision))
    }

    fn spliced(&self, decision: &RawValue) -> Vec<serde_json::Value> {
        self.inner()
            .map_or_else(|_| Vec::new(), |inner| inner.spliced(decision))
    }

    fn compaction(&self, decision: &RawValue, response: &RawValue) -> Result<Vec<u8>, String> {
        self.inner()?.compaction(decision, response)
    }

    fn summary(&self, bytes: &[u8]) -> Result<Summarized, String> {
        self.inner()?.summary(bytes)
    }
}

pub struct HostTools(Atom<Effects>);

impl Tools for HostTools {
    fn effect(&self, tool: &str) -> EffectClass {
        self.0.read(|effects| effects.of(tool))
    }

    fn recover<'a>(
        &'a self,
        tool: &'a str,
        _key: &'a Key,
    ) -> HostFuture<'a, Result<Recovered, String>> {
        let recovered = if CODE_MODE_TOOLS.contains(&tool) {
            Recovered::NotDispatched
        } else {
            Recovered::Unknown
        };
        Box::pin(async move { Ok(recovered) })
    }
}

pub struct Gates {
    extract: Arc<HostExtract>,
    facts: Arc<GateFacts>,
    log: Arc<GateFactLog>,
    tools: Arc<HostTools>,
    turns: OnceLock<GateLog>,
    acknowledges: bool,
    withheld: Mutex<Vec<LoggedEvent>>,
}

thread_local! {
    static ACKNOWLEDGES: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static AT_RISK: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
    static PINS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static SHARDED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static SOLE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static SNAPSHOTS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static STORE: std::cell::RefCell<Option<SharedGates>> = const { std::cell::RefCell::new(None) };
}

pub(crate) type Saved = (bool, bool, bool, Option<SharedGates>, Option<u64>, bool, bool);

pub(crate) fn save() -> Saved {
    let saved = (
        SHARDED.get(),
        SOLE.get(),
        SNAPSHOTS.get(),
        STORE.with(|v| v.borrow_mut().take()),
        AT_RISK.get(),
        PINS.get(),
        ACKNOWLEDGES.get(),
    );
    SHARDED.set(false);
    SOLE.set(false);
    SNAPSHOTS.set(false);
    AT_RISK.set(None);
    PINS.set(false);
    ACKNOWLEDGES.set(false);
    saved
}

pub(crate) fn restore(saved: Saved) {
    SHARDED.set(saved.0);
    SOLE.set(saved.1);
    SNAPSHOTS.set(saved.2);
    STORE.with(|v| *v.borrow_mut() = saved.3);
    AT_RISK.set(saved.4);
    PINS.set(saved.5);
    ACKNOWLEDGES.set(saved.6);
}

pub fn configure_at_risk(max: Option<u64>) {
    AT_RISK.set(max);
}

/// A host that answers callers before a turn's first gate, and keeps no
/// durable copy of the turns it accepted, has each started turn's prompt
/// written as a gate before the turn is reported running.
pub fn configure_acknowledges(acknowledges: bool) {
    ACKNOWLEDGES.set(acknowledges);
}

pub fn configure_pins(pins: bool) {
    PINS.set(pins);
}

pub fn configure_shard(sharded: bool) {
    SHARDED.set(sharded);
}

pub fn configure_sole_writer(sole: bool) {
    SOLE.set(sole);
}

pub fn configure_snapshots(snapshots: bool) {
    SNAPSHOTS.set(snapshots);
    if snapshots {
        nanocode::gates::log::sim::write_snapshots_at(
            nanocode::gates::log::formats::CHUNKED_SNAPSHOT,
        );
        nanocode::gates::log::sim::release_snapshot_turns(true);
    }
}

#[cfg(feature = "full")]
pub(crate) fn reset_store() {
    STORE.with_borrow_mut(|cached| *cached = None);
}

pub(crate) async fn store() -> Result<SharedGates, StoreError> {
    if let Some(store) = STORE.with_borrow(Clone::clone) {
        return Ok(store);
    }
    let opened: SharedGates = if SHARDED.get() {
        Arc::new(HostShards)
    } else if SOLE.get() {
        let sole = SqlGates::sole(Arc::new(GateWorker::log())).await?;
        Arc::new(if SNAPSHOTS.get() {
            sole.with_snapshots()
        } else {
            sole
        })
    } else {
        log_store().await?
    };
    STORE.with_borrow_mut(|cached| *cached = Some(Arc::clone(&opened)));
    Ok(opened)
}

// A Postgres session may still hold only the turn log it started on, and
// PgLegacyMigrator reads that log through nanocode's turn log, so only the
// full module opens one. The gates module opens sole-writer and sharded hosts.
#[cfg(feature = "full")]
async fn log_store() -> Result<SharedGates, StoreError> {
    use nanocode::gates::migrate::PgLegacyMigrator;

    let host = Arc::new(GateWorker::log());
    let migrator = Arc::new(PgLegacyMigrator::new(Arc::clone(&host)));
    Ok(Arc::new(SqlGates::log(host).await?.with_legacy(migrator)))
}

#[cfg(not(feature = "full"))]
async fn log_store() -> Result<SharedGates, StoreError> {
    Err(StoreError::Backend(
        "nanocode_wasm_gates.wasm opens gate sessions only on a sole_writer or sharded host; \
         open a Postgres gate session with nanocode_wasm.wasm, which migrates its turn log"
            .to_owned(),
    ))
}

fn unkept(what: &str) -> StoreError {
    StoreError::NotCommitted(format!("a minimum write set session keeps no {what}"))
}

impl Gates {
    pub const fn facts(&self) -> &Arc<GateFacts> {
        &self.facts
    }

    pub async fn new(session_id: &str, resend_turns: u64) -> Result<Self, StoreError> {
        let level = Level::new(LEVEL_MIN).ok_or_else(|| {
            StoreError::Backend("the lowest zstd level is not a level".to_owned())
        })?;
        let extract = Arc::new(HostExtract::default());
        let effects = CODE_MODE_TOOLS
            .iter()
            .fold(Effects::builtin(), |e, name| e.declare(*name, EffectClass::None));
        let tools = Arc::new(HostTools(Atom::new(effects)));
        let facts = GateFacts::new(GateConfig {
            store: store().await?,
            policy: Policy {
                codec: Codec::Zstd {
                    level,
                    dictionary: Dictionary::NONE,
                },
                at_risk: AtRisk { max: AT_RISK.get() },
                seen: Window::Turns(resend_turns),
                thinking: ThinkingRetention::Session,
            },
            extract: Arc::clone(&extract) as Arc<dyn Extract>,
            tools: Arc::clone(&tools) as Arc<dyn Tools>,
            workspace: None,
        });
        let facts = Arc::new(if PINS.get() {
            facts.pin_model_boundaries()
        } else {
            facts
        });
        let log = facts.log(session_id);
        Ok(Self {
            extract,
            facts,
            log,
            tools,
            turns: OnceLock::new(),
            acknowledges: ACKNOWLEDGES.get(),
            withheld: Mutex::new(Vec::new()),
        })
    }

    /// Holds a submitted turn's queued event, when the host asked for each
    /// started turn's prompt to be written before it is reported, until
    /// [`Self::started`] has written that prompt. A queued turn is written
    /// nowhere, so a caller told it was queued would otherwise wait on a turn
    /// a crash before its first gate loses. Returns the event to publish now.
    pub fn withhold(&self, event: LoggedEvent) -> Option<LoggedEvent> {
        if !self.acknowledges {
            return Some(event);
        }
        self.withheld
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(event);
        None
    }

    /// Drops a turn's withheld queued event, as when it is cancelled before
    /// it starts: no prompt of it is ever written.
    pub fn discard(&self, request_id: &str) {
        drop(self.taken(request_id));
    }

    fn taken(&self, request_id: &str) -> Vec<LoggedEvent> {
        let mut withheld = self
            .withheld
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (taken, kept) = std::mem::take(&mut *withheld)
            .into_iter()
            .partition(|event| event.request_id.as_deref() == Some(request_id));
        *withheld = kept;
        taken
    }

    /// Writes a started turn's prompt as a gate when the host asked for it,
    /// and returns the turn's withheld queued event, now safe to publish
    /// before its running event. A started turn's prompt otherwise reaches
    /// storage with its first gate.
    pub async fn started(&self, started: &Option<Started>) -> Result<Vec<LoggedEvent>, StoreError> {
        let Some(started) = started
            .as_ref()
            .filter(|started| self.acknowledges && started.previous == TurnState::Queued)
        else {
            return Ok(Vec::new());
        };
        let queued = self.taken(&started.record.request_id);
        self.log
            .ack()
            .await
            .map_err(|error| StoreError::NotCommitted(error.to_string()))?;
        Ok(queued)
    }

    pub fn declare(&self, tool: impl Into<String>, class: EffectClass) {
        let tool = tool.into();
        self.tools
            .0
            .update(|effects| effects.insert(tool.clone(), class));
    }

    pub fn extract(&self, extract: Arc<dyn Extract>) -> Result<(), String> {
        self.extract
            .0
            .set(extract)
            .map_err(|_| "a gate log session reads one provider's model output".to_owned())
    }

    pub fn gate(&self) -> Arc<dyn EffectGate> {
        Arc::new(GateEffects::new(Arc::clone(&self.log)))
    }

    pub fn session_store(&self) -> Result<SessionStore, String> {
        nanocode::session_store(GateStateStore::new(Arc::clone(&self.facts)))
            .map_err(|error| error.to_string())
    }

    pub async fn open(&self, session_id: &str) -> Result<(), StoreError> {
        let turns = match crate::resume::take_resumed() {
            Some((resumable, true)) => {
                GateLog::open_recovered(Arc::clone(&self.log), session_id, resumable).await?
            }
            Some((resumable, false)) => {
                self.log
                    .task_resumable(resumable)
                    .await
                    .map_err(|error| StoreError::NotCommitted(error.to_string()))?;
                GateLog::open_resumed(Arc::clone(&self.log), session_id)?
            }
            None => GateLog::open(Arc::clone(&self.log), session_id).await?,
        };
        self.turns
            .set(turns)
            .map_err(|_| StoreError::NotCommitted("the gate log session is open".to_owned()))
    }

    pub fn turns(&self) -> Result<&GateLog, StoreError> {
        self.turns
            .get()
            .ok_or_else(|| StoreError::NotCommitted("the gate log session is not open".to_owned()))
    }

    #[cfg(not(nanocode_gates_only))]
    pub async fn log_query(&self, session_id: &str) -> Result<Arc<dyn nanocode::tool_contract::Tool>, StoreError> {
        let sessions: Arc<dyn nanocode::log_query::GateSessions> = Arc::new(vec![session_id.to_owned()]);
        let index = nanocode::log_query::GateLogIndex::new(store().await?, sessions)
            .with_extracts(Arc::new(Arc::clone(&self.extract) as Arc<dyn Extract>));
        Ok(Arc::new(nanocode::log_query::LogQueryTools::allow_all(Arc::new(index)).into_tool()))
    }

    pub fn refused(what: &str) -> StoreError {
        unkept(what)
    }
}
