use anyhow::Result;
use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use std::{
    collections::BTreeMap,
    net::{IpAddr, SocketAddr},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

// Each resolved device can advertise both Wi-Fi and Ethernet addresses.
pub type Discovered = Arc<Mutex<BTreeMap<String, Vec<SocketAddr>>>>;
pub const MAX_ADDRESSES_PER_DEVICE: usize = 8;

const SERVICE: &str = "_listcove._tcp.local.";
// Discovery carries only public identity and port. Its output can propose an address;
// TLS always checks the independently paired certificate before exchanging content.
pub fn start(
    id: &str,
    bind: SocketAddr,
    stop: Arc<AtomicBool>,
    table: Discovered,
) -> Result<ServiceDaemon> {
    let daemon = ServiceDaemon::new()?;
    let result = (|| -> Result<_> {
        let host = format!(
            "lc-{}.local.",
            id[..16].replace('_', "-").to_ascii_lowercase()
        );
        let info = ServiceInfo::new(SERVICE, id, &host, "", bind.port(), &[("id", id)][..])?
            .enable_addr_auto();
        daemon.register(info)?;
        Ok(daemon.browse(SERVICE)?)
    })();
    let receiver = match result {
        Ok(receiver) => receiver,
        Err(error) => {
            let _ = daemon.shutdown();
            return Err(error);
        }
    };
    let local_id = id.to_owned();
    thread::spawn(move || {
        while !stop.load(Ordering::Acquire) {
            if let Ok(event) = receiver.recv_timeout(Duration::from_millis(500)) {
                match event {
                    ServiceEvent::ServiceResolved(info) => {
                        let Some(id) = info.get_property_val_str("id") else {
                            continue;
                        };
                        if id == local_id || id.len() != 43 || info.get_port() == 0 {
                            continue;
                        }
                        let mut addresses: Vec<_> = info
                            .get_addresses()
                            .iter()
                            .filter(|ip| ip.is_ipv4() && !ip.is_loopback())
                            .map(|ip| SocketAddr::new(*ip, info.get_port()))
                            .collect();
                        addresses.sort_unstable();
                        addresses.truncate(MAX_ADDRESSES_PER_DEVICE);
                        let mut table = table.lock().unwrap();
                        if !addresses.is_empty() && (table.len() < 128 || table.contains_key(id)) {
                            table.insert(id.to_owned(), addresses);
                        }
                    }
                    ServiceEvent::ServiceRemoved(_, name) => {
                        if let Some((id, _)) = name.split_once('.') {
                            table
                                .lock()
                                .unwrap()
                                .retain(|key, _| !key.eq_ignore_ascii_case(id));
                        }
                    }
                    _ => (),
                }
            }
        }
    });
    Ok(daemon)
}

pub fn advertised_address(bind: SocketAddr) -> SocketAddr {
    if !bind.ip().is_unspecified() {
        return bind;
    }
    // UDP connect selects a source interface without sending a packet.
    let ip = std::net::UdpSocket::bind("0.0.0.0:0")
        .ok()
        .and_then(|s| {
            s.connect("224.0.0.251:5353").ok()?;
            s.local_addr().ok().map(|a| a.ip())
        })
        .unwrap_or(IpAddr::from([127, 0, 0, 1]));
    SocketAddr::new(ip, bind.port())
}
