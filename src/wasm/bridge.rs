use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    future::Future,
    rc::Rc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use futures_channel::oneshot;
use futures_executor::{LocalPool, LocalSpawner};
use futures_util::task::LocalSpawnExt;
use nanocode_platform::{Host, LocalFuture};
use serde_json::Value;

#[link(wasm_import_module = "host")]
unsafe extern "C" {
    fn dispatch(id: u32, pointer: *const u8, length: usize);
    fn body_begin(slot: u32, length: usize);
    fn body_drop(slot: u32);
    fn body_push(slot: u32, pointer: *const u8, length: usize);
    fn body_push_cache(slot: u32, id_lo: u32, id_hi: u32, pointer: *const u8, length: usize);
    fn body_push_cached(slot: u32, id_lo: u32, id_hi: u32) -> u32;
    fn chunk_put(id_lo: u32, id_hi: u32, pointer: *const u8, length: usize) -> u32;
    fn chunk_length(id_lo: u32, id_hi: u32) -> i32;
    fn chunk_get(id_lo: u32, id_hi: u32, pointer: *mut u8, length: usize) -> u32;
    fn chunk_read(id_lo: u32, id_hi: u32, at: usize, pointer: *mut u8, length: usize) -> u32;
    fn chunk_drop(id_lo: u32, id_hi: u32);
    fn row_read(key: *const u8, key_length: usize, pointer: *mut u8, length: usize) -> u32;
    fn dispatch_body(
        id: u32,
        pointer: *const u8,
        length: usize,
        body: *const u8,
        body_length: usize,
    );
    fn dispatch_pushed(id: u32, pointer: *const u8, length: usize, slot: u32);
    fn cancel(id: u32);
    fn clock(monotonic: u32) -> f64;
    fn calendar_date(pointer: *const u8, length: usize) -> u32;
    fn random(pointer: *mut u8, length: usize);
    fn reply(id: u32, pointer: *const u8, length: usize);
    fn panicked(pointer: *const u8, length: usize);
    fn snapshot_length(setup: u64) -> usize;
    fn snapshot_read(setup: u64, pointer: *mut u8, length: usize);
    fn snapshot_write(setup: u64, pointer: *const u8, length: usize);
}

#[cfg(feature = "full")]
pub struct HostSnapshots;

#[cfg(feature = "full")]
impl nanocode_code_mode::code_mode::SnapshotStore for HostSnapshots {
    fn load(&self, setup: u64) -> Option<Vec<u8>> {
        let length = unsafe { snapshot_length(setup) };
        if length == 0 {
            return None;
        }
        let mut bytes = Vec::with_capacity((length + (256 << 10)).next_multiple_of(64 << 10));
        bytes.resize(length, 0);
        unsafe { snapshot_read(setup, bytes.as_mut_ptr(), length) };
        Some(bytes)
    }

    fn save(&self, setup: u64, bytes: Vec<u8>) {
        unsafe { snapshot_write(setup, bytes.as_ptr(), bytes.len()) };
    }
}

#[cfg(feature = "agents")]
pub struct HostRowSource;

#[cfg(feature = "agents")]
impl nanocode_sync::RowSource for HostRowSource {
    fn read(&self, key: &[u8], out: &mut [u8]) -> bool {
        unsafe { row_read(key.as_ptr(), key.len(), out.as_mut_ptr(), out.len()) != 0 }
    }
}

#[cfg(feature = "agents")]
pub struct HostChunkStore;

#[cfg(feature = "agents")]
impl nanocode::claude::WireChunkStore for HostChunkStore {
    fn put(&self, id: u64, bytes: &[u8]) -> bool {
        let lo = id as u32;
        let hi = (id >> 32) as u32;
        unsafe { chunk_put(lo, hi, bytes.as_ptr(), bytes.len()) != 0 }
    }

    fn get(&self, id: u64) -> Option<std::sync::Arc<str>> {
        let lo = id as u32;
        let hi = (id >> 32) as u32;
        let len = unsafe { chunk_length(lo, hi) };
        if len < 0 {
            return None;
        }
        let len = len as usize;
        let mut buf = vec![0_u8; len];
        let read = unsafe { chunk_get(lo, hi, buf.as_mut_ptr(), len) } as usize;
        if read != len {
            return None;
        }
        String::from_utf8(buf).ok().map(std::sync::Arc::from)
    }

    fn read_range(&self, id: u64, range: std::ops::Range<usize>) -> Option<String> {
        let lo = id as u32;
        let hi = (id >> 32) as u32;
        let mut buf = vec![0_u8; range.len()];
        if unsafe { chunk_read(lo, hi, range.start, buf.as_mut_ptr(), buf.len()) } == 0 {
            return None;
        }
        String::from_utf8(buf).ok()
    }

    fn drop_chunk(&self, id: u64) {
        let lo = id as u32;
        let hi = (id >> 32) as u32;
        unsafe { chunk_drop(lo, hi) };
    }
}

#[cfg(feature = "agents")]
impl nanocode_sync::ExternalStore for HostChunkStore {
    fn put(&self, id: u64, bytes: &[u8]) -> bool {
        let lo = id as u32;
        let hi = (id >> 32) as u32;
        unsafe { chunk_put(lo, hi, bytes.as_ptr(), bytes.len()) != 0 }
    }

    fn get(&self, id: u64) -> Option<Vec<u8>> {
        let lo = id as u32;
        let hi = (id >> 32) as u32;
        let len = unsafe { chunk_length(lo, hi) };
        if len < 0 {
            return None;
        }
        let len = len as usize;
        let mut buf = vec![0_u8; len];
        let read = unsafe { chunk_get(lo, hi, buf.as_mut_ptr(), len) } as usize;
        if read != len {
            return None;
        }
        Some(buf)
    }

    fn read_at(&self, id: u64, at: usize, out: &mut [u8]) -> bool {
        let lo = id as u32;
        let hi = (id >> 32) as u32;
        unsafe { chunk_read(lo, hi, at, out.as_mut_ptr(), out.len()) != 0 }
    }

    fn drop_blob(&self, id: u64) {
        let lo = id as u32;
        let hi = (id >> 32) as u32;
        unsafe { chunk_drop(lo, hi) };
    }
}

pub(crate) struct Timers {
    next_id: u64,
    armed_deadline: Option<f64>,
    armed_host_id: Option<u32>,
    waiters: BTreeMap<u64, (f64, oneshot::Sender<()>)>,
}

impl Timers {
    const fn new() -> Self {
        Self {
            next_id: 0,
            armed_deadline: None,
            armed_host_id: None,
            waiters: BTreeMap::new(),
        }
    }
}

thread_local! {
    static POOL: RefCell<LocalPool> = RefCell::new(LocalPool::new());
    static SPAWNER: RefCell<LocalSpawner> = POOL.with(|pool| RefCell::new(pool.borrow().spawner()));
    static PENDING: RefCell<BTreeMap<u32, oneshot::Sender<Reply>>> = const { RefCell::new(BTreeMap::new()) };
    static NEXT: RefCell<u32> = const { RefCell::new(0) };
    static INSTALLED: Cell<bool> = const { Cell::new(false) };
    static TIMERS: RefCell<Timers> = const { RefCell::new(Timers::new()) };
}

fn arm_timer(now: f64, deadline: f64) {
    let cancel_prev = TIMERS.with_borrow_mut(|timers| {
        if timers.armed_deadline.is_some_and(|armed| armed <= deadline) {
            return None;
        }
        let prev = timers.armed_host_id.take();
        timers.armed_deadline = Some(deadline);
        Some(prev)
    });
    let Some(prev) = cancel_prev else {
        return;
    };
    if let Some(prev_id) = prev {
        if PENDING.with_borrow_mut(|p| p.remove(&prev_id)).is_some() {
            unsafe { cancel(prev_id) };
        }
    }
    let delay = (deadline - now).max(0.0);
    let host_id = NEXT.with_borrow_mut(|next| {
        *next = next
            .checked_add(1)
            .expect("host request identifier overflow");
        *next
    });
    let (sender, receiver) = oneshot::channel();
    PENDING.with_borrow_mut(|pending| pending.insert(host_id, sender));
    TIMERS.with_borrow_mut(|timers| {
        timers.armed_host_id = Some(host_id);
    });
    let bytes = encode_tag_f64(OpTag::Sleep, delay);
    unsafe { dispatch(host_id, bytes.as_ptr(), bytes.len()) };
    drop(bytes);
    spawn(async move {
        if receiver.await.is_err() {
            return;
        }
        let now = monotonic_ms();
        let next_deadline = TIMERS.with_borrow_mut(|timers| {
            if timers.armed_host_id == Some(host_id) {
                timers.armed_host_id = None;
                timers.armed_deadline = None;
            }
            let due: Vec<u64> = timers
                .waiters
                .iter()
                .filter_map(|(&id, (dl, _))| (*dl <= now + 0.5).then_some(id))
                .collect();
            for id in due {
                if let Some((_, tx)) = timers.waiters.remove(&id) {
                    let _ = tx.send(());
                }
            }
            timers
                .waiters
                .values()
                .map(|(dl, _)| *dl)
                .reduce(f64::min)
        });
        if let Some(next_dl) = next_deadline {
            arm_timer(now, next_dl);
        }
    });
}

struct TimerGuard(u64);

impl Drop for TimerGuard {
    fn drop(&mut self) {
        let should_cancel = TIMERS.with_borrow_mut(|timers| {
            timers.waiters.remove(&self.0);
            if timers.waiters.is_empty() {
                timers.armed_deadline = None;
                timers.armed_host_id.take()
            } else {
                None
            }
        });
        if let Some(host_id) = should_cancel {
            if PENDING.with_borrow_mut(|p| p.remove(&host_id)).is_some() {
                unsafe { cancel(host_id) };
            }
        }
    }
}

pub fn spawn(future: impl Future<Output = ()> + 'static) {
    SPAWNER.with_borrow(|spawner| spawner.spawn_local(future).expect("spawn worker task"));
}

pub(crate) type SavedPool = (LocalPool, LocalSpawner, Timers);

pub(crate) fn save_pool() -> SavedPool {
    let pool = POOL.with(|p| std::mem::replace(&mut *p.borrow_mut(), LocalPool::new()));
    let fresh = POOL.with(|p| p.borrow().spawner());
    let spawner = SPAWNER.with(|s| std::mem::replace(&mut *s.borrow_mut(), fresh));
    let timers = TIMERS.with(|t| std::mem::replace(&mut *t.borrow_mut(), Timers::new()));
    (pool, spawner, timers)
}

pub(crate) fn restore_pool(saved: SavedPool) {
    POOL.with(|p| *p.borrow_mut() = saved.0);
    SPAWNER.with(|s| *s.borrow_mut() = saved.1);
    TIMERS.with(|t| *t.borrow_mut() = saved.2);
}

struct Pending(u32);

impl Drop for Pending {
    fn drop(&mut self) {
        if PENDING
            .with_borrow_mut(|pending| pending.remove(&self.0))
            .is_some()
        {
            unsafe { cancel(self.0) };
        }
    }
}

pub enum Reply {
    Json(Value),
    Bytes(Vec<u8>),
}

#[repr(u16)]
#[derive(Clone, Copy)]
pub enum OpTag {
    Wake = 0,
    HttpRead = 1,
    HttpClose = 2,
    Sleep = 10,
}

pub fn encode_tag(tag: OpTag) -> Vec<u8> {
    (tag as u16).to_le_bytes().to_vec()
}

pub fn encode_tag_u32(tag: OpTag, value: u32) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(6);
    bytes.extend_from_slice(&(tag as u16).to_le_bytes());
    bytes.extend_from_slice(&value.to_le_bytes());
    bytes
}

pub fn encode_tag_f64(tag: OpTag, value: f64) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(10);
    bytes.extend_from_slice(&(tag as u16).to_le_bytes());
    bytes.extend_from_slice(&value.to_le_bytes());
    bytes
}



pub async fn request(request: Value) -> Reply {
    send_encoded(&request, None::<&[u8]>).await
}

pub async fn request_binary(bytes: Vec<u8>) -> Reply {
    send(bytes, None::<&[u8]>).await
}

pub async fn call_binary(bytes: Vec<u8>) -> Result<Value, Value> {
    settle(request_binary(bytes).await)
}

pub async fn bytes_binary(bytes: Vec<u8>) -> Result<Option<Vec<u8>>, Value> {
    optional(request_binary(bytes).await)
}

thread_local! {
    static ENCODE_BUF: RefCell<Vec<u8>> = RefCell::new(Vec::with_capacity(1024));
}

fn encode(request: &impl serde::Serialize) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(256);
    serde_json::to_writer(&mut bytes, request).expect("encode host request");
    bytes
}

async fn send_encoded(request: &impl serde::Serialize, body: Option<impl AsRef<[u8]>>) -> Reply {
    let id = NEXT.with_borrow_mut(|next| {
        *next = next
            .checked_add(1)
            .expect("host request identifier overflow");
        *next
    });
    let (sender, receiver) = oneshot::channel();
    PENDING.with_borrow_mut(|pending| pending.insert(id, sender));
    let guard = Pending(id);
    ENCODE_BUF.with_borrow_mut(|bytes| {
        bytes.clear();
        serde_json::to_writer(&mut *bytes, request).expect("encode host request");
        match &body {
            Some(body) => unsafe {
                let body = body.as_ref();
                dispatch_body(id, bytes.as_ptr(), bytes.len(), body.as_ptr(), body.len());
            },
            None => unsafe { dispatch(id, bytes.as_ptr(), bytes.len()) },
        }
        if bytes.capacity() > 64 * 1024 {
            *bytes = Vec::with_capacity(1024);
        }
    });
    drop(body);
    let response = receiver.await.expect("host request sender dropped");
    drop(guard);
    response
}

async fn send(bytes: Vec<u8>, body: Option<impl AsRef<[u8]>>) -> Reply {
    let id = NEXT.with_borrow_mut(|next| {
        *next = next
            .checked_add(1)
            .expect("host request identifier overflow");
        *next
    });
    let (sender, receiver) = oneshot::channel();
    PENDING.with_borrow_mut(|pending| pending.insert(id, sender));
    let guard = Pending(id);
    match &body {
        Some(body) => unsafe {
            let body = body.as_ref();
            dispatch_body(id, bytes.as_ptr(), bytes.len(), body.as_ptr(), body.len());
        },
        None => unsafe { dispatch(id, bytes.as_ptr(), bytes.len()) },
    }
    drop(body);
    drop(bytes);
    let response = receiver.await.expect("host request sender dropped");
    drop(guard);
    response
}

pub async fn call(request: Value) -> Result<Value, Value> {
    settle(self::request(request).await)
}

pub async fn call_with(request: &impl serde::Serialize) -> Result<Value, Value> {
    settle(send_encoded(request, None::<&[u8]>).await)
}

pub fn notify_with(request: &impl serde::Serialize) -> Result<(), String> {
    let bytes = serde_json::to_vec(request).map_err(|error| error.to_string())?;
    notify_bytes(&bytes);
    Ok(())
}

pub fn notify_bytes(bytes: &[u8]) {
    unsafe { dispatch(0, bytes.as_ptr(), bytes.len()) };
}

pub async fn call_bytes_with(
    request: &impl serde::Serialize,
    body: Option<&[u8]>,
) -> Result<Vec<u8>, Value> {
    match send_encoded(request, body).await {
        Reply::Bytes(bytes) => Ok(bytes),
        reply => settle(reply).and(Err(Value::from("expected a binary host reply"))),
    }
}

pub async fn call_optional_bytes(request: Value) -> Result<Option<Vec<u8>>, Value> {
    match self::request(request).await {
        Reply::Bytes(bytes) => Ok(Some(bytes)),
        reply => settle(reply).map(|_| None),
    }
}

pub struct PushedBody {
    slot: u32,
    active: bool,
}

impl PushedBody {
    pub fn begin(slot: u32, length: usize) -> Self {
        unsafe { body_begin(slot, length) };
        Self { slot, active: true }
    }

    pub fn push(&mut self, bytes: &[u8]) {
        if !bytes.is_empty() {
            unsafe { body_push(self.slot, bytes.as_ptr(), bytes.len()) };
        }
    }

    pub fn push_cached(&mut self, id: u64, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let lo = id as u32;
        let hi = (id >> 32) as u32;
        if unsafe { body_push_cached(self.slot, lo, hi) } == 0 {
            unsafe { body_push_cache(self.slot, lo, hi, bytes.as_ptr(), bytes.len()) };
        }
    }

    pub fn push_cached_only(&mut self, id: u64) -> usize {
        let lo = id as u32;
        let hi = (id >> 32) as u32;
        unsafe { body_push_cached(self.slot, lo, hi) as usize }
    }

    pub async fn dispatch(mut self, request: &Value) -> Result<Value, Value> {
        let bytes = encode(request);
        let id = NEXT.with_borrow_mut(|next| {
            *next = next
                .checked_add(1)
                .expect("host request identifier overflow");
            *next
        });
        let (sender, receiver) = oneshot::channel();
        PENDING.with_borrow_mut(|pending| pending.insert(id, sender));
        let guard = Pending(id);
        self.active = false;
        unsafe { dispatch_pushed(id, bytes.as_ptr(), bytes.len(), self.slot) };
        drop(bytes);
        let response = receiver.await.expect("host request sender dropped");
        drop(guard);
        settle(response)
    }
}

impl Drop for PushedBody {
    fn drop(&mut self) {
        if self.active {
            unsafe { body_drop(self.slot) };
        }
    }
}

pub async fn call_with_body(request: Value, body: impl AsRef<[u8]>) -> Result<Value, Value> {
    settle(send_encoded(&request, Some(body)).await)
}

pub async fn call_framed(request: Value, body: Option<&[u8]>) -> Result<(Value, Vec<u8>), Value> {
    let mut bytes = match send_encoded(&request, body).await {
        Reply::Bytes(bytes) => bytes,
        reply => return settle(reply).and(Err(Value::from("expected a framed host reply"))),
    };
    let start = bytes
        .len()
        .checked_sub(4)
        .and_then(|end| {
            let length = u32::from_le_bytes(bytes[end..].try_into().ok()?) as usize;
            end.checked_sub(length)
        })
        .ok_or_else(|| Value::from("malformed framed host reply"))?;
    let head = serde_json::from_slice(&bytes[start..bytes.len() - 4])
        .map_err(|error| Value::from(format!("malformed framed host reply: {error}")))?;
    bytes.truncate(start);
    Ok((head, bytes))
}

pub fn monotonic_ms() -> f64 {
    unsafe { clock(1) }
}

pub fn local_date(timezone: &str) -> Option<String> {
    let date = unsafe { calendar_date(timezone.as_ptr(), timezone.len()) };
    (date != 0).then(|| {
        format!(
            "{:04}-{:02}-{:02}",
            date / 10_000,
            date / 100 % 100,
            date % 100
        )
    })
}

pub fn settle(reply: Reply) -> Result<Value, Value> {
    let Reply::Json(mut response) = reply else {
        panic!("expected JSON host response")
    };
    if let Some(error) = response.get_mut("error") {
        Err(error.take())
    } else {
        Ok(response
            .get_mut("ok")
            .expect("host response envelope")
            .take())
    }
}

pub async fn bytes_with(request: Value, body: &[u8]) -> Result<Option<Vec<u8>>, Value> {
    optional(send_encoded(&request, Some(body)).await)
}

fn optional(reply: Reply) -> Result<Option<Vec<u8>>, Value> {
    match reply {
        Reply::Bytes(bytes) => Ok(Some(bytes)),
        Reply::Json(response) if response.get("ok") == Some(&Value::Null) => Ok(None),
        Reply::Json(response) => Err(response["error"].clone()),
    }
}

pub fn respond(id: u32, value: &impl serde::Serialize) {
    let bytes = serde_json::to_vec(value).expect("encode command reply");
    unsafe { reply(id, bytes.as_ptr(), bytes.len()) };
}

pub fn install() {
    if INSTALLED.replace(true) {
        return;
    }
    std::panic::set_hook(Box::new(|info| {
        let detail = info.to_string();
        unsafe { panicked(detail.as_ptr(), detail.len()) };
    }));
    nanocode_platform::install(Rc::new(WorkerHost)).expect("install worker host");
}

pub struct WorkerHost;

impl Host for WorkerHost {
    fn spawn_local(&self, future: LocalFuture<'static, ()>) {
        spawn(future);
    }

    fn sleep(&self, duration: Duration) -> LocalFuture<'static, ()> {
        let delay_ms = duration.as_secs_f64() * 1000.0;
        Box::pin(async move {
            let now = monotonic_ms();
            let deadline = now + delay_ms;
            let (tx, rx) = oneshot::channel();
            let id = TIMERS.with_borrow_mut(|timers| {
                timers.next_id += 1;
                let id = timers.next_id;
                timers.waiters.insert(id, (deadline, tx));
                id
            });
            let guard = TimerGuard(id);
            arm_timer(now, deadline);
            let _ = rx.await;
            drop(guard);
        })
    }

    fn monotonic_time(&self) -> Duration {
        Duration::from_secs_f64(unsafe { clock(1) } / 1000.0)
    }

    fn system_time(&self) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs_f64(unsafe { clock(0) } / 1000.0)
    }

    fn fill_random(&self, bytes: &mut [u8]) -> std::io::Result<()> {
        unsafe { random(bytes.as_mut_ptr(), bytes.len()) };
        Ok(())
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; length].into_boxed_slice()).cast()
}

pub unsafe fn take_bytes(pointer: *mut u8, length: usize) -> Box<[u8]> {
    unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(pointer, length)) }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn complete(id: u32, pointer: *mut u8, length: usize) {
    let bytes = unsafe { take_bytes(pointer, length) };
    let response = serde_json::from_slice(&bytes).expect("decode host response");
    if let Some(sender) = PENDING.with_borrow_mut(|pending| pending.remove(&id)) {
        let _ = sender.send(Reply::Json(response));
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn complete_bytes(id: u32, pointer: *mut u8, length: usize) {
    let bytes = unsafe { take_bytes(pointer, length) }.into_vec();
    if let Some(sender) = PENDING.with_borrow_mut(|pending| pending.remove(&id)) {
        let _ = sender.send(Reply::Bytes(bytes));
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn poll() {
    POOL.with(|pool| pool.borrow_mut().run_until_stalled());
}
