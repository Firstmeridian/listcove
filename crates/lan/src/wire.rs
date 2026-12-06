use anyhow::{Context, Result, ensure};
use serde::{Serialize, de::DeserializeOwned};
use std::{
    io::{ErrorKind, Read, Write},
    time::{Duration, Instant},
};

pub const VERSION: u8 = 1;
pub const MAX_SNAPSHOT: usize = 128 * 1024 * 1024;
const MAX_CONTROL: usize = 32 * 1024;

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
    let deadline =
        Instant::now() + Duration::from_secs(if limit == MAX_SNAPSHOT { 120 } else { 20 });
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
