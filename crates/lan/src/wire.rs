use anyhow::{Context, Result, ensure};
use serde::{Serialize, de::DeserializeOwned};
use std::{
    fs::File,
    io::{ErrorKind, Read, Seek, Write},
    path::Path,
    time::{Duration, Instant},
};

pub const VERSION: u8 = 1;
pub const MAX_SNAPSHOT: usize = 128 * 1024 * 1024;
const MAX_CONTROL: usize = 32 * 1024;

// Old builds advertise no ALPN and use a single bounded v1 JSON frame.
pub(crate) const ARCHIVE_ALPN: &[u8] = b"listcove-archive/2";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SnapshotFormat {
    Legacy,
    Archive,
}

impl SnapshotFormat {
    pub(crate) fn negotiated(protocol: Option<&[u8]>) -> Self {
        if protocol == Some(ARCHIVE_ALPN) {
            Self::Archive
        } else {
            Self::Legacy
        }
    }

    pub(crate) fn send(self, stream: &mut impl Write, mut file: File) -> Result<()> {
        let size = file.metadata()?.len();
        match self {
            Self::Legacy => {
                ensure!(
                    size <= MAX_SNAPSHOT as u64,
                    "upgrade the peer to sync this workspace"
                );
                stream.write_all(&(size as u32).to_be_bytes())?;
            }
            Self::Archive => stream.write_all(&size.to_be_bytes())?,
        }
        ensure!(
            std::io::copy(&mut file, stream)? == size,
            "incomplete local snapshot"
        );
        stream.flush()?;
        Ok(())
    }

    pub(crate) fn receive(self, stream: &mut impl Read, dir: &Path) -> Result<File> {
        let size = match self {
            Self::Legacy => {
                let mut header = [0; 4];
                stream.read_exact(&mut header)?;
                let size = u32::from_be_bytes(header) as u64;
                ensure!(
                    size <= MAX_SNAPSHOT as u64,
                    "legacy frame exceeds snapshot limit"
                );
                size
            }
            Self::Archive => {
                let mut header = [0; 8];
                stream.read_exact(&mut header)?;
                u64::from_be_bytes(header)
            }
        };
        // Check before creating the staging file. Never allocate a peer-declared
        // length. Short reads, write failures and disconnects discard this file.
        ensure!(
            size <= fs2::available_space(dir)?,
            "insufficient space to stage received snapshot"
        );
        let mut file = tempfile::tempfile_in(dir)?;
        let mut buf = [0; 64 * 1024];
        let mut remaining = size;
        let started = Instant::now();
        let timeout = Duration::from_secs(120 + size / (64 * 1024));
        while remaining > 0 {
            ensure!(started.elapsed() < timeout, "incomplete snapshot timed out");
            let len = remaining.min(buf.len() as u64) as usize;
            match stream.read(&mut buf[..len]) {
                Ok(0) => anyhow::bail!("incomplete snapshot"),
                Ok(n) => {
                    file.write_all(&buf[..n])?;
                    remaining -= n as u64;
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(e.into()),
            }
        }
        file.rewind()?;
        Ok(file)
    }
}

pub fn write_frame(socket: &mut impl Write, bytes: &[u8], limit: usize) -> Result<()> {
    ensure!(bytes.len() <= limit, "frame exceeds limit of {limit} bytes");
    socket.write_all(&(bytes.len() as u32).to_be_bytes())?;
    socket.write_all(bytes)?;
    socket.flush()?;
    Ok(())
}

pub fn read_frame(socket: &mut impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut size = [0; 4];
    socket
        .read_exact(&mut size)
        .context("connection ended before frame header")?;
    let size = u32::from_be_bytes(size) as usize;
    ensure!(size <= limit, "frame exceeds limit of {limit} bytes");
    // Read as data arrives. A length prefix alone cannot reserve the full limit.
    let mut bytes = Vec::with_capacity(size.min(65536));
    let mut chunk = [0; 16384];
    let deadline = Instant::now() + Duration::from_secs(20);
    while bytes.len() < size {
        ensure!(
            Instant::now() < deadline,
            "incomplete frame timed out; retry with a complete snapshot"
        );
        let length = chunk.len().min(size - bytes.len());
        match socket.read(&mut chunk[..length]) {
            Ok(0) => anyhow::bail!("incomplete frame; retry with a complete snapshot"),
            Ok(n) => bytes.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(bytes)
}

pub fn send<T: Serialize>(stream: &mut impl Write, v: &T) -> Result<()> {
    write_frame(stream, &serde_json::to_vec(v)?, MAX_CONTROL)
}

pub fn receive<T: DeserializeOwned>(stream: &mut impl Read) -> Result<T> {
    Ok(serde_json::from_slice(&read_frame(stream, MAX_CONTROL)?)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_streams_keep_the_next_control_frame_and_discard_partial_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let payload = vec![0xab; 130_001];
        for format in [SnapshotFormat::Legacy, SnapshotFormat::Archive] {
            let mut source = tempfile::tempfile_in(dir.path())?;
            source.write_all(&payload)?;
            source.rewind()?;
            let mut wire = Vec::new();
            format.send(&mut wire, source)?;
            let mut partial = &wire[..wire.len() - 1];
            assert!(format.receive(&mut partial, dir.path()).is_err());
            wire.extend_from_slice(b"next");
            let mut stream = wire.as_slice();
            let mut received = format.receive(&mut stream, dir.path())?;
            let mut out = Vec::new();
            received.read_to_end(&mut out)?;
            assert_eq!(out, payload);
            assert_eq!(stream, b"next");
        }
        assert!(
            SnapshotFormat::Legacy
                .receive(&mut u32::MAX.to_be_bytes().as_slice(), dir.path())
                .is_err()
        );
        assert!(
            SnapshotFormat::Archive
                .receive(&mut u64::MAX.to_be_bytes().as_slice(), dir.path())
                .is_err()
        );
        assert_eq!(dir.path().read_dir()?.count(), 0);
        Ok(())
    }

    #[test]
    fn incomplete_payload_never_returns_partial_snapshot() {
        for frame in [
            vec![0, 0, 0, 6, 1, 2, 3],
            vec![0],
            u32::MAX.to_be_bytes().to_vec(),
        ] {
            assert!(read_frame(&mut frame.as_slice(), MAX_SNAPSHOT).is_err());
        }
    }
}
