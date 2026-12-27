//! The addresses teammates on the local network reach this computer at, the best guess first: it goes into
//! invite links.

use std::net::{IpAddr, Ipv4Addr, UdpSocket};

struct Candidate {
    name: String,
    ip: IpAddr,
    /// A tunnel, by what the system says of it.
    tunnel: bool,
    /// Where this computer reaches the internet from.
    outward: bool,
}

/// `https://<address>:<port>` for each address, for a server that listens on all of them. Empty without a
/// network.
pub fn reachable(port: u16) -> Vec<String> {
    let outward = outward();
    let interfaces = if_addrs::get_if_addrs().unwrap_or_default();
    let candidates = interfaces.into_iter().filter(|each| each.oper_status == if_addrs::IfOperStatus::Up);
    let candidates = candidates.map(|each| Candidate {
        ip: each.ip(),
        tunnel: each.is_p2p,
        outward: outward == Some(each.ip()),
        name: each.name,
    });
    order(candidates.collect()).into_iter().map(|ip| url(ip, port)).collect()
}

pub fn url(ip: IpAddr, port: u16) -> String {
    match ip {
        IpAddr::V4(ip) => format!("https://{ip}:{port}"),
        IpAddr::V6(ip) => format!("https://[{ip}]:{port}"),
    }
}

/// The address the system would send from. Nothing is sent: connecting a UDP socket only picks a route, and
/// the target is one kept for documentation.
fn outward() -> Option<IpAddr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    Some(socket.local_addr().ok()?.ip())
}

/// Private IPv4 addresses of real adapters first, then the rest; IPv6 only when there is nothing else.
fn order(mut candidates: Vec<Candidate>) -> Vec<IpAddr> {
    candidates.retain(|each| match each.ip {
        IpAddr::V4(ip) => !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified(),
        IpAddr::V6(ip) => !ip.is_loopback() && !ip.is_unicast_link_local() && !ip.is_unspecified(),
    });
    if candidates.iter().any(|each| each.ip.is_ipv4()) {
        candidates.retain(|each| each.ip.is_ipv4());
    }
    let private = |ip: IpAddr| matches!(ip, IpAddr::V4(ip) if ip.is_private());
    // Stable, so adapters stay in the system's order otherwise.
    candidates.sort_by_key(|each| (is_virtual(each), !private(each.ip), !each.outward));
    let mut found: Vec<IpAddr> = Vec::new();
    for each in candidates {
        if !found.contains(&each.ip) {
            found.push(each.ip);
        }
    }
    found
}

/// Whether the adapter leads somewhere other than the local network, by its name.
fn is_virtual(adapter: &Candidate) -> bool {
    const TUNNELS: [&str; 10] =
        ["tailscale", "zerotier", "wireguard", "openvpn", "vpn", "tun", "tap", "utun", "wg", "hamachi"];
    const MACHINES: [&str; 9] =
        ["vethernet", "virtualbox", "vmware", "vmnet", "docker", "veth", "virbr", "br-", "bridge1"];
    let name = adapter.name.to_lowercase();
    // The short ones are the start of a name: "tun0", but not "Fortune".
    let vpn = |word: &str| if word.len() > 4 || word == "vpn" { name.contains(word) } else { name.starts_with(word) };
    // A virtual switch can also be how this computer is on the network.
    adapter.tunnel
        || TUNNELS.iter().any(|word| vpn(word))
        || !adapter.outward && MACHINES.iter().any(|word| name.contains(word))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ordered(all: &[(&str, &str, bool)]) -> Vec<String> {
        let candidate = |(name, ip, outward): &(&str, &str, bool)| Candidate {
            name: name.to_string(),
            ip: ip.parse().unwrap(),
            tunnel: false,
            outward: *outward,
        };
        order(all.iter().map(candidate).collect()).into_iter().map(|ip| ip.to_string()).collect()
    }

    #[test]
    fn the_real_network_comes_before_virtual_ones() {
        let windows = [
            ("Loopback Pseudo-Interface 1", "127.0.0.1", false),
            ("vEthernet (WSL (Hyper-V firewall))", "172.28.0.1", false),
            ("VirtualBox Host-Only Network", "192.168.56.1", false),
            ("Ethernet 2", "169.254.10.2", false),
            ("Wi-Fi", "192.168.1.20", true),
            ("Wi-Fi", "fe80::1", false),
            ("Tailscale", "100.101.1.2", false),
        ];
        assert_eq!(ordered(&windows), ["192.168.1.20", "172.28.0.1", "192.168.56.1", "100.101.1.2"]);
    }

    #[test]
    fn a_vpn_that_takes_all_traffic_is_no_local_network() {
        let vpn = [("utun4", "10.8.0.2", true), ("en0", "192.168.1.20", false)];
        assert_eq!(ordered(&vpn)[0], "192.168.1.20");
        let company = [("Company VPN", "10.8.0.2", true), ("Ethernet", "10.0.0.7", false)];
        assert_eq!(ordered(&company)[0], "10.0.0.7");
    }

    #[test]
    fn a_virtual_switch_the_computer_is_online_through_counts() {
        let bridged = [("vEthernet (Default Switch)", "172.20.0.1", false), ("vEthernet (LAN)", "192.168.1.20", true)];
        assert_eq!(ordered(&bridged)[0], "192.168.1.20");
    }

    #[test]
    fn ipv6_is_only_for_networks_without_ipv4() {
        assert_eq!(ordered(&[("eth0", "2001:db8::7", false), ("eth0", "10.0.0.7", true)]), ["10.0.0.7"]);
        assert_eq!(ordered(&[("eth0", "2001:db8::7", false)]), ["2001:db8::7"]);
        assert_eq!(url("2001:db8::7".parse().unwrap(), 7443), "https://[2001:db8::7]:7443");
        assert!(ordered(&[("lo", "127.0.0.1", false)]).is_empty());
    }
}
