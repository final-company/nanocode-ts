use std::collections::HashMap;

use nanocode::gates::log::{
    Block, ClientId, Codec, Content, Dictionary, Entry, Header, ID_BYTES, InputClass, Kind,
    LEVEL_MIN, Level, Outcome, Session, Status, ValueKind, decode, encode, put_var,
    rebuild_gate_rows, record_key,
};
use nanocode::gates::{prompt_id, unframed_slices};
use serde::Deserialize;

#[link(wasm_import_module = "resume")]
unsafe extern "C" {
    fn sql(pointer: *const u8, length: usize) -> usize;
    fn sql_read(pointer: *mut u8);
}

fn put(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
}

fn word(bytes: &[u8], at: &mut usize) -> Result<u32, String> {
    let read = bytes
        .get(*at..*at + 4)
        .ok_or_else(|| "fast SQL reply ends early".to_owned())?;
    *at += 4;
    Ok(u32::from_le_bytes([read[0], read[1], read[2], read[3]]))
}

enum FastParam {
    Text(String),
}

fn encode_queries(statements: &[(&str, Vec<FastParam>)]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(statements.len() as u32).to_le_bytes());
    for (stmt, params) in statements {
        put(&mut out, stmt.as_bytes());
        out.extend_from_slice(&(params.len() as u32).to_le_bytes());
        for param in params {
            match param {
                FastParam::Text(s) => {
                    out.push(0);
                    put(&mut out, s.as_bytes());
                }
            }
        }
    }
    out
}

fn query_sql(
    statements: &[(&str, Vec<FastParam>)],
) -> Result<Vec<Vec<Vec<Option<Vec<u8>>>>>, String> {
    let request = encode_queries(statements);
    let length = unsafe { sql(request.as_ptr(), request.len()) };
    let mut reply = vec![0u8; length];
    unsafe { sql_read(reply.as_mut_ptr()) };
    let mut at = 0usize;
    let rows = word(&reply, &mut at)?;
    let mut per_stmt: Vec<Vec<Vec<Option<Vec<u8>>>>> = vec![Vec::new(); statements.len()];
    for _ in 0..rows {
        let stmt = word(&reply, &mut at)? as usize;
        let count = word(&reply, &mut at)? as usize;
        let mut cols = Vec::with_capacity(count);
        for _ in 0..count {
            let len = word(&reply, &mut at)?;
            if len == u32::MAX {
                cols.push(None);
            } else {
                let end = at + len as usize;
                if end > reply.len() {
                    return Err("fast SQL column ends early".to_owned());
                }
                cols.push(Some(reply[at..end].to_vec()));
                at = end;
            }
        }
        if let Some(slot) = per_stmt.get_mut(stmt) {
            slot.push(cols);
        }
    }
    Ok(per_stmt)
}


enum LoadMeta {
    Fresh {
        session_key: String,
    },
    Loaded {
        session_key: String,
        slot: i64,
        root: u64,
        last_seq: u64,
        turn_ordinal: u64,
        call_next: u64,
        template_digest_hex: String,
        tools: Vec<String>,
        seen_prompts: Vec<String>,
    },
    Declined {
        reason: String,
    },
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode_32(s: &str) -> Result<[u8; 32], String> {
    if s.len() != 64 {
        return Err("invalid digest hex length".to_owned());
    }
    let mut out = [0u8; 32];
    let bytes = s.as_bytes();
    for i in 0..32 {
        let hi = (bytes[i * 2] as char)
            .to_digit(16)
            .ok_or_else(|| "bad hex".to_owned())?;
        let lo = (bytes[i * 2 + 1] as char)
            .to_digit(16)
            .ok_or_else(|| "bad hex".to_owned())?;
        out[i] = ((hi << 4) | lo) as u8;
    }
    Ok(out)
}

fn parse_i64_col(col: Option<&Vec<u8>>) -> Result<i64, String> {
    let b = col.ok_or_else(|| "missing int col".to_owned())?;
    std::str::from_utf8(b)
        .map_err(|e| e.to_string())?
        .parse::<i64>()
        .map_err(|e| e.to_string())
}

fn push_json_str(out: &mut Vec<u8>, s: &str) {
    out.push(b'"');
    for b in s.bytes() {
        match b {
            b'"' => out.extend_from_slice(b"\\\""),
            b'\\' => out.extend_from_slice(b"\\\\"),
            b'\n' => out.extend_from_slice(b"\\n"),
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\t' => out.extend_from_slice(b"\\t"),
            0..=0x1f => {
                let hex = b"0123456789abcdef";
                out.extend_from_slice(&[b'\\', b'u', b'0', b'0', hex[(b >> 4) as usize], hex[(b & 0xf) as usize]]);
            }
            _ => out.push(b),
        }
    }
    out.push(b'"');
}

// Fast raw JSON string field extractor (avoids serde_json::Value DOM allocation!)
fn find_json_string_field<'a>(bytes: &'a [u8], key: &[u8]) -> Option<&'a [u8]> {
    let mut i = 0;
    while i + key.len() + 3 < bytes.len() {
        if bytes[i] == b'"' && bytes.get(i + 1..i + 1 + key.len()) == Some(key) && bytes.get(i + 1 + key.len()) == Some(&b'"') {
            let mut j = i + 2 + key.len();
            while j < bytes.len() && matches!(bytes[j], b' ' | b'\t' | b'\n' | b'\r') {
                j += 1;
            }
            if bytes.get(j) == Some(&b':') {
                j += 1;
                while j < bytes.len() && matches!(bytes[j], b' ' | b'\t' | b'\n' | b'\r') {
                    j += 1;
                }
                if bytes.get(j) == Some(&b'"') {
                    let start = j;
                    j += 1;
                    while j < bytes.len() {
                        if bytes[j] == b'\\' {
                            j += 2;
                            continue;
                        }
                        if bytes[j] == b'"' {
                            return Some(&bytes[start..=j]);
                        }
                        j += 1;
                    }
                }
            }
        }
        i += 1;
    }
    None
}

fn find_json_bool_field(bytes: &[u8], key: &[u8]) -> Option<bool> {
    let mut i = 0;
    while i + key.len() + 3 < bytes.len() {
        if bytes[i] == b'"' && bytes.get(i + 1..i + 1 + key.len()) == Some(key) && bytes.get(i + 1 + key.len()) == Some(&b'"') {
            let mut j = i + 2 + key.len();
            while j < bytes.len() && matches!(bytes[j], b' ' | b'\t' | b'\n' | b'\r') {
                j += 1;
            }
            if bytes.get(j) == Some(&b':') {
                j += 1;
                while j < bytes.len() && matches!(bytes[j], b' ' | b'\t' | b'\n' | b'\r') {
                    j += 1;
                }
                if bytes.get(j..j + 4) == Some(b"true") {
                    return Some(true);
                }
                if bytes.get(j..j + 5) == Some(b"false") {
                    return Some(false);
                }
            }
        }
        i += 1;
    }
    None
}

fn push_msg_sep(out: &mut Vec<u8>) {
    if !out.is_empty() {
        out.push(b',');
    }
}

fn encode_load_reply(meta: &LoadMeta, wire: &[u8]) -> Result<Vec<u8>, String> {
    let mut meta_json = Vec::with_capacity(256);
    match meta {
        LoadMeta::Fresh { session_key } => {
            meta_json.extend_from_slice(br#"{"kind":"fresh","session_key":"#);
            push_json_str(&mut meta_json, session_key);
            meta_json.push(b'}');
        }
        LoadMeta::Declined { reason } => {
            meta_json.extend_from_slice(br#"{"kind":"declined","reason":"#);
            push_json_str(&mut meta_json, reason);
            meta_json.push(b'}');
        }
        LoadMeta::Loaded {
            session_key,
            slot,
            root,
            last_seq,
            turn_ordinal,
            call_next,
            template_digest_hex,
            tools,
            seen_prompts,
        } => {
            meta_json.extend_from_slice(br#"{"kind":"loaded","session_key":"#);
            push_json_str(&mut meta_json, session_key);
            meta_json.extend_from_slice(format!(
                r#","slot":{},"root":{},"last_seq":{},"turn_ordinal":{},"call_next":{},"template_digest_hex":"#,
                slot, root, last_seq, turn_ordinal, call_next
            ).as_bytes());
            push_json_str(&mut meta_json, template_digest_hex);
            meta_json.extend_from_slice(br#","tools":["#);
            for (i, t) in tools.iter().enumerate() {
                if i > 0 { meta_json.push(b','); }
                push_json_str(&mut meta_json, t);
            }
            meta_json.extend_from_slice(br#"],"seen_prompts":["#);
            for (i, p) in seen_prompts.iter().enumerate() {
                if i > 0 { meta_json.push(b','); }
                push_json_str(&mut meta_json, p);
            }
            meta_json.extend_from_slice(b"]}");
        }
    }
    let mut out = Vec::with_capacity(9 + meta_json.len() + wire.len());
    out.push(0u8);
    put(&mut out, &meta_json);
    put(&mut out, wire);
    Ok(out)
}


#[cold]
#[inline(never)]
fn parse_cold_admit(
    value: &[u8],
    queued_prompts: &mut Vec<Vec<u8>>,
    messages_wire: &mut Vec<u8>,
) -> Result<bool, String> {
    let parsed: serde_json::Value = serde_json::from_slice(value).map_err(|e| e.to_string())?;
    let Some(adm) = parsed.get("admit").and_then(|v| v.as_object()) else {
        return Ok(false);
    };
    let idx = adm.get("input").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    if idx >= queued_prompts.len() {
        return Ok(false);
    }
    let blk = queued_prompts.remove(idx);
    push_msg_sep(messages_wire);
    messages_wire.extend_from_slice(br#"{"role":"user","content":["#);
    let mut first = true;
    if let Some(before) = adm.get("before").and_then(|v| v.as_array()) {
        for item in before {
            if !first { messages_wire.push(b','); }
            first = false;
            serde_json::to_writer(&mut *messages_wire, item).map_err(|e| e.to_string())?;
        }
    }
    if !first { messages_wire.push(b','); }
    first = false;
    messages_wire.extend_from_slice(&blk);
    if let Some(after) = adm.get("after").and_then(|v| v.as_array()) {
        for item in after {
            if !first { messages_wire.push(b','); }
            first = false;
            serde_json::to_writer(&mut *messages_wire, item).map_err(|e| e.to_string())?;
        }
    }
    messages_wire.extend_from_slice(b"]}");
    Ok(true)
}

#[cold]
#[inline(never)]
fn parse_cold_message(value: &[u8], messages_wire: &mut Vec<u8>) -> Result<(), String> {
    let parsed: serde_json::Value = serde_json::from_slice(value).map_err(|e| e.to_string())?;
    if let Some(msg) = parsed.get("message") {
        push_msg_sep(messages_wire);
        serde_json::to_writer(&mut *messages_wire, msg).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn run_load(session_id: String) -> Result<Vec<u8>, String> {
    let session = Session::new(session_id.clone());
    let key_i64 = session.key() as i64;
    let key_str = key_i64.to_string();

    // ONE SINGLE SQL QUERY fetches root + ALL live gates!
    let combined_sql = "SELECT CAST(m.slot AS TEXT), CAST(m.root AS TEXT), m.id, CAST(g.id - m.slot * 4294967296 AS TEXT), g.body FROM mws_root m LEFT JOIN mws_gate g ON g.id >= m.slot * 4294967296 + max(m.root, 1) AND g.id < (m.slot + 1) * 4294967296 WHERE m.session = CAST(?1 AS INTEGER) ORDER BY g.id";
    let res = query_sql(&[(combined_sql, vec![FastParam::Text(key_str.clone())])])?;
    let rows = res.first().map(Vec::as_slice).unwrap_or(&[]);
    let Some(first_row) = rows.first() else {
        return encode_load_reply(&LoadMeta::Fresh { session_key: key_str }, &[]);
    };
    let slot = parse_i64_col(first_row.first().and_then(|c| c.as_ref()))?;
    let root = parse_i64_col(first_row.get(1).and_then(|c| c.as_ref()))? as u64;
    let id = first_row
        .get(2)
        .and_then(|c| c.as_ref())
        .and_then(|b| std::str::from_utf8(b).ok())
        .ok_or_else(|| "missing id".to_owned())?;
    if id != session_id {
        return encode_load_reply(
            &LoadMeta::Declined {
                reason: "session key collision".to_owned(),
            },
            &[],
        );
    }
    if root > 0 {
        return encode_load_reply(
            &LoadMeta::Declined {
                reason: "session has compacted root".to_owned(),
            },
            &[],
        );
    }
    // Check if there are any gates (LEFT JOIN produces NULL seq/body when 0 gates)
    if first_row.get(3).and_then(|c| c.as_ref()).is_none() {
        return encode_load_reply(&LoadMeta::Fresh { session_key: key_str }, &[]);
    }

    let mut pairs: Vec<(u64, &[u8])> = Vec::with_capacity(rows.len());
    for r in rows {
        let seq = parse_i64_col(r.get(3).and_then(|c| c.as_ref()))? as u64;
        let body = r
            .get(4)
            .and_then(|c| c.as_ref())
            .ok_or_else(|| "missing gate body".to_owned())?;
        pairs.push((seq, body.as_slice()));
    }

    let last_seq = pairs.last().map(|p| p.0).unwrap_or(0);
    let rebuilt = rebuild_gate_rows(session.key(), &pairs);
    let mut decoded_gates = Vec::with_capacity(rebuilt.len());
    for item in rebuilt {
        let plain = item.map_err(|e| e.to_string())?;
        let g = decode(session.key(), &plain).map_err(|e| e.to_string())?;
        decoded_gates.push(g);
    }

    let Some(last_gate) = decoded_gates.last() else {
        return encode_load_reply(&LoadMeta::Fresh { session_key: key_str }, &[]);
    };
    if last_gate.header.kind != Kind::Reply
        || !matches!(last_gate.entries.last(), Some(Entry::Close(Outcome::Completed)))
    {
        return encode_load_reply(
            &LoadMeta::Declined {
                reason: "unfinished or non-completed tip gate".to_owned(),
            },
            &[],
        );
    }

    let turn_ordinal = last_gate.header.turn + 1;
    let mut template_digest: Option<[u8; 32]> = None;
    let mut tools: Vec<String> = Vec::new();
    let mut messages_wire: Vec<u8> = Vec::with_capacity(rows.len() * 1600);
    let mut seen_prompts: Vec<String> = Vec::with_capacity(rows.len());
    let mut content_map: HashMap<(u64, u64), Vec<u8>> = HashMap::new();
    let mut queued_prompts: Vec<Vec<u8>> = Vec::new();
    let mut pending_calls: Option<(u64, Vec<(u64, String, Option<Vec<u8>>)>)> = None;
    let mut call_next: u64 = 0;

    let resolve_content = |c: &Content, map: &HashMap<(u64, u64), Vec<u8>>| -> Option<Vec<u8>> {
        match c {
            Content::Inline(b) => Some(b.clone()),
            Content::Same { seq, entry } => map.get(&(*seq, *entry)).cloned(),
            _ => None,
        }
    };

    for gate in &decoded_gates {
        let seq = gate.header.seq;
        for (entry_idx, entry) in gate.entries.iter().enumerate() {
            match entry {
                Entry::Template(d) => template_digest = Some(*d),
                Entry::Tools(list) => tools = list.clone(),
                Entry::Summary(_) => {
                    return encode_load_reply(
                        &LoadMeta::Declined {
                            reason: "compaction summary present".to_owned(),
                        },
                        &[],
                    );
                }
                Entry::Input { class, content, .. } => {
                    let Some(bytes) = resolve_content(content, &content_map) else {
                        return encode_load_reply(
                            &LoadMeta::Declined {
                                reason: "non-inline input content".to_owned(),
                            },
                            &[],
                        );
                    };
                    if matches!(content, Content::Inline(_)) {
                        content_map.insert((seq, entry_idx as u64), bytes.clone());
                    }
                    let (turn, value) = unframed_slices(*class, &bytes)?;
                    match class {
                        InputClass::Prompt => {
                            seen_prompts.push(turn.to_owned());
                            let Some(inst_quoted) = find_json_string_field(value, b"instruction") else {
                                return encode_load_reply(
                                    &LoadMeta::Declined {
                                        reason: "non-text prompt".to_owned(),
                                    },
                                    &[],
                                );
                            };
                            let mut blk = Vec::with_capacity(inst_quoted.len() + 25);
                            blk.extend_from_slice(br#"{"type":"text","text":"#);
                            blk.extend_from_slice(inst_quoted);
                            blk.push(b'}');
                            queued_prompts.push(blk);
                        }
                        InputClass::Harness => {
                            if value.starts_with(br#"{"admitted":"#) {
                                if queued_prompts.is_empty() {
                                    return encode_load_reply(
                                        &LoadMeta::Declined {
                                            reason: "admitted without prompt".to_owned(),
                                        },
                                        &[],
                                    );
                                }
                                let blk = queued_prompts.remove(0);
                                push_msg_sep(&mut messages_wire);
                                messages_wire.extend_from_slice(br#"{"role":"user","content":["#);
                                messages_wire.extend_from_slice(&blk);
                                messages_wire.extend_from_slice(b"]}");
                            } else if value.starts_with(br#"{"message":{"role":"system""#) {
                                // harness system reminder/token notice - skip in wire messages
                            } else if value.starts_with(br#"{"admit":"#) {
                                if !parse_cold_admit(value, &mut queued_prompts, &mut messages_wire)? {
                                    return encode_load_reply(&LoadMeta::Declined { reason: "admit out of range".to_owned() }, &[]);
                                }
                            } else if value.starts_with(br#"{"message":{"role":"user""#) || value.starts_with(br#"{"message":{"role":"assistant""#) {
                                parse_cold_message(value, &mut messages_wire)?; } else if value.starts_with(br#"{"course":"#)
                                || value.starts_with(br#"{"tasks":"#)
                                || value.starts_with(br#"{"code_calls":"#)
                                || value.starts_with(br#"{"carried":"#)
                            {
                            } else {
                                return encode_load_reply(
                                    &LoadMeta::Declined {
                                        reason: "unsupported harness decision".to_owned(),
                                    },
                                    &[],
                                );
                            }
                        }
                        _ => {
                            return encode_load_reply(
                                &LoadMeta::Declined {
                                    reason: "unsupported input class".to_owned(),
                                },
                                &[],
                            );
                        }
                    }
                }
                Entry::Output { call, blocks } => {
                    if *call + 1 > call_next {
                        call_next = *call + 1;
                    }
                    let Some((Block::Native(_env), content)) = blocks.split_first() else {
                        return encode_load_reply(
                            &LoadMeta::Declined {
                                reason: "output missing native envelope".to_owned(),
                            },
                            &[],
                        );
                    };
                    push_msg_sep(&mut messages_wire);
                    messages_wire.extend_from_slice(br#"{"role":"assistant","content":["#);
                    let mut calls: Vec<(u64, String, Option<Vec<u8>>)> = Vec::new();
                    for (idx, b) in content.iter().enumerate() {
                        if idx > 0 {
                            messages_wire.push(b',');
                        }
                        match b {
                            Block::Text(t) => {
                                messages_wire.extend_from_slice(br#"{"type":"text","text":"#);
                                push_json_str(&mut messages_wire, t);
                                messages_wire.push(b'}');
                            }
                            Block::ToolUse { id, tool, input } => {
                                let Some(name) = tools.get(*tool as usize) else {
                                    return encode_load_reply(
                                        &LoadMeta::Declined {
                                            reason: "unknown tool index".to_owned(),
                                        },
                                        &[],
                                    );
                                };
                                messages_wire.extend_from_slice(br#"{"type":"tool_use","id":"#);
                                push_json_str(&mut messages_wire, id);
                                messages_wire.extend_from_slice(br#","name":"#);
                                push_json_str(&mut messages_wire, name);
                                messages_wire.extend_from_slice(br#","input":"#);
                                messages_wire.extend_from_slice(input);
                                messages_wire.push(b'}');
                                calls.push((idx as u64 + 1, id.clone(), None));
                            }
                            Block::Thinking { text, signature } => {
                                messages_wire.extend_from_slice(br#"{"type":"thinking","thinking":"#);
                                push_json_str(&mut messages_wire, text);
                                messages_wire.extend_from_slice(br#","signature":"#);
                                push_json_str(&mut messages_wire, &String::from_utf8_lossy(signature));
                                messages_wire.push(b'}');
                            }
                            Block::Redacted(data) => {
                                messages_wire.extend_from_slice(br#"{"type":"redacted_thinking","data":"#);
                                push_json_str(&mut messages_wire, &String::from_utf8_lossy(data));
                                messages_wire.push(b'}');
                            }
                            _ => {
                                return encode_load_reply(
                                    &LoadMeta::Declined {
                                        reason: "unsupported output block".to_owned(),
                                    },
                                    &[],
                                );
                            }
                        }
                    }
                    messages_wire.extend_from_slice(b"]}");
                    if !calls.is_empty() {
                        pending_calls = Some((*call, calls));
                    }
                }
                Entry::Result {
                    call,
                    block,
                    content,
                    ..
                } => {
                    let Some(bytes) = resolve_content(content, &content_map) else {
                        return encode_load_reply(
                            &LoadMeta::Declined {
                                reason: "non-inline result content".to_owned(),
                            },
                            &[],
                        );
                    };
                    if matches!(content, Content::Inline(_)) {
                        content_map.insert((seq, entry_idx as u64), bytes.clone());
                    }
                    let Some((open_call, calls)) = pending_calls.as_mut() else {
                        return encode_load_reply(
                            &LoadMeta::Declined {
                                reason: "unexpected tool result".to_owned(),
                            },
                            &[],
                        );
                    };
                    if *open_call != *call {
                        return encode_load_reply(
                            &LoadMeta::Declined {
                                reason: "mismatched tool call id".to_owned(),
                            },
                            &[],
                        );
                    }
                    let Some(output_quoted) = find_json_string_field(&bytes, b"output") else {
                        return encode_load_reply(
                            &LoadMeta::Declined {
                                reason: "non-string tool output".to_owned(),
                            },
                            &[],
                        );
                    };
                    let is_err = !find_json_bool_field(&bytes, b"success").unwrap_or(true);
                    let Some(target) = calls.iter_mut().find(|c| c.0 == *block) else {
                        return encode_load_reply(
                            &LoadMeta::Declined {
                                reason: "unknown tool result block".to_owned(),
                            },
                            &[],
                        );
                    };
                    let mut tr = Vec::with_capacity(output_quoted.len() + target.1.len() + 64);
                    tr.extend_from_slice(br#"{"type":"tool_result","tool_use_id":"#);
                    push_json_str(&mut tr, &target.1);
                    tr.extend_from_slice(br#","content":"#);
                    tr.extend_from_slice(output_quoted);
                    if is_err {
                        tr.extend_from_slice(br#","is_error":true"#);
                    }
                    tr.push(b'}');
                    target.2 = Some(tr);
                    if calls.iter().all(|c| c.2.is_some()) {
                        let (_, finished) = pending_calls.take().unwrap();
                        push_msg_sep(&mut messages_wire);
                        messages_wire.extend_from_slice(br#"{"role":"user","content":["#);
                        for (i, c) in finished.into_iter().enumerate() {
                            if i > 0 {
                                messages_wire.push(b',');
                            }
                            if let Some(blk) = c.2 {
                                messages_wire.extend_from_slice(&blk);
                            }
                        }
                        messages_wire.extend_from_slice(b"]}");
                    }
                }
                Entry::Value { what, .. } => match what {
                    ValueKind::Time
                    | ValueKind::Id
                    | ValueKind::ContextNotice
                    | ValueKind::TurnCost => {}
                    ValueKind::Route => {
                        return encode_load_reply(
                            &LoadMeta::Declined {
                                reason: "route override present".to_owned(),
                            },
                            &[],
                        );
                    }
                },
                Entry::Seen(_) | Entry::Close(_) => {}
            }
        }
    }

    if pending_calls.is_some() || !queued_prompts.is_empty() {
        return encode_load_reply(
            &LoadMeta::Declined {
                reason: "unclosed calls or prompts".to_owned(),
            },
            &[],
        );
    }

    let Some(digest) = template_digest else {
        return encode_load_reply(
            &LoadMeta::Declined {
                reason: "missing template".to_owned(),
            },
            &[],
        );
    };

    encode_load_reply(
        &LoadMeta::Loaded {
            session_key: key_str,
            slot,
            root,
            last_seq,
            turn_ordinal,
            call_next,
            template_digest_hex: hex_encode(&digest),
            tools,
            seen_prompts,
        },
        &messages_wire,
    )
}

#[derive(Deserialize)]
struct SealRequest {
    session_id: String,
    request_id: String,
    prompt: String,
    metadata_json: String,
    tools: Vec<String>,
    template_json: Option<String>,
    template_digest_hex: Option<String>,
    meta_json: Option<String>,
    emit_tools: bool,
    seq: u64,
    turn_ordinal: u64,
    first_seq: u64,
    rounds: Vec<SealRound>,
    cost: f64,
}

#[derive(Deserialize)]
struct SealRound {
    call: u64,
    envelope_json: String,
    blocks: Vec<SealBlock>,
    results: Vec<SealResult>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum SealBlock {
    Text { text: String },
    ToolUse { id: String, tool: u64, input_json: String },
    Thinking { text: String, signature: String },
    Redacted { data: String },
}

#[derive(Deserialize)]
struct SealResult {
    block: u64,
    ok: bool,
    output_json: String,
}

fn put_text(out: &mut Vec<u8>, s: &str) {
    put_var(out, s.len() as u64);
    out.extend_from_slice(s.as_bytes());
}

fn frame_prompt(
    turn: &str,
    first: u64,
    metadata_json: &str,
    prompt: &str,
) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(turn.len() + metadata_json.len() + prompt.len() + 32);
    put_text(&mut out, turn);
    put_var(&mut out, 0);
    put_var(&mut out, first + 1);
    put_text(&mut out, metadata_json);
    out.extend_from_slice(br#"{"instruction":"#);
    push_json_str(&mut out, prompt);
    out.push(b'}');
    Ok(out)
}

fn frame_harness(turn: &str, decision_json: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(turn.len() + decision_json.len() + 16);
    put_text(&mut out, turn);
    put_var(&mut out, 0);
    put_var(&mut out, 0);
    put_text(&mut out, "null");
    out.extend_from_slice(decision_json.as_bytes());
    out
}

fn harness_client_id(turn: &str, ordinal: u64) -> ClientId {
    let mut keyed = vec![InputClass::Harness.byte()];
    let ord = ordinal.to_le_bytes();
    put_var(&mut keyed, turn.len() as u64);
    keyed.extend_from_slice(turn.as_bytes());
    put_var(&mut keyed, ord.len() as u64);
    keyed.extend_from_slice(&ord);
    let mut id = [0u8; ID_BYTES];
    id.copy_from_slice(&nanocode::gates::log::hash(&keyed)[..ID_BYTES]);
    id
}

std::thread_local! {
    static FAST_DELTA: std::cell::RefCell<Option<(u64, u64, usize, Vec<u8>)>> =
        const { std::cell::RefCell::new(None) };
}

fn run_seal(req: SealRequest) -> Result<Vec<u8>, String> {
    let session = Session::new(req.session_id.clone());
    let key_u64 = session.key();
    let key_str = (key_u64 as i64).to_string();

    let mut entries: Vec<Entry> = Vec::with_capacity(8 + req.rounds.len() * 2);

    let framed_p = frame_prompt(&req.request_id, req.first_seq, &req.metadata_json, &req.prompt)?;
    entries.push(Entry::Input {
        class: InputClass::Prompt,
        id: prompt_id(&req.request_id),
        content: Content::Inline(framed_p),
    });

    let (template_digest, template_blob): ([u8; 32], Vec<u8>) =
        if let Some(ref tpl) = req.template_json {
            let digest = *blake3::hash(tpl.as_bytes()).as_bytes();
            entries.push(Entry::Template(digest));
            (digest, tpl.as_bytes().to_vec())
        } else if let Some(ref hex) = req.template_digest_hex {
            (hex_decode_32(hex)?, Vec::new())
        } else {
            return Err("either template_json or template_digest_hex is required".to_owned());
        };

    let admit = frame_harness(&req.request_id, r#"{"admitted":{"input":0}}"#);
    entries.push(Entry::Input {
        class: InputClass::Harness,
        id: harness_client_id(&req.request_id, 0),
        content: Content::Inline(admit),
    });

    if req.emit_tools && !req.tools.is_empty() {
        entries.push(Entry::Tools(req.tools));
    }

    for round in req.rounds {
        let mut blocks = Vec::with_capacity(1 + round.blocks.len());
        blocks.push(Block::Native(round.envelope_json.into_bytes()));
        for b in round.blocks {
            match b {
                SealBlock::Text { text } => blocks.push(Block::Text(text)),
                SealBlock::ToolUse {
                    id,
                    tool,
                    input_json,
                } => blocks.push(Block::ToolUse {
                    id,
                    tool,
                    input: input_json.into_bytes(),
                }),
                SealBlock::Thinking { text, signature } => blocks.push(Block::Thinking {
                    text,
                    signature: signature.into_bytes(),
                }),
                SealBlock::Redacted { data } => blocks.push(Block::Redacted(data.into_bytes())),
            }
        }
        entries.push(Entry::Output {
            call: round.call,
            blocks,
        });
        for res in round.results {
            entries.push(Entry::Result {
                call: round.call,
                block: res.block,
                status: if res.ok { Status::Ok } else { Status::Error },
                content: Content::Inline(res.output_json.into_bytes()),
            });
        }
    }

    entries.push(Entry::Value {
        what: ValueKind::TurnCost,
        bytes: req.cost.to_le_bytes().to_vec(),
    });
    entries.push(Entry::Close(Outcome::Completed));

    let header = Header {
        kind: Kind::Reply,
        epoch: 1,
        seq: req.seq,
        turn: req.turn_ordinal,
    };
    let level = Level::new(LEVEL_MIN).ok_or_else(|| "invalid zstd level".to_owned())?;
    let encoded = encode(
        key_u64,
        header,
        &entries,
        Vec::new(),
        Codec::Zstd {
            level,
            dictionary: Dictionary::GATELOG_V1,
        },
    )
    .map_err(|e| e.to_string())?;

    // Rolling-window delta encoding (0x44/0x45), 100% compatible with gatelog::rebuild_gate_rows.
    let whole = req.seq == 1 || (req.seq - 1) % 128 == 0;
    let stored_bytes: Vec<u8> = FAST_DELTA.with(|cell| {
        let mut state = cell.borrow_mut();
        let prev = state.as_ref().filter(|(k, at, _, _)| {
            !whole && *k == key_u64 && at.checked_add(1) == Some(req.seq)
        });
        let delta = nanocode::gates::log::delta::encode(
            key_u64,
            &encoded.bytes,
            encoded
                .plain_bytes
                .as_ref()
                .map(|(lvl, buf)| (*lvl, buf.as_slice())),
            prev.map(|(_, _, last_len, buf)| {
                let win: &[u8] = buf;
                let tail = &win[win.len().saturating_sub(*last_len)..];
                (tail, win)
            }),
        );
        if let Some(plain) = delta.plain {
            let last_len = plain.len();
            let prev_win = prev.map_or(&[][..], |(_, _, _, buf)| buf.as_slice());
            let win = nanocode::gates::log::delta::append_window(prev_win, &plain);
            *state = Some((key_u64, req.seq, last_len, win));
        } else {
            *state = None;
        }
        delta.row.unwrap_or(encoded.bytes)
    });

    let (meta_key, meta_blob) = match req.meta_json {
        Some(m) => (record_key(&session), m.into_bytes()),
        None => (Vec::new(), Vec::new()),
    };

    let mut out =
        Vec::with_capacity(64 + template_blob.len() + meta_blob.len() + stored_bytes.len());
    out.push(0u8);
    put(&mut out, key_str.as_bytes());
    put(&mut out, &template_digest);
    put(&mut out, &template_blob);
    put(&mut out, &meta_key);
    put(&mut out, &meta_blob);
    put(&mut out, &stored_bytes);
    Ok(out)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn fast_load(pointer: *mut u8, length: usize) -> usize {
    let bytes = unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(pointer, length)) };
    let res = std::str::from_utf8(&bytes)
        .map(|s| s.to_owned())
        .map_err(|e| e.to_string())
        .and_then(run_load);
    let out = match res {
        Ok(bin) => bin,
        Err(e) => {
            let mut v = vec![2u8];
            v.extend_from_slice(e.as_bytes());
            v
        }
    };
    crate::resume::set_output(out)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn fast_seal(pointer: *mut u8, length: usize) -> usize {
    let bytes = unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(pointer, length)) };
    let res = serde_json::from_slice::<SealRequest>(&bytes)
        .map_err(|e| e.to_string())
        .and_then(run_seal);
    let out = match res {
        Ok(bin) => bin,
        Err(e) => {
            let mut v = vec![2u8];
            v.extend_from_slice(e.as_bytes());
            v
        }
    };
    crate::resume::set_output(out)
}
