use std::{
    cell::{Cell, RefCell},
    time::Duration,
};

#[cfg(feature = "agents")]
use nanocode::claude::RootRegion;
use nanocode_durability_core::{
    BlobKey, BlobStore, Migrated, Settle, Sql, SqlAccess, SqlDialect, SqlParam, SqlQuery, SqlRow,
    SqlSink, SqlStatement, StoreError, StoreFuture,
};
use nanocode_turnlog::SqlLog;
use serde::Serialize;
use serde_json::{Value, json};

#[cfg(feature = "agents")]
use super::bridge::{call, spawn};
use super::bridge::{call_bytes_with, call_optional_bytes, call_with_body};

const NULL_CELL: u32 = u32::MAX;

pub struct WorkerStore(&'static str);

impl WorkerStore {
    pub const fn log() -> Self {
        Self("log")
    }
}

thread_local! {
    static MIGRATED: RefCell<Option<Migrated>> = const { RefCell::new(None) };
    static PG: Cell<bool> = const { Cell::new(false) };
    static VALUE_LIMIT: Cell<Option<usize>> = const { Cell::new(None) };
}

pub(crate) type Saved = (Option<Migrated>, bool, Option<usize>, Option<RegionWrite>, std::collections::HashMap<usize, u32>);

pub(crate) fn save() -> Saved {
    let saved = (
        MIGRATED.with(|v| v.borrow_mut().take()),
        PG.get(),
        VALUE_LIMIT.get(),
        REGION.with(|v| v.borrow_mut().take()),
        SENT.with(|v| std::mem::take(&mut *v.borrow_mut())),
    );
    PG.set(false);
    VALUE_LIMIT.set(None);
    saved
}

pub(crate) fn restore(saved: Saved) {
    MIGRATED.with(|v| *v.borrow_mut() = saved.0);
    PG.set(saved.1);
    VALUE_LIMIT.set(saved.2);
    REGION.with(|v| *v.borrow_mut() = saved.3);
    SENT.with(|v| *v.borrow_mut() = saved.4);
}

pub fn configure_pg(pg: bool) {
    PG.set(pg);
}

pub fn configure_value_limit(limit: Option<usize>) {
    VALUE_LIMIT.set(limit);
}

pub fn value_limit() -> Option<usize> {
    VALUE_LIMIT.get()
}

pub async fn log_migrated() -> Result<Migrated, StoreError> {
    if let Some(migrated) = MIGRATED.with_borrow(Clone::clone) {
        return Ok(migrated);
    }
    let migrated = SqlLog::migrate(&WorkerStore::log()).await?;
    MIGRATED.with_borrow_mut(|cached| *cached = Some(migrated.clone()));
    Ok(migrated)
}

#[derive(Serialize)]
struct Transaction<'a> {
    op: &'static str,
    access: &'static str,
    operation: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    root_region: Option<RegionHead<'a>>,
    statements: Interned<'a>,
}

#[derive(Serialize)]
struct RegionHead<'a> {
    put: bool,
    session_id: &'a str,
}

pub(crate) struct RegionWrite {
    bytes: Option<Vec<u8>>,
    session: String,
}

thread_local! {
    static REGION: RefCell<Option<RegionWrite>> = const { RefCell::new(None) };
    static SENT: std::cell::RefCell<std::collections::HashMap<usize, u32>> = std::cell::RefCell::default();
}

#[cfg(feature = "agents")]
pub struct WorkerRegion {
    pub session: String,
}

#[cfg(feature = "agents")]
impl RootRegion for WorkerRegion {
    fn adopted(&self, fresh: bool) {
        spawn(async move {
            drop(call(json!({"op": "root_region_event", "event": if fresh { "adopted" } else { "stale" }})).await);
        });
    }

    fn store(&self, region: Option<Vec<u8>>) {
        let put = region.is_some();
        REGION.set(Some(RegionWrite {
            bytes: region,
            session: self.session.clone(),
        }));
        if !put {
            return;
        }

        spawn(async {
            if REGION.with_borrow(Option::is_some) {
                drop(WorkerStore::log().transaction("root_region", &[]).await);
            }
        });
    }
}

struct Interned<'a> {
    known: Vec<Result<u32, u32>>,
    statements: &'a [SqlStatement<'a>],
}

impl<'a> Interned<'a> {
    fn new(statements: &'a [SqlStatement<'a>]) -> Self {
        let known = SENT.with_borrow_mut(|sent| {
            statements
                .iter()
                .map(|statement| {
                    let next = u32::try_from(sent.len()).unwrap_or(u32::MAX);
                    match sent.entry(statement.sql.as_ptr() as usize) {
                        std::collections::hash_map::Entry::Occupied(entry) => Ok(*entry.get()),
                        std::collections::hash_map::Entry::Vacant(entry) => {
                            Err(*entry.insert(next))
                        }
                    }
                })
                .collect()
        });
        Self { known, statements }
    }
}

impl Serialize for Interned<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut statements = serializer.serialize_seq(Some(self.statements.len()))?;
        for (statement, known) in self.statements.iter().zip(&self.known) {
            statements.serialize_element(&Statement(statement, *known))?;
        }
        statements.end()
    }
}

struct Statement<'a>(&'a SqlStatement<'a>, Result<u32, u32>);

impl Serialize for Statement<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let statement = self.0;
        let mut sequence = serializer.serialize_seq(Some(statement.params.len() + 1))?;
        match self.1 {
            Ok(id) => sequence.serialize_element(&id)?,
            Err(id) => sequence.serialize_element(&(id, statement.sql))?,
        }
        for param in &statement.params {
            sequence.serialize_element(param)?;
        }
        sequence.end()
    }
}

struct Rows<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl Rows<'_> {
    fn take(&mut self, length: usize) -> Result<&[u8], String> {
        let end = self
            .offset
            .checked_add(length)
            .filter(|end| *end <= self.bytes.len())
            .ok_or("SQL reply ended early")?;
        let taken = &self.bytes[self.offset..end];
        self.offset = end;
        Ok(taken)
    }

    fn word(&mut self) -> Result<u32, String> {
        let bytes = self.take(4)?;
        Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn count(&mut self) -> Result<(usize, usize), String> {
        let count = self.word()? as usize;
        Ok((count, count.min((self.bytes.len() - self.offset) / 4)))
    }

    fn cell(&mut self) -> Result<Option<String>, String> {
        let length = self.word()?;
        if length == NULL_CELL {
            return Ok(None);
        }
        let text =
            std::str::from_utf8(self.take(length as usize)?).map_err(|error| error.to_string())?;
        Ok(Some(text.to_owned()))
    }

    fn decode(mut self) -> Result<Vec<Vec<SqlRow>>, String> {
        let (statements, capacity) = self.count()?;
        let mut decoded = Vec::with_capacity(capacity);
        for _ in 0..statements {
            let (rows, capacity) = self.count()?;
            let mut statement = Vec::with_capacity(capacity);
            for _ in 0..rows {
                let (cells, capacity) = self.count()?;
                let mut row = Vec::with_capacity(capacity);
                for _ in 0..cells {
                    row.push(self.cell()?);
                }
                statement.push(row);
            }
            decoded.push(statement);
        }
        if self.offset != self.bytes.len() {
            return Err("SQL reply has trailing bytes".into());
        }
        Ok(decoded)
    }
}

impl Sql for WorkerStore {
    fn transaction<'a>(
        &'a self,
        operation: &'static str,
        statements: &'a [SqlStatement<'a>],
    ) -> StoreFuture<'a, Result<Vec<Vec<SqlRow>>, StoreError>> {
        self.run(SqlAccess::Write, operation, statements)
    }

    fn call_bound(&self) -> Option<Duration> {
        None
    }

    fn row_bytes_max(&self) -> Option<u64> {
        value_limit().map(|limit| limit as u64)
    }

    fn run<'a>(
        &'a self,
        access: SqlAccess,
        operation: &'static str,
        statements: &'a [SqlStatement<'a>],
    ) -> StoreFuture<'a, Result<Vec<Vec<SqlRow>>, StoreError>> {
        Box::pin(async move {
            let region = match access {
                SqlAccess::Write => REGION.take(),
                SqlAccess::Read | SqlAccess::Schema | SqlAccess::Autocommit => None,
            };
            let reply = call_bytes_with(
                &Transaction {
                    op: self.0,
                    access: match access {
                        SqlAccess::Read => "read",
                        SqlAccess::Write => "write",
                        SqlAccess::Schema | SqlAccess::Autocommit => "schema",
                    },
                    operation,
                    root_region: region.as_ref().map(|region| RegionHead {
                        put: region.bytes.is_some(),
                        session_id: &region.session,
                    }),
                    statements: Interned::new(statements),
                },
                region.as_ref().and_then(|region| region.bytes.as_deref()),
            )
            .await;
            if reply.is_err()
                && let Some(region) = region
            {
                REGION.with_borrow_mut(|pending| {
                    if pending.is_none() {
                        *pending = Some(region);
                    }
                });
            }
            let bytes = reply.map_err(|error| StoreError::Backend(error.to_string()))?;
            Rows {
                bytes: &bytes,
                offset: 0,
            }
            .decode()
            .map_err(StoreError::Backend)
        })
    }
}

pub struct GateWorker(WorkerStore);

impl GateWorker {
    pub const fn log() -> Self {
        Self(WorkerStore::log())
    }
}

enum Param<'a> {
    Blob([usize; 2]),
    Number(String),
    Text(&'a str),
}

impl Serialize for Param<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Blob(range) => {
                use serde::ser::SerializeMap;
                let mut map = serializer.serialize_map(Some(1))?;
                map.serialize_entry("b", range)?;
                map.end()
            }
            Self::Number(text) => serializer.serialize_str(text),
            Self::Text(text) => serializer.serialize_str(text),
        }
    }
}

struct Bound<'a> {
    known: Result<u32, u32>,
    params: Vec<Param<'a>>,
    sql: &'static str,
}

impl Serialize for Bound<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut sequence = serializer.serialize_seq(Some(self.params.len() + 1))?;
        match self.known {
            Ok(id) => sequence.serialize_element(&id)?,
            Err(id) => sequence.serialize_element(&(id, self.sql))?,
        }
        for param in &self.params {
            sequence.serialize_element(param)?;
        }
        sequence.end()
    }
}

#[derive(Serialize)]
struct BoundTransaction<'a> {
    op: &'static str,
    access: &'static str,
    operation: &'static str,
    statements: Vec<Bound<'a>>,
}

fn intern(sql: &'static str) -> Result<u32, u32> {
    SENT.with_borrow_mut(|sent| {
        let next = u32::try_from(sent.len()).unwrap_or(u32::MAX);
        match sent.entry(sql.as_ptr() as usize) {
            std::collections::hash_map::Entry::Occupied(entry) => Ok(*entry.get()),
            std::collections::hash_map::Entry::Vacant(entry) => Err(*entry.insert(next)),
        }
    })
}

fn bind<'a>(
    statements: &'a [SqlQuery<'a>],
    body: &mut Vec<u8>,
) -> Result<Vec<Bound<'a>>, StoreError> {
    let mut bound = Vec::with_capacity(statements.len());
    for statement in statements {
        let mut params = Vec::with_capacity(statement.params.len());
        for param in &statement.params {
            params.push(match param {
                SqlParam::Text(text) => Param::Text(text),
                SqlParam::Int(value) => Param::Number(value.to_string()),
                SqlParam::Bytes(bytes) => {
                    let at = body.len();
                    body.extend_from_slice(bytes);
                    Param::Blob([at, bytes.len()])
                }
                SqlParam::BytesArray(_) => {
                    return Err(StoreError::Backend(
                        "the worker SQL host binds no byte arrays".to_owned(),
                    ));
                }
            });
        }
        bound.push(Bound {
            known: intern(statement.sql),
            params,
            sql: statement.sql,
        });
    }
    Ok(bound)
}

fn streamed(bytes: &[u8], sink: &mut dyn SqlSink) -> Result<(), String> {
    let mut reader = Rows { bytes, offset: 0 };
    let (statements, _) = reader.count()?;
    let mut columns: Vec<Option<&[u8]>> = Vec::new();
    for statement in 0..statements {
        let (rows, _) = reader.count()?;
        for _ in 0..rows {
            let (cells, _) = reader.count()?;
            columns.clear();
            for _ in 0..cells {
                let length = reader.word()?;
                columns.push(if length == NULL_CELL {
                    None
                } else {
                    let at = reader.offset;
                    reader.take(length as usize)?;
                    bytes.get(at..reader.offset)
                });
            }
            sink.row(statement, &columns)
                .map_err(|error| error.to_string())?;
        }
    }
    if reader.offset != bytes.len() {
        return Err("SQL reply has trailing bytes".into());
    }
    Ok(())
}

impl Sql for GateWorker {
    fn transaction<'a>(
        &'a self,
        operation: &'static str,
        statements: &'a [SqlStatement<'a>],
    ) -> StoreFuture<'a, Result<Vec<Vec<SqlRow>>, StoreError>> {
        self.0.transaction(operation, statements)
    }

    fn call_bound(&self) -> Option<Duration> {
        self.0.call_bound()
    }

    fn dialect(&self) -> SqlDialect {
        if PG.get() { SqlDialect::Postgres } else { SqlDialect::Sqlite }
    }

    fn row_bytes_max(&self) -> Option<u64> {
        self.0.row_bytes_max()
    }

    fn run<'a>(
        &'a self,
        access: SqlAccess,
        operation: &'static str,
        statements: &'a [SqlStatement<'a>],
    ) -> StoreFuture<'a, Result<Vec<Vec<SqlRow>>, StoreError>> {
        self.0.run(access, operation, statements)
    }

    fn binary_rows(&self) -> bool {
        true
    }

    fn stream<'a>(
        &'a self,
        access: SqlAccess,
        _settle: Settle,
        operation: &'static str,
        statements: &'a [SqlQuery<'a>],
        sink: &'a mut dyn SqlSink,
    ) -> StoreFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut single: Option<&'a [u8]> = None;
            let mut blob_count = 0usize;
            for statement in statements {
                for param in &statement.params {
                    if let SqlParam::Bytes(bytes) = param {
                        blob_count += 1;
                        single = Some(bytes);
                    }
                }
            }
            let mut body = Vec::new();
            let (bound, payload): (Vec<Bound<'a>>, Option<&[u8]>) = if blob_count <= 1 {
                let mut bound = Vec::with_capacity(statements.len());
                for statement in statements {
                    let mut params = Vec::with_capacity(statement.params.len());
                    for param in &statement.params {
                        params.push(match param {
                            SqlParam::Text(text) => Param::Text(text),
                            SqlParam::Int(value) => Param::Number(value.to_string()),
                            SqlParam::Bytes(bytes) => Param::Blob([0, bytes.len()]),
                            SqlParam::BytesArray(_) => {
                                return Err(StoreError::Backend(
                                    "the worker SQL host binds no byte arrays".to_owned(),
                                ));
                            }
                        });
                    }
                    bound.push(Bound {
                        known: intern(statement.sql),
                        params,
                        sql: statement.sql,
                    });
                }
                (bound, single)
            } else {
                let bound = bind(statements, &mut body)?;
                (bound, Some(body.as_slice()))
            };
            let reply = call_bytes_with(
                &BoundTransaction {
                    op: self.0.0,
                    access: match access {
                        SqlAccess::Read => "read",
                        SqlAccess::Write => "write",
                        SqlAccess::Schema | SqlAccess::Autocommit => "schema",
                    },
                    operation,
                    statements: bound,
                },
                payload,
            )
            .await
            .map_err(|error| StoreError::Backend(error.to_string()))?;
            streamed(&reply, sink).map_err(StoreError::Backend)
        })
    }
}

pub struct WorkerBlobs;

fn backend(error: Value) -> StoreError {
    StoreError::Backend(error.to_string())
}

impl BlobStore for WorkerBlobs {
    fn put<'a>(
        &'a self,
        key: &'a BlobKey,
        bytes: &'a [u8],
    ) -> StoreFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            call_with_body(json!({"op": "blob_put", "key": key.as_str()}), bytes)
                .await
                .map(drop)
                .map_err(backend)
        })
    }

    fn get<'a>(&'a self, key: &'a BlobKey) -> StoreFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
        Box::pin(async move {
            call_optional_bytes(json!({"op": "blob_get", "key": key.as_str()}))
                .await
                .map_err(backend)
        })
    }
}
