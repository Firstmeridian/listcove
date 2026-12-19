use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rcgen::{CertificateParams, KeyPair};
use ring::{
    digest::{SHA256, digest},
    rand::{SecureRandom, SystemRandom},
};
use rustls::{
    ClientConfig, RootCertStore, ServerConfig,
    crypto::CryptoProvider,
    pki_types::{CertificateDer, PrivatePkcs8KeyDer},
    server::WebPkiClientVerifier,
    version::TLS13,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::Path,
    sync::{Arc, LazyLock},
};
use tempfile::NamedTempFile;

// Protocol v1 uses the same classical TLS 1.3 provider on all three platforms.
#[expect(
    deprecated,
    reason = "ring supplies the reviewed classical TLS 1.3 profile; hybrid post-quantum negotiation is outside protocol v1"
)]
static PROVIDER: LazyLock<Arc<CryptoProvider>> =
    LazyLock::new(|| Arc::new(rustls::crypto::ring::default_provider()));

pub const SERVER_NAME: &str = "listcove.local";

pub fn encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn decode(s: &str) -> Result<Vec<u8>> {
    Ok(URL_SAFE_NO_PAD.decode(s)?)
}

pub fn hash(bytes: &[u8]) -> String {
    encode(digest(&SHA256, bytes).as_ref())
}

pub fn random_id() -> Result<String> {
    let mut bytes = [0u8; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| anyhow::anyhow!("system RNG unavailable"))?;
    Ok(encode(&bytes))
}

pub fn device_id(cert: &str) -> Result<String> {
    let bytes = decode(cert)?;
    ensure!(
        !bytes.is_empty() && bytes.len() <= 4096,
        "invalid device certificate length"
    );
    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from(bytes.as_slice()))?;
    Ok(hash(&bytes))
}

pub fn save<T: Serialize>(path: &Path, state: &T) -> Result<()> {
    let dir = path.parent().context("missing local directory")?;
    let mut tmp = NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut tmp, state)?;
    tmp.flush()?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    #[cfg(unix)]
    fs::File::open(dir)?.sync_all()?;
    Ok(())
}

#[derive(Serialize, Deserialize)]
pub struct Identity {
    pub cert: String,
    key: String,
}

impl Identity {
    pub fn load(dir: &Path) -> Result<Self> {
        let file = dir.join("device-key.json");
        match fs::read(&file) {
            Ok(bytes) => return Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
        // Must run under the workspace single-host lock. State is device-local:
        // its containing app-data directory is private and excluded from backups.
        let key = KeyPair::generate()?;
        let cert = CertificateParams::new(vec![SERVER_NAME.to_string()])?.self_signed(&key)?;
        let identity = Self {
            cert: encode(cert.der()),
            key: encode(&key.serialize_der()),
        };
        save(&file, &identity)?;
        Ok(identity)
    }

    fn key(&self) -> Result<rustls::pki_types::PrivateKeyDer<'static>> {
        Ok(PrivatePkcs8KeyDer::from(decode(&self.key)?).into())
    }

    pub fn client(&self, server_cert: &str, mutual: bool) -> Result<ClientConfig> {
        let roots = anchors([server_cert])?;
        let config = ClientConfig::builder_with_provider(Arc::clone(&PROVIDER))
            .with_protocol_versions(&[&TLS13])?
            .with_root_certificates(roots);
        let mut config = if mutual {
            config.with_client_auth_cert(
                vec![CertificateDer::from(decode(&self.cert)?)],
                self.key()?,
            )?
        } else {
            config.with_no_client_auth()
        };
        config
            .alpn_protocols
            .push(crate::wire::ARCHIVE_ALPN.to_vec());
        Ok(config)
    }

    pub fn server(&self, cert: Option<&str>) -> Result<ServerConfig> {
        let provider = Arc::clone(&PROVIDER);
        let config = ServerConfig::builder_with_provider(provider.clone())
            .with_protocol_versions(&[&TLS13])?;
        let config = match cert {
            Some(cert) => {
                let verifier = WebPkiClientVerifier::builder_with_provider(
                    Arc::new(anchors([cert])?),
                    provider,
                )
                .build()?;
                config.with_client_cert_verifier(verifier)
            }
            None => config.with_no_client_auth(),
        };
        let mut config = config
            .with_single_cert(vec![CertificateDer::from(decode(&self.cert)?)], self.key()?)?;
        config
            .alpn_protocols
            .push(crate::wire::ARCHIVE_ALPN.to_vec());
        Ok(config)
    }
}

fn anchors<'a>(certs: impl IntoIterator<Item = &'a str>) -> Result<RootCertStore> {
    let mut roots = RootCertStore::empty();
    for cert in certs {
        roots.add(CertificateDer::from(decode(cert)?))?;
    }
    Ok(roots)
}
