//! The one way to call a remote recipe's endpoint over HTTP. A document names the endpoint, so the
//! transport treats it as untrusted, and the operator's [`EndpointPolicy`] decides what it may reach.
//!
//! - Under [`EndpointPolicy::Public`], an endpoint is `https` at a host name, and the transport
//!   connects only to the public addresses that the name resolves to. So a rebound name cannot
//!   reach a loopback, private, or link-local address.
//! - Under [`EndpointPolicy::Local`], for a cluster on this machine, an endpoint can be `http` at
//!   any host.
//!
//! Under both, the transport follows no redirect and no proxy, and it reads at most
//! [`MAX_ANSWER_BYTES`] of an answer.

use std::io::Read as _;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::Url;
use serde_json::Value;

use super::CALL_TIMEOUT;
use crate::ClientError;

/// The largest answer that the transport reads. An answer holds instructions or one transaction.
pub const MAX_ANSWER_BYTES: usize = 2 * 1024 * 1024;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_URL_BYTES: usize = 2_048;

/// What an endpoint may be.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EndpointPolicy {
    /// `https` at a host name, connected at its public addresses only.
    Public,
    /// Any `http` or `https` URL, for a cluster whose endpoints run on this machine.
    Local,
}

impl EndpointPolicy {
    /// `Local` when the cluster's RPC is on this machine, and `Public` otherwise. The RPC is the
    /// operator's choice, and a document never sets it.
    pub fn for_cluster(rpc_url: &str) -> Self {
        let local = Url::parse(rpc_url).ok().is_some_and(|url| match host(&url) {
            Some(Host::Name(name)) => name == "localhost",
            Some(Host::Ip(address)) => address.is_loopback(),
            None => false,
        });

        if local {
            Self::Local
        } else {
            Self::Public
        }
    }
}

/// An endpoint that a policy allows. Only [`RemoteEndpoint::parse`] makes one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteEndpoint {
    url: Url,
}

impl RemoteEndpoint {
    pub fn parse(text: &str, policy: EndpointPolicy) -> Result<Self, ClientError> {
        let refused = |reason: &str| ClientError::Remote(format!("the endpoint `{}` {reason}", shortened(text)));

        if text.len() > MAX_URL_BYTES {
            return Err(refused("is too long"));
        }

        let url = Url::parse(text).map_err(|_| refused("is not a URL"))?;

        if !url.username().is_empty() || url.password().is_some() {
            return Err(refused("holds a user name or a password"));
        }

        match (policy, url.scheme(), host(&url)) {
            (EndpointPolicy::Public, "https", Some(Host::Name(_))) => Ok(Self { url }),
            (EndpointPolicy::Public, "https", _) => Err(refused("is not at a host name")),
            (EndpointPolicy::Public, _, _) => Err(refused("is not https")),
            (EndpointPolicy::Local, "http" | "https", Some(_)) => Ok(Self { url }),
            (EndpointPolicy::Local, _, _) => Err(refused("is not an http or https URL")),
        }
    }
}

enum Host<'u> {
    Name(&'u str),
    Ip(IpAddr),
}

/// A URL's host, as a name or as an address. An IPv6 address is in brackets in a URL.
fn host(url: &Url) -> Option<Host<'_>> {
    let text = url.host_str()?;
    let unbracketed = text.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')).unwrap_or(text);

    Some(match unbracketed.parse::<IpAddr>() {
        Ok(address) => Host::Ip(address),
        Err(_) => Host::Name(text),
    })
}

/// What an endpoint answered: its HTTP status and its JSON body.
#[derive(Clone, Debug, PartialEq)]
pub struct RemoteReply {
    pub status: u16,
    pub answer: Value,
}

/// One HTTP client for every remote call of a process.
pub struct RemoteTransport {
    http: reqwest::Client,
    policy: EndpointPolicy,
}

impl RemoteTransport {
    #[allow(clippy::disallowed_methods, reason = "the transport builds the one client, with its limits")]
    pub fn new(policy: EndpointPolicy) -> Result<Self, ClientError> {
        let builder = reqwest::Client::builder()
            .timeout(CALL_TIMEOUT)
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy();
        let builder = match policy {
            EndpointPolicy::Public => builder.https_only(true).dns_resolver(Arc::new(PublicAddresses)),
            EndpointPolicy::Local => builder,
        };
        let http = builder.build().map_err(|error| ClientError::Remote(error.to_string()))?;

        Ok(Self { http, policy })
    }

    pub fn policy(&self) -> EndpointPolicy {
        self.policy
    }

    /// POSTs `body` to `url`, and reads the answer as JSON.
    pub async fn post_json(&self, url: &str, body: &Value) -> Result<RemoteReply, ClientError> {
        let endpoint = RemoteEndpoint::parse(url, self.policy)?;
        let response = self.http.post(endpoint.url).json(body).send().await.map_err(failed)?;
        let status = response.status().as_u16();
        let bytes = read_capped(response).await?;

        Ok(RemoteReply { status, answer: json(&bytes)? })
    }
}

/// The blocking twin of [`RemoteTransport`], for a caller with no runtime, such as the CLI.
pub(crate) struct BlockingTransport {
    http: reqwest::blocking::Client,
    policy: EndpointPolicy,
}

impl BlockingTransport {
    /// The process's one transport for `policy`, which the first call builds.
    pub(crate) fn shared(policy: EndpointPolicy) -> Result<&'static Self, ClientError> {
        static PUBLIC: OnceLock<Result<BlockingTransport, String>> = OnceLock::new();
        static LOCAL: OnceLock<Result<BlockingTransport, String>> = OnceLock::new();

        let shared = match policy {
            EndpointPolicy::Public => &PUBLIC,
            EndpointPolicy::Local => &LOCAL,
        };

        shared.get_or_init(|| Self::new(policy)).as_ref().map_err(|error| ClientError::Remote(error.clone()))
    }

    #[allow(clippy::disallowed_methods, reason = "the transport builds the one client, with its limits")]
    fn new(policy: EndpointPolicy) -> Result<Self, String> {
        let builder = reqwest::blocking::Client::builder()
            .timeout(CALL_TIMEOUT)
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy();
        let builder = match policy {
            EndpointPolicy::Public => builder.https_only(true).dns_resolver(Arc::new(PublicAddresses)),
            EndpointPolicy::Local => builder,
        };

        Ok(Self { http: builder.build().map_err(|error| error.to_string())?, policy })
    }

    pub(crate) fn post_json(&self, url: &str, body: &Value) -> Result<RemoteReply, ClientError> {
        let endpoint = RemoteEndpoint::parse(url, self.policy)?;
        let response = self.http.post(endpoint.url).json(body).send().map_err(failed)?;
        let status = response.status().as_u16();

        if response.content_length().is_some_and(too_large) {
            return Err(answer_too_large());
        }

        let mut bytes = Vec::new();
        response
            .take(limit().saturating_add(1))
            .read_to_end(&mut bytes)
            .map_err(|error| ClientError::Remote(error.to_string()))?;

        if too_large(count(bytes.len())) {
            return Err(answer_too_large());
        }

        Ok(RemoteReply { status, answer: json(&bytes)? })
    }
}

async fn read_capped(mut response: reqwest::Response) -> Result<Vec<u8>, ClientError> {
    if response.content_length().is_some_and(too_large) {
        return Err(answer_too_large());
    }

    let mut bytes = Vec::new();

    while let Some(chunk) = response.chunk().await.map_err(failed)? {
        if too_large(count(bytes.len().saturating_add(chunk.len()))) {
            return Err(answer_too_large());
        }

        bytes.extend_from_slice(&chunk);
    }

    Ok(bytes)
}

fn json(bytes: &[u8]) -> Result<Value, ClientError> {
    serde_json::from_slice(bytes).map_err(|error| ClientError::Remote(format!("the answer is not JSON: {error}")))
}

fn failed(error: reqwest::Error) -> ClientError {
    ClientError::Remote(error.to_string())
}

fn limit() -> u64 {
    count(MAX_ANSWER_BYTES)
}

fn too_large(bytes: u64) -> bool {
    bytes > limit()
}

fn count(bytes: usize) -> u64 {
    u64::try_from(bytes).unwrap_or(u64::MAX)
}

fn answer_too_large() -> ClientError {
    ClientError::Remote(format!("the answer is larger than {MAX_ANSWER_BYTES} bytes"))
}

/// The first 256 characters of a text from an endpoint or a document, for an error message.
pub(crate) fn shortened(text: &str) -> String {
    const SHOWN: usize = 256;

    match text.char_indices().nth(SHOWN) {
        Some((end, _)) => format!("{}…", text.get(..end).unwrap_or_default()),
        None => text.to_owned(),
    }
}

/// Resolves a host name to its public addresses only, so that a name cannot reach this machine or
/// its network.
struct PublicAddresses;

impl Resolve for PublicAddresses {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let host = name.as_str().to_owned();
            let public: Vec<SocketAddr> =
                tokio::net::lookup_host((host.as_str(), 0)).await?.filter(|address| is_public(address.ip())).collect();

            if public.is_empty() {
                return Err(format!("`{host}` resolves to no public address").into());
            }

            let addresses: Addrs = Box::new(public.into_iter());

            Ok(addresses)
        })
    }
}

/// Whether an address is on the public internet: not loopback, private, link-local, shared,
/// documentation, multicast, reserved, or unspecified.
pub fn is_public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => is_public_v4(address),
        IpAddr::V6(address) => match address.to_ipv4_mapped() {
            Some(mapped) => is_public_v4(mapped),
            None => is_public_v6(address),
        },
    }
}

fn is_public_v4(address: Ipv4Addr) -> bool {
    let [first, second, third, _] = address.octets();
    let shared = first == 100 && (64..128).contains(&second);
    let protocol_assignments = first == 192 && second == 0 && third == 0;
    let benchmarking = first == 198 && (18..20).contains(&second);
    let reserved = first >= 240;

    !(address.is_unspecified()
        || address.is_loopback()
        || address.is_private()
        || address.is_link_local()
        || address.is_broadcast()
        || address.is_documentation()
        || address.is_multicast()
        || first == 0
        || shared
        || protocol_assignments
        || benchmarking
        || reserved)
}

fn is_public_v6(address: Ipv6Addr) -> bool {
    let [first, second, ..] = address.segments();
    let unique_local = first & 0xfe00 == 0xfc00;
    let link_local = first & 0xffc0 == 0xfe80;
    let documentation = first == 0x2001 && second == 0x0db8;
    let translated = first == 0x0064 && second == 0xff9b;

    !(address.is_unspecified()
        || address.is_loopback()
        || address.is_multicast()
        || unique_local
        || link_local
        || documentation
        || translated)
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;
    use std::net::TcpListener;

    use super::*;

    #[test]
    fn a_public_endpoint_is_https_at_a_host_name() {
        let parsed = |text: &str| RemoteEndpoint::parse(text, EndpointPolicy::Public).is_ok();

        assert!(parsed("https://quote.example.com/swap"));
        assert!(!parsed("http://quote.example.com/swap"));
        assert!(!parsed("https://127.0.0.1:8791/jupiter"));
        assert!(!parsed("https://[::1]/"));
        assert!(!parsed("https://169.254.169.254/latest"));
        assert!(!parsed("https://user:secret@quote.example.com/"));
        assert!(!parsed("file:///etc/passwd"));
        assert!(!parsed(""));
        assert!(!parsed(&format!("https://quote.example.com/{}", "a".repeat(MAX_URL_BYTES))));
    }

    #[test]
    fn a_local_cluster_allows_its_own_endpoints() {
        assert_eq!(EndpointPolicy::for_cluster("http://127.0.0.1:8899"), EndpointPolicy::Local);
        assert_eq!(EndpointPolicy::for_cluster("http://localhost:8899"), EndpointPolicy::Local);
        assert_eq!(EndpointPolicy::for_cluster("https://api.mainnet-beta.solana.com"), EndpointPolicy::Public);
        assert_eq!(EndpointPolicy::for_cluster("not a url"), EndpointPolicy::Public);
        assert!(RemoteEndpoint::parse("http://127.0.0.1:8791/jupiter", EndpointPolicy::Local).is_ok());
        assert!(RemoteEndpoint::parse("ftp://127.0.0.1/", EndpointPolicy::Local).is_err());
    }

    #[test]
    fn only_public_addresses_are_public() {
        let public = |text: &str| is_public(text.parse().unwrap());

        assert!(public("8.8.8.8"));
        assert!(public("2606:4700:4700::1111"));
        for private in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "255.255.255.255",
            "::1",
            "::",
            "fc00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "64:ff9b::7f00:1",
        ] {
            assert!(!public(private), "{private}");
        }
    }

    /// A one-shot HTTP server on this machine that answers `response` to its first request.
    fn serve_once(response: Vec<u8>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();

        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut request = [0; 4096];
                let _ = std::io::Read::read(&mut stream, &mut request);
                let _ = stream.write_all(&response);
            }
        });

        format!("http://{address}/")
    }

    #[test]
    fn the_transport_does_not_follow_a_redirect() {
        let url =
            serve_once(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/\r\nContent-Length: 2\r\n\r\n{}".to_vec());
        let reply = BlockingTransport::new(EndpointPolicy::Local).unwrap().post_json(&url, &Value::Null).unwrap();

        assert_eq!(reply.status, 302);
    }

    #[test]
    fn the_transport_refuses_an_answer_past_its_limit() {
        let body = vec![b' '; MAX_ANSWER_BYTES.saturating_add(1)];
        let chunked = [&b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"[..], &body].concat();
        let url = serve_once(chunked);
        let refused = BlockingTransport::new(EndpointPolicy::Local).unwrap().post_json(&url, &Value::Null);

        assert!(matches!(refused, Err(ClientError::Remote(message)) if message.contains("larger than")));
    }

    #[test]
    fn the_public_transport_refuses_a_local_endpoint() {
        let url = serve_once(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}".to_vec());
        let refused = BlockingTransport::new(EndpointPolicy::Public).unwrap().post_json(&url, &Value::Null);

        assert!(refused.is_err());
    }

    #[tokio::test]
    async fn the_async_transport_reads_an_answer_and_refuses_a_large_one() {
        let small = serve_once(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}".to_vec());
        let declared = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", MAX_ANSWER_BYTES.saturating_add(1));
        let large = serve_once(declared.into_bytes());
        let transport = RemoteTransport::new(EndpointPolicy::Local).unwrap();

        let reply = transport.post_json(&small, &Value::Null).await.unwrap();
        assert_eq!(reply.answer, serde_json::json!({ "ok": true }));
        assert!(transport.post_json(&large, &Value::Null).await.is_err());
    }
}
