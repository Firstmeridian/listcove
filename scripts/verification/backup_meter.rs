// Copied into the disposable core only for the accounting run.
// Count bytes returned by the actual file handle, underneath parser buffering.
use crate::Workspace;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{self, Read},
    sync::{
        Mutex, MutexGuard,
        atomic::{AtomicU64, Ordering::Relaxed},
    },
    time::Instant,
};

static HANDLES: AtomicU64 = AtomicU64::new(0);
static BYTES: AtomicU64 = AtomicU64::new(0);
static PREVIEW_LOCKS: Mutex<Vec<u128>> = Mutex::new(Vec::new());

pub struct Reader(File);

impl Reader {
    pub fn new(file: File) -> Self {
        HANDLES.fetch_add(1, Relaxed);
        Self(file)
    }
}

impl Read for Reader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.0.read(buf)?;
        BYTES.fetch_add(n as u64, Relaxed);
        Ok(n)
    }
}

// Keep the original guard alive through validation or cancellation.
pub struct Held<'a>(pub MutexGuard<'a, Workspace>, pub Instant);

impl std::ops::Deref for Held<'_> {
    type Target = Workspace;
    fn deref(&self) -> &Workspace {
        &self.0
    }
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        let ns = self.1.elapsed().as_nanos();
        PREVIEW_LOCKS.lock().unwrap().push(ns);
    }
}

pub fn bytes() -> u64 {
    BYTES.load(Relaxed)
}

pub fn take() -> Value {
    json!({
        "handles": HANDLES.swap(0, Relaxed),
        "bytes": BYTES.swap(0, Relaxed),
        "preview_locks_ns": std::mem::take(&mut *PREVIEW_LOCKS.lock().unwrap())
    })
}
