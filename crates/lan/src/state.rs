use crate::identity::{device_id, hash, save};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    fs,
    io::ErrorKind,
    net::SocketAddr,
    path::Path,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ticket {
    pub name: String,
    pub version: u8,
    pub session: String,
    pub secret: String,
    pub workspace: String,
    pub cert: String,
    pub endpoint: SocketAddr,
    pub expires_at: u64,
}

#[derive(Clone)]
pub struct Offer {
    pub deadline: Instant,
    pub workspace: String,
    pub session: String,
    pub secret_hash: String,
    pub expires: u64,
    pub candidate: Option<Candidate>,
}

impl Offer {
    pub fn live(&self) -> bool {
        now() < self.expires && Instant::now() < self.deadline
    }
}

#[derive(Clone)]
pub struct Candidate {
    pub name: String,
    pub cert: String,
    pub id: String,
    pub endpoint: SocketAddr,
    pub proved: bool,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Peer {
    #[serde(default)]
    pub last_sync: Option<u64>,
    #[serde(default)]
    pub confirmed_heads: Option<String>,
    pub name: String,
    pub workspace: String,
    pub cert: String,
    pub endpoint: SocketAddr,
    pub accepted: Option<(String, String)>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default)]
    owner: String,
    pub auto_sync: bool,
    pub peers: BTreeMap<String, Peer>,
}

pub struct State {
    pub settings: Settings,
    pub offer: Option<Offer>,
    // UI commands cannot outlive their host. Keep these generations out
    // of peers.json and separate from endpoint and progress updates.
    pub auto_revision: u64,
    pub trust_revision: u64,
    trust_changes: VecDeque<String>,
}

impl State {
    pub fn open(dir: &Path, local_id: &str) -> Result<Self> {
        let mut settings: Settings = match fs::read(dir.join("peers.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == ErrorKind::NotFound => Settings {
                owner: local_id.to_owned(),
                auto_sync: true,
                peers: BTreeMap::new(),
            },
            Err(e) => return Err(e.into()),
        };
        if settings.owner != local_id {
            // A restored/copied trust list cannot authorize peers for a new private key.
            settings.owner = local_id.to_owned();
            settings.peers.clear();
            save(&dir.join("peers.json"), &settings)?;
        }
        Ok(Self {
            settings,
            offer: None,
            auto_revision: 0,
            trust_revision: 0,
            trust_changes: VecDeque::new(),
        })
    }

    pub fn trust_changed(&mut self, id: &str) {
        // Only the host can identify the peer in a pasted invitation.
        // Track recent changes by peer, including removal and re-pairing.
        if self.trust_changes.len() == 64 {
            self.trust_changes.pop_front();
        }
        self.trust_changes.push_back(id.to_owned());
        self.trust_revision += 1;
    }

    pub fn check_trust_revision(&self, id: &str, expected: Option<u64>) -> Result<()> {
        let Some(expected) = expected else {
            return Ok(());
        };
        let distance = self
            .trust_revision
            .checked_sub(expected)
            .context("stale_pairing")?;
        // Beyond the bounded history the user has to check again.
        ensure!(
            distance <= self.trust_changes.len() as u64
                && !self
                    .trust_changes
                    .iter()
                    .rev()
                    .take(distance as usize)
                    .any(|peer| peer == id),
            "stale_pairing"
        );
        Ok(())
    }

    pub fn edit(&mut self, dir: &Path, f: impl FnOnce(&mut Settings)) -> Result<()> {
        let mut next = self.settings.clone();
        f(&mut next);
        save(&dir.join("peers.json"), &next)?;
        self.settings = next;
        Ok(())
    }

    pub fn trusted(&self, workspace: &str, id: &str) -> Result<&Peer> {
        self.settings
            .peers
            .get(id)
            .filter(|p| p.workspace == workspace)
            .ok_or_else(|| anyhow::anyhow!("device is not paired with this workspace"))
    }

    pub fn check_offer(
        &mut self,
        workspace: &str,
        session: &str,
        secret: &str,
    ) -> Result<&mut Offer> {
        let offer = self
            .offer
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("invitation unavailable"))?;
        ensure!(
            offer.workspace == workspace
                && offer.session == session
                && offer.secret_hash == hash(secret.as_bytes())
                && offer.live(),
            "invitation invalid or expired"
        );
        Ok(offer)
    }

    pub fn accepted(&self, workspace: &str, session: &str, secret: &str, id: &str) -> bool {
        self.trusted(workspace, id)
            .ok()
            .and_then(|p| p.accepted.as_ref())
            .is_some_and(|(s, h)| s == session && h == &hash(secret.as_bytes()))
    }

    pub fn nominate(
        &mut self,
        workspace: &str,
        session: &str,
        secret: &str,
        cert: String,
        endpoint: SocketAddr,
    ) -> Result<()> {
        let id = device_id(&cert)?;
        if self.accepted(workspace, session, secret, &id) {
            return Ok(());
        }
        let offer = self.check_offer(workspace, session, secret)?;
        if let Some(c) = &offer.candidate {
            ensure!(
                c.id == id,
                "invitation already reserved by a different device"
            );
        } else {
            offer.candidate = Some(Candidate {
                name: String::new(),
                cert,
                id,
                endpoint,
                proved: false,
            });
        }
        Ok(())
    }

    pub fn eligible_cert(&self, workspace: &str, id: &str) -> Option<&str> {
        if let Ok(peer) = self.trusted(workspace, id) {
            return Some(&peer.cert);
        }
        let offer = self
            .offer
            .as_ref()
            .filter(|o| o.workspace == workspace && o.live())?;
        offer
            .candidate
            .as_ref()
            .filter(|c| c.id == id)
            .map(|c| c.cert.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::Identity;
    use tempfile::TempDir;

    #[test]
    fn public_workspace_and_expired_token_never_authorize_join() -> Result<()> {
        let tmp = TempDir::new()?;
        let id = Identity::load(tmp.path())?;
        let mut state = State::open(tmp.path(), &device_id(&id.cert)?)?;
        state.offer = Some(Offer {
            deadline: Instant::now() + std::time::Duration::from_secs(300),
            workspace: "original".into(),
            session: "session".into(),
            secret_hash: hash(b"secret"),
            expires: now() + 300,
            candidate: None,
        });
        let endpoint = "127.0.0.1:12345".parse()?;
        assert!(
            state
                .nominate("unrelated", "session", "secret", id.cert.clone(), endpoint)
                .is_err()
        );
        assert!(
            state
                .nominate(
                    "original",
                    "session",
                    "public-uuid",
                    id.cert.clone(),
                    endpoint
                )
                .is_err()
        );
        let expired_id = device_id(&id.cert)?;
        state.offer.as_mut().unwrap().expires = now();
        assert!(
            state
                .nominate("original", "session", "secret", id.cert, endpoint)
                .is_err()
        );
        assert!(state.eligible_cert("original", &expired_id).is_none());
        Ok(())
    }

    #[test]
    fn pairing_versions_ignore_other_devices_but_never_guess_past_the_window() -> Result<()> {
        let tmp = TempDir::new()?;
        let mut state = State::open(tmp.path(), "local")?;
        for _ in 0..64 {
            state.trust_changed("other");
        }
        state.check_trust_revision("target", Some(0))?;
        assert!(state.check_trust_revision("other", Some(0)).is_err());
        state.trust_changed("other");
        assert!(state.check_trust_revision("target", Some(0)).is_err());
        state.check_trust_revision("target", Some(1))?;
        state.trust_changed("target");
        assert!(state.check_trust_revision("target", Some(65)).is_err());
        state.check_trust_revision("target", Some(66))?;
        Ok(())
    }
}
