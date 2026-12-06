use nanocode::{
    durability::StoreError,
    gates::log::{
        ChunkKey, ChunkSink, Encoded, GateError, GateStore, Hash, Head, Kind, LiveSink, Session,
        SnapshotRows, SnapshotSink, Tip, cells_key, pack_chunks,
    },
};
use nanocode_durability_core::StoreFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::bridge::{bytes_with, call, call_bytes_with, call_framed, call_with_body};

const KEY_BYTES: usize = size_of::<u64>();

const LENGTH_BYTES: usize = size_of::<u32>();

const SNAPSHOT_PREFIX: &[u8] = b"\0nanocode-snapshot\0";

pub struct HostShards;

async fn live_between(
    session: &Session,
    after: u64,
    until: Option<u64>,
    sink: &mut dyn LiveSink,
) -> Result<Head, StoreError> {
    let request = match until {
        Some(until) => json!({
            "after": after,
            "op": "gate_live_after",
            "session": named(session),
            "until": until,
        }),
        None => json!({"after": after, "op": "gate_live_after", "session": named(session)}),
    };
    let (head, bytes) = call_framed(request, None).await.map_err(backend)?;
    let head = Head::from(decoded::<Mark>(head)?);
    sink.head(head)?;
    let end = until.map_or(head.last, |until| until.min(head.last));
    let mut seq = head.first().max(after + 1);
    let mut at = 0;
    while at < bytes.len() {
        if seq > end {
            return Err(backend(format!("the live gates run past {end} to {seq}")));
        }
        sink.gate(seq, prefixed(&bytes, &mut at)?)?;
        seq += 1;
    }
    if seq <= end {
        return Err(backend(format!(
            "the live gates end at {} below {end}",
            seq - 1
        )));
    }
    Ok(head)
}

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Mark {
    epoch: u64,
    last: u64,
    root: u64,
}

impl From<Head> for Mark {
    fn from(head: Head) -> Self {
        Self {
            epoch: head.epoch,
            last: head.last,
            root: head.root,
        }
    }
}

impl From<Mark> for Head {
    fn from(mark: Mark) -> Self {
        Self {
            epoch: mark.epoch,
            last: mark.last,
            root: mark.root,
            deferred_base: 0,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", tag = "status")]
enum Appended {
    Committed { head: Mark },
    Fenced { head: Mark },
    Uncertain {},
}

#[derive(Deserialize)]
struct Tipped {
    check: Option<String>,
    head: Mark,
}

#[cold]
fn backend(error: impl ToString) -> StoreError {
    StoreError::Backend(error.to_string())
}

fn named(session: &Session) -> Value {
    json!({"id": session.id(), "key": session.key().to_string()})
}

fn routed(digest: &Hash) -> String {
    let mut key = [0; KEY_BYTES];
    key.copy_from_slice(&digest[..KEY_BYTES]);
    u64::from_le_bytes(key).to_string()
}

fn snapshot_key(session: &Session) -> Vec<u8> {
    let id = session.id().as_bytes();
    let mut key = Vec::with_capacity(SNAPSHOT_PREFIX.len() + id.len());
    key.extend_from_slice(SNAPSHOT_PREFIX);
    key.extend_from_slice(id);
    key
}

fn decoded<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, StoreError> {
    serde_json::from_value(value).map_err(backend)
}

fn prefixed<'a>(bytes: &'a [u8], at: &mut usize) -> Result<&'a [u8], StoreError> {
    let truncated = || backend("a gate shard reply is truncated");
    let start = at.checked_add(LENGTH_BYTES).ok_or_else(truncated)?;
    let length = bytes
        .get(*at..start)
        .and_then(|word| <[u8; LENGTH_BYTES]>::try_from(word).ok())
        .map(u32::from_le_bytes)
        .ok_or_else(truncated)?;
    let end = start
        .checked_add(length as usize)
        .filter(|end| *end <= bytes.len())
        .ok_or_else(truncated)?;
    *at = end;
    Ok(&bytes[start..end])
}

fn push_prefixed(out: &mut Vec<u8>, bytes: &[u8]) -> Result<(), StoreError> {
    let len = u32::try_from(bytes.len()).map_err(|_| backend("snapshot payload exceeds u32"))?;
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(bytes);
    Ok(())
}

fn feed_snapshot_rows(
    bytes: &[u8],
    sink: &mut dyn SnapshotSink,
) -> Result<Option<Vec<u8>>, StoreError> {
    let mut at = 0;
    let mut last_key: Option<&[u8]> = None;
    while at < bytes.len() {
        let key = prefixed(bytes, &mut at)?;
        let body = prefixed(bytes, &mut at)?;
        sink.row(key, body)?;
        last_key = Some(key);
    }
    Ok(last_key.map(|k| k.to_vec()))
}

#[derive(Deserialize)]
struct SnapshotPageHead {
    done: bool,
    tip: Option<Tipped>,
}

const SNAPSHOT_BATCH_BYTES: usize = 12 * 1024 * 1024;

async fn read_snapshot_rows_paged(
    session: &Session,
    with_tip: bool,
    sink: &mut dyn SnapshotSink,
) -> Result<Option<Tip>, StoreError> {
    let mut after: Option<Vec<u8>> = None;
    let mut tip: Option<Tip> = None;
    let mut first = true;
    loop {
        let request = json!({
            "has_after": after.is_some(),
            "max_bytes": SNAPSHOT_BATCH_BYTES,
            "op": "gate_snapshot_rows_page",
            "session": named(session),
            "with_tip": first && with_tip,
        });
        let (head, bytes) = call_framed(request, after.as_deref())
            .await
            .map_err(backend)?;
        let page = decoded::<SnapshotPageHead>(head)?;
        if first && with_tip {
            tip = match page.tip {
                Some(tipped) => {
                    let check = tipped
                        .check
                        .map(|check| check.parse::<u64>().map_err(backend))
                        .transpose()?;
                    Some(Tip {
                        head: tipped.head.into(),
                        check,
                    })
                }
                None => None,
            };
        }
        first = false;
        let last = feed_snapshot_rows(&bytes, sink)?;
        if page.done || last.is_none() {
            break;
        }
        after = last;
    }
    Ok(tip)
}

impl GateStore for HostShards {
    fn keeps_snapshots(&self) -> bool {
        true
    }

    fn put_snapshot<'a>(
        &'a self,
        session: &'a Session,
        body: &'a [u8],
    ) -> StoreFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let key = snapshot_key(session);
            let mut bytes = Vec::with_capacity(key.len() + body.len());
            bytes.extend_from_slice(&key);
            bytes.extend_from_slice(body);
            call_with_body(
                json!({
                    "digest": key.len(),
                    "key": session.key().to_string(),
                    "op": "gate_put_template",
                }),
                bytes,
            )
            .await
            .map(drop)
            .map_err(backend)
        })
    }

    fn snapshot<'a>(
        &'a self,
        session: &'a Session,
    ) -> StoreFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
        Box::pin(async move {
            let key = snapshot_key(session);
            bytes_with(
                json!({"key": session.key().to_string(), "op": "gate_template"}),
                &key,
            )
            .await
            .map_err(backend)
        })
    }

    fn put_snapshot_rows<'a>(
        &'a self,
        session: &'a Session,
        write: SnapshotRows<'a>,
    ) -> StoreFuture<'a, Result<bool, StoreError>> {
        Box::pin(async move {
            let mut row_index = 0;
            let mut cleared = write.cleared;
            while row_index < write.rows.len() {
                let mut batch_bytes = 0usize;
                let mut end = row_index;
                while end < write.rows.len() {
                    let row_size = LENGTH_BYTES * 2 + write.rows[end].0.len() + write.rows[end].1.len();
                    if end > row_index && batch_bytes + row_size > SNAPSHOT_BATCH_BYTES {
                        break;
                    }
                    batch_bytes += row_size;
                    end += 1;
                }
                if end == write.rows.len() && batch_bytes + write.head.len() <= SNAPSHOT_BATCH_BYTES {
                    break;
                }
                let mut stage = Vec::with_capacity(LENGTH_BYTES + batch_bytes);
                let count = u32::try_from(end - row_index)
                    .map_err(|_| backend("too many snapshot rows"))?;
                stage.extend_from_slice(&count.to_le_bytes());
                for (key, value) in &write.rows[row_index..end] {
                    push_prefixed(&mut stage, key)?;
                    push_prefixed(&mut stage, &value.read())?;
                }
                let reply = call_with_body(
                    json!({
                        "cleared": cleared,
                        "op": "gate_stage_snapshot_rows",
                        "session": named(session),
                    }),
                    stage,
                )
                .await
                .map_err(backend)?;
                if !decoded::<bool>(reply)? {
                    return Ok(false);
                }
                cleared = false;
                row_index = end;
            }
            let remaining = &write.rows[row_index..];
            let total = LENGTH_BYTES * 3
                + write.head.len()
                + remaining
                    .iter()
                    .map(|(k, b)| LENGTH_BYTES * 2 + k.len() + b.len())
                    .sum::<usize>()
                + write
                    .dropped
                    .iter()
                    .map(|k| LENGTH_BYTES + k.len())
                    .sum::<usize>();
            let mut body = Vec::with_capacity(total);
            push_prefixed(&mut body, write.head)?;
            let rows_len =
                u32::try_from(remaining.len()).map_err(|_| backend("too many snapshot rows"))?;
            body.extend_from_slice(&rows_len.to_le_bytes());
            for (key, value) in remaining {
                push_prefixed(&mut body, key)?;
                push_prefixed(&mut body, &value.read())?;
            }
            let dropped_len = u32::try_from(write.dropped.len())
                .map_err(|_| backend("too many dropped snapshot rows"))?;
            body.extend_from_slice(&dropped_len.to_le_bytes());
            for key in write.dropped {
                push_prefixed(&mut body, key)?;
            }
            let reply = call_with_body(
                json!({
                    "cleared": cleared,
                    "op": "gate_put_snapshot_rows",
                    "session": named(session),
                }),
                body,
            )
            .await
            .map_err(backend)?;
            decoded::<bool>(reply)
        })
    }

    fn snapshot_rows<'a>(
        &'a self,
        session: &'a Session,
        sink: &'a mut dyn SnapshotSink,
    ) -> StoreFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            read_snapshot_rows_paged(session, false, sink).await?;
            Ok(())
        })
    }

    fn snapshot_rows_and_tip<'a>(
        &'a self,
        session: &'a Session,
        sink: &'a mut dyn SnapshotSink,
    ) -> StoreFuture<'a, Result<Option<Tip>, StoreError>> {
        Box::pin(read_snapshot_rows_paged(session, true, sink))
    }

    fn keeps_cells(&self) -> bool {
        true
    }

    fn put_cells<'a>(
        &'a self,
        session: &'a Session,
        body: &'a [u8],
    ) -> StoreFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let key = cells_key(session);
            let mut bytes = Vec::with_capacity(key.len() + body.len());
            bytes.extend_from_slice(&key);
            bytes.extend_from_slice(body);
            call_with_body(
                json!({
                    "digest": key.len(),
                    "key": session.key().to_string(),
                    "op": "gate_put_template",
                }),
                bytes,
            )
            .await
            .map(drop)
            .map_err(backend)
        })
    }

    fn cells<'a>(
        &'a self,
        session: &'a Session,
    ) -> StoreFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
        Box::pin(async move {
            let key = cells_key(session);
            bytes_with(
                json!({"key": session.key().to_string(), "op": "gate_template"}),
                &key,
            )
            .await
            .map_err(backend)
        })
    }

    fn claim<'a>(&'a self, session: &'a Session) -> StoreFuture<'a, Result<Head, StoreError>> {
        Box::pin(async move {
            let reply = call(json!({"op": "gate_claim", "session": named(session)}))
                .await
                .map_err(backend)?;
            decoded::<Mark>(reply).map(Head::from)
        })
    }

    fn tip<'a>(&'a self, session: &'a Session) -> StoreFuture<'a, Result<Option<Tip>, StoreError>> {
        Box::pin(async move {
            let reply = call(json!({"op": "gate_tip", "session": named(session)}))
                .await
                .map_err(backend)?;
            let Some(tipped) = decoded::<Option<Tipped>>(reply)? else {
                return Ok(None);
            };
            let check = tipped
                .check
                .map(|check| check.parse::<u64>().map_err(backend))
                .transpose()?;
            Ok(Some(Tip {
                head: tipped.head.into(),
                check,
            }))
        })
    }

    fn append<'a>(
        &'a self,
        session: &'a Session,
        head: Head,
        gate: &'a Encoded,
    ) -> StoreFuture<'a, Result<Head, GateError>> {
        Box::pin(async move {
            // A host shard answers each chunk by its gate and ordinal, so it keeps a framed gate's
            // chunks as the plain rows they were framed from, which readers take as they come.
            let chunks = pack_chunks(gate.plain_chunks());
            let mut body = Vec::with_capacity(gate.bytes.len() + chunks.len());
            body.extend_from_slice(&gate.bytes);
            body.extend_from_slice(&chunks);
            let reply = call_with_body(
                json!({
                    "compaction": gate.header.kind == Kind::Compaction,
                    "epoch": gate.header.epoch,
                    "gate": gate.bytes.len(),
                    "head": Mark::from(head),
                    "op": "gate_append",
                    "seq": gate.header.seq,
                    "session": named(session),
                }),
                body,
            )
            .await
            .map_err(|error| GateError::Backend(backend(error)))?;
            match decoded::<Appended>(reply).map_err(GateError::Backend)? {
                Appended::Committed { head } => Ok(head.into()),
                Appended::Fenced { head } => Err(GateError::Fenced { head: head.into() }),
                Appended::Uncertain {} => Err(GateError::Uncertain),
            }
        })
    }

    fn live<'a>(
        &'a self,
        session: &'a Session,
        sink: &'a mut dyn LiveSink,
    ) -> StoreFuture<'a, Result<Head, StoreError>> {
        Box::pin(async move {
            let (head, bytes) =
                call_framed(json!({"op": "gate_live", "session": named(session)}), None)
                    .await
                    .map_err(backend)?;
            let head = Head::from(decoded::<Mark>(head)?);
            sink.head(head)?;
            let mut seq = head.first();
            let mut at = 0;
            while at < bytes.len() {
                sink.gate(seq, prefixed(&bytes, &mut at)?)?;
                seq += 1;
            }
            if seq != head.next() {
                return Err(backend(format!(
                    "the live gates end at {} below the head's {}",
                    seq - 1,
                    head.last
                )));
            }
            Ok(head)
        })
    }

    fn live_after<'a>(
        &'a self,
        session: &'a Session,
        after: u64,
        sink: &'a mut dyn LiveSink,
    ) -> StoreFuture<'a, Result<Head, StoreError>> {
        Box::pin(live_between(session, after, None, sink))
    }

    fn live_range<'a>(
        &'a self,
        session: &'a Session,
        after: u64,
        until: u64,
        sink: &'a mut dyn LiveSink,
    ) -> StoreFuture<'a, Result<Head, StoreError>> {
        Box::pin(live_between(
            session,
            after,
            (until < u64::MAX).then_some(until),
            sink,
        ))
    }

    fn chunks<'a>(
        &'a self,
        session: &'a Session,
        keys: &'a [ChunkKey],
        sink: &'a mut dyn ChunkSink,
    ) -> StoreFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            if keys.is_empty() {
                return Ok(());
            }
            let positions: Vec<[u64; 2]> = keys
                .iter()
                .map(|key| [key.seq, u64::from(key.ord)])
                .collect();
            let hashes: Vec<u8> = keys.iter().flat_map(|key| key.hash).collect();
            let bytes = call_bytes_with(
                &json!({"keys": positions, "op": "gate_chunks", "session": named(session)}),
                Some(&hashes),
            )
            .await
            .map_err(backend)?;
            let mut at = 0;
            for key in keys {
                sink.chunk(*key, prefixed(&bytes, &mut at)?)?;
            }
            if at != bytes.len() {
                return Err(backend("a gate shard reply has trailing bytes"));
            }
            Ok(())
        })
    }

    fn template<'a>(
        &'a self,
        digest: &'a Hash,
    ) -> StoreFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
        Box::pin(async move {
            bytes_with(
                json!({"key": routed(digest), "op": "gate_template"}),
                digest,
            )
            .await
            .map_err(backend)
        })
    }

    fn put_template<'a>(
        &'a self,
        digest: &'a Hash,
        body: &'a [u8],
    ) -> StoreFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut bytes = Vec::with_capacity(digest.len() + body.len());
            bytes.extend_from_slice(digest);
            bytes.extend_from_slice(body);
            call_with_body(
                json!({"digest": digest.len(), "key": routed(digest), "op": "gate_put_template"}),
                bytes,
            )
            .await
            .map(drop)
            .map_err(backend)
        })
    }
}
