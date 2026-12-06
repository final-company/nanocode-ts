use std::{
    cell::Cell,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use nanocode::{
    codex::transport::host::{
        ConnectedHost, HostConnectRequest, HostConnection, HostConnectionMetadata, HostError,
        HostFuture, HostHttpResponse, HostMessage, HostTransport, send_http, send_http_body,
    },
    http::{BoxFuture, Error, Request, RequestBody, Response, Sender, origin},
};
use nanocode_sync::StreamExt;
use nanocode_http::{
    StatusCode,
    header::{HeaderMap, HeaderName, HeaderValue},
};
use serde_json::{Value, json};

use super::bridge::{PushedBody, Reply, call, call_with_body};

#[derive(Clone, Copy)]
pub struct WorkerTransport(Option<&'static str>);

impl WorkerTransport {
    pub const ANTIGRAVITY: Self = Self(Some("antigravity"));
    pub const CLAUDE: Self = Self(Some("claude"));
    pub const CODEX: Self = Self(Some("codex"));
    pub const MCP: Self = Self(None);
}

fn host_error(value: impl std::fmt::Display) -> HostError {
    HostError::new(value.to_string())
}

fn layer_error(value: impl std::fmt::Display) -> Error {
    Error::new(value.to_string())
}

fn is_transient_host_error(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("network connection lost")
        || lower.contains("connection closed")
        || lower.contains("no longer active")
        || lower.contains("connection reset")
        || lower.contains("broken pipe")
        || lower.contains("unexpected eof")
        || lower.contains("timed out")
        || lower.contains("econnreset")
        || lower.contains("etimedout")
        || lower.contains("fetch failed")
}

fn transport_layer_error(value: impl std::fmt::Display) -> Error {
    let detail = value.to_string();
    let transient = is_transient_host_error(&detail);
    Error::new(detail).retryable(transient)
}

fn transport_host_error(value: impl std::fmt::Display) -> HostError {
    let detail = value.to_string();
    let transient = is_transient_host_error(&detail);
    HostError::new(detail).with_reconnectable(transient)
}

fn status(value: &Value) -> Result<StatusCode, String> {
    let status = serde_json::from_value::<u16>(value["status"].clone()).map_err(text)?;
    StatusCode::from_u16(status).map_err(text)
}

fn header_map(value: &Value) -> Result<HeaderMap, String> {
    let pairs: Vec<(String, String)> =
        serde_json::from_value(value["headers"].clone()).map_err(text)?;
    let mut headers = HeaderMap::new();
    for (name, value) in pairs {
        headers.append(
            HeaderName::try_from(name).map_err(text)?,
            HeaderValue::try_from(value).map_err(text)?,
        );
    }
    Ok(headers)
}

fn header_pairs(headers: &HeaderMap) -> Result<Vec<(&str, &str)>, String> {
    headers
        .iter()
        .map(|(name, value)| Ok((name.as_str(), value.to_str().map_err(text)?)))
        .collect()
}

fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

async fn subagent() -> Option<Value> {
    super::subagent(&origin::session()?).await
}

thread_local! {
    static UPLOADS: Cell<u32> = const { Cell::new(0) };
}

fn upload_id() -> u32 {
    UPLOADS.with(|next| {
        let id = next
            .get()
            .checked_add(1)
            .expect("request body identifier overflow");
        next.set(id);
        id
    })
}

async fn upload_body(upload: u32, body: RequestBody) {
    let mut chunks = body.open();
    drop(body);
    while let Some(chunk) = chunks.next().await {
        let written = match chunk {
            Ok(bytes) => call_with_body(json!({"op": "http_write", "upload": upload}), bytes).await,
            Err(error) => {
                let _ = call(json!({"op": "http_abort", "upload": upload, "message": error.to_string()}))
                    .await;
                return;
            }
        };
        if written.is_err() {
            return;
        }
    }
    let _ = call(json!({"op": "http_finish", "upload": upload})).await;
}

struct Body {
    id: u32,
    eof: bool,
}

impl Drop for Body {
    fn drop(&mut self) {
        if !self.eof {
            let id = self.id;
            super::bridge::spawn(async move {
                let _ = super::bridge::call_binary(super::bridge::encode_tag_u32(super::bridge::OpTag::HttpClose, id)).await;
            });
        }
    }
}

impl Sender for WorkerTransport {
    fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, Error>> {
        Box::pin(async move {
            if self.0.is_some() {
                #[cfg(not(nanocode_gates_only))]
                super::remote::settle().await.map_err(layer_error)?;
            }
            let Request {
                body,
                headers,
                method,
                url,
            } = request;
            let origin = origin::current();
            let subagent = subagent().await;
            let mut start = json!({"op": "http_start", "provider": self.0, "endpoint": url, "method": method.as_str(), "headers": header_pairs(&headers).map_err(layer_error)?, "origin": origin.as_deref(), "subagent": subagent});
            drop((headers, url));
            let started = match body.as_bytes().cloned() {
                Some(bytes) => {
                    drop(body);
                    call_with_body(start, bytes).await
                }
                None => match usize::try_from(body.length()).ok() {
                    Some(length) => {
                        let slot = upload_id();
                        let mut pushed = PushedBody::begin(slot, length);
                        let mut parts = body.open_parts();
                        drop(body);
                        let mut written = 0usize;
                        while let Some(part) = parts.next().await {
                            let part = part.map_err(layer_error)?;
                            let added = match part.cache_id {
                                Some(id) if part.bytes.is_empty() => {
                                    let hit = pushed.push_cached_only(id);
                                    if hit > 0 {
                                        hit
                                    } else {
                                        let chunk = nanocode::claude::WireChunkStore::get(
                                            &super::bridge::HostChunkStore,
                                            id,
                                        )
                                        .ok_or_else(|| {
                                            layer_error(
                                                "external wire chunk missing on host".to_owned(),
                                            )
                                        })?;
                                        pushed.push_cached(id, chunk.as_bytes());
                                        chunk.len()
                                    }
                                }
                                Some(id) => {
                                    pushed.push_cached(id, &part.bytes);
                                    part.bytes.len()
                                }
                                None => {
                                    pushed.push(&part.bytes);
                                    part.bytes.len()
                                }
                            };
                            written = written
                                .checked_add(added)
                                .filter(|total| *total <= length)
                                .ok_or_else(|| {
                                    layer_error(format!(
                                        "request body exceeds its {length}-byte length"
                                    ))
                                })?;
                        }
                        if written != length {
                            return Err(layer_error(format!(
                                "request body ended at {written} of {length} bytes"
                            )));
                        }
                        start["length"] = (length as u64).into();
                        pushed.dispatch(&start).await
                    }
                    None => {
                        let upload = upload_id();
                        start["upload"] = upload.into();
                        start["length"] = body.length().into();
                        let starting = call(start);
                        super::bridge::spawn(upload_body(upload, body));
                        starting.await
                    }
                },
            }
            .map_err(transport_layer_error)?;
            let id = serde_json::from_value(started["id"].clone()).map_err(layer_error)?;
            let body = nanocode_sync::stream::try_unfold(Body { id, eof: false }, |mut body| async move {
                let chunk = super::bridge::bytes_binary(super::bridge::encode_tag_u32(super::bridge::OpTag::HttpRead, body.id))
                    .await
                    .map_err(transport_layer_error)?;
                match chunk {
                    Some(bytes) => Ok(Some((bytes, body))),
                    None => {
                        body.eof = true;
                        drop(body);
                        Ok(None)
                    }
                }
            });
            Ok(Response::new(
                status(&started).map_err(layer_error)?,
                header_map(&started).map_err(layer_error)?,
                Box::pin(body),
            ))
        })
    }
}

struct Socket {
    id: u32,
    open: bool,
    closed: Arc<AtomicBool>,
}

impl HostConnection for Socket {
    fn send<'a>(&'a self, message: &'a str) -> HostFuture<'a, Result<(), HostError>> {
        Box::pin(async move {
            #[cfg(not(nanocode_gates_only))]
            super::remote::settle().await.map_err(host_error)?;
            let origin = origin::current();
            let subagent = subagent().await;
            match call_with_body(
                json!({"op": "socket_send", "id": self.id, "origin": origin.as_deref(), "subagent": subagent}),
                message.as_bytes(),
            )
            .await
            {
                Ok(Value::Null) => Ok(()),
                Ok(closed) => Err(
                    HostError::new(closed["closed"].as_str().unwrap_or_default())
                        .with_reconnectable(true),
                ),
                Err(error) => Err(transport_host_error(error)),
            }
        })
    }

    fn next(&mut self) -> HostFuture<'_, Result<HostMessage, HostError>> {
        Box::pin(async move {
            match super::bridge::request(json!({"op": "socket_next", "id": self.id})).await {
                Reply::Bytes(bytes) => String::from_utf8(bytes)
                    .map(HostMessage::Text)
                    .map_err(host_error),
                Reply::Json(reply) => match reply.get("ok") {
                    Some(frame) if frame.get("binary").is_some() => Ok(HostMessage::Binary),
                    Some(frame) => {
                        self.closed.store(true, Ordering::Release);
                        Ok(HostMessage::Closed {
                            detail: frame["closed"].as_str().unwrap_or_default().to_owned(),
                        })
                    }
                    None => Err(host_error(&reply["error"]).with_reconnectable(true)),
                },
            }
        })
    }

    fn is_closed(&self) -> bool {
        !self.open || self.closed.load(Ordering::Acquire)
    }

    fn close(&mut self) {
        if std::mem::replace(&mut self.open, false) {
            let id = self.id;
            super::bridge::spawn(async move {
                let _ = call(json!({"op": "socket_close", "id": id})).await;
            });
        }
    }
}

impl Drop for Socket {
    fn drop(&mut self) {
        self.close();
    }
}

impl HostTransport for WorkerTransport {
    fn connect<'a>(
        &'a self,
        request: HostConnectRequest<'a>,
    ) -> HostFuture<'a, Result<ConnectedHost, HostError>> {
        Box::pin(async move {
            let headers = request.socket_headers()?;
            let origin = origin::current();
            let subagent = subagent().await;
            let opened = call(json!({"op": "socket_open", "provider": self.0, "headers": header_pairs(&headers).map_err(host_error)?, "origin": origin.as_deref(), "subagent": subagent}))
                .await
                .map_err(transport_host_error)?;
            let status = status(&opened).map_err(host_error)?;
            let headers = header_map(&opened).map_err(host_error)?;
            if status != StatusCode::SWITCHING_PROTOCOLS {
                return Err(HostError::rejected(
                    status.as_u16(),
                    &headers,
                    opened["body"].as_str().unwrap_or_default(),
                ));
            }
            let id = serde_json::from_value(opened["id"].clone()).map_err(host_error)?;
            let closed = Arc::new(AtomicBool::new(false));
            let watched = Arc::clone(&closed);
            super::bridge::spawn(async move {
                let _ = call(json!({"op": "socket_wait", "id": id})).await;
                watched.store(true, Ordering::Release);
            });
            Ok(ConnectedHost::new(
                Socket {
                    id,
                    open: true,
                    closed,
                },
                HostConnectionMetadata::from_response(status.as_u16(), &headers),
            ))
        })
    }

    fn http<'a>(
        &'a self,
        request: HostConnectRequest<'a>,
        body: &'a str,
    ) -> HostFuture<'a, Result<HostHttpResponse, HostError>> {
        Box::pin(send_http(self, request, body))
    }

    fn http_body<'a>(
        &'a self,
        request: HostConnectRequest<'a>,
        body: RequestBody,
    ) -> HostFuture<'a, Result<HostHttpResponse, HostError>> {
        Box::pin(send_http_body(self, request, body))
    }

    fn sleep<'a>(&'a self, _session_id: &'a str, duration: Duration) -> HostFuture<'a, ()> {
        nanocode::platform::sleep(duration)
    }
}
