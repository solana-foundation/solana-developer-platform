//! The wallet signs with local keys, so only this machine may reach it. [`LoopbackAddr`] refuses a
//! listen address that another machine can reach, and [`refuse_foreign_host`] refuses a request
//! whose `Host` names anything but a loopback name. A page on another site can make a browser send
//! a request to a loopback port through DNS rebinding, but the browser then sends that site's name
//! as the `Host`.

use core::fmt;
use core::str::FromStr;
use std::net::SocketAddr;

use axum::extract::Request;
use axum::http::{header, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

/// A socket address on the loopback interface. `from_str` is its one constructor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LoopbackAddr(SocketAddr);

impl LoopbackAddr {
    pub fn socket_addr(self) -> SocketAddr {
        self.0
    }
}

impl FromStr for LoopbackAddr {
    type Err = String;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let address: SocketAddr = text.parse().map_err(|_| format!("`{text}` is not a socket address"))?;

        match address.ip().is_loopback() {
            true => Ok(Self(address)),
            false => Err(format!("`{text}` is not a loopback address, and the wallet listens on loopback only")),
        }
    }
}

impl fmt::Display for LoopbackAddr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// Refuses a request whose `Host` header names no loopback host, with any port.
pub async fn refuse_foreign_host(request: Request, next: Next) -> Response {
    let host = request.headers().get(header::HOST).and_then(|host| host.to_str().ok());

    match host.is_some_and(is_loopback_host) {
        true => next.run(request).await,
        false => (StatusCode::FORBIDDEN, "the wallet answers loopback hosts only").into_response(),
    }
}

fn is_loopback_host(host: &str) -> bool {
    let name = match host.strip_prefix('[') {
        Some(bracketed) => bracketed.split_once(']').map_or(bracketed, |(name, _)| name),
        None => host.rsplit_once(':').map_or(host, |(name, _)| name),
    };

    matches!(name, "localhost" | "127.0.0.1" | "::1")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listens_on_loopback_only() {
        assert!(LoopbackAddr::from_str("127.0.0.1:8794").is_ok());
        assert!(LoopbackAddr::from_str("[::1]:8794").is_ok());
        assert!(LoopbackAddr::from_str("0.0.0.0:8794").is_err());
        assert!(LoopbackAddr::from_str("192.168.1.2:8794").is_err());
    }

    /// A rebound name reaches the port, but its `Host` still names the other site (F51).
    #[test]
    fn answers_loopback_hosts_only() {
        ["localhost:5178", "127.0.0.1:8794", "[::1]:8794", "localhost"]
            .iter()
            .for_each(|host| assert!(is_loopback_host(host), "{host}"));
        ["evil.example:8794", "127.0.0.1.evil.example", "localhost.evil.example:80", "[::2]:8794", ""]
            .iter()
            .for_each(|host| assert!(!is_loopback_host(host), "{host}"));
    }
}
