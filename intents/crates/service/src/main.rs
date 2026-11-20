//! `sdp-intents-service --rpc <url>`: serves the API on `--listen`.

use std::net::SocketAddr;
use std::num::NonZeroU64;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use clap::Parser;

use sdp_intents_chain::{CacheLimits, CachedRpc, ChainConfig, SimulateIn};
use sdp_intents_client::remote::{EndpointPolicy, RemoteTransport};
use sdp_intents_service::private_bunker::PrivateBunker;
use sdp_intents_service::{router, FoundWitnesses, Metrics, RegistryListing, Service};

#[derive(Parser)]
#[command(name = "sdp-intents-service", about = "The SDP intents planner behind an HTTP API")]
struct Args {
    #[arg(long, default_value = "http://127.0.0.1:8899")]
    rpc: String,

    /// The websocket of the RPC. The default is the RPC's host at the next port, as a validator
    /// serves it.
    #[arg(long)]
    ws: Option<String>,

    #[arg(long, default_value = "127.0.0.1:8787")]
    listen: SocketAddr,

    /// How long the cache serves an account that no subscription covers.
    #[arg(long, default_value_t = 400)]
    max_age_ms: u64,

    /// Simulates with `simulateTransaction` on the RPC, in place of LiteSVM in this process.
    #[arg(long)]
    simulate_on_rpc: bool,

    /// Honors `x-sdp-tamper: 1`, which the playground uses to show `verify_intent` refusing a plan.
    #[arg(long)]
    allow_tamper: bool,

    /// Enables the local-kora relay. Requests select it through execution.
    #[arg(long)]
    bunker_kora: Option<String>,

    /// The exact local relay quote in base units. The vault pays operation rent separately.
    #[arg(long, default_value = "5000")]
    bunker_relay_fee: NonZeroU64,

    /// Fee asset: the system-program address for SOL, otherwise an SPL token mint.
    #[arg(long, default_value = "11111111111111111111111111111111")]
    bunker_relay_mint: String,

    /// A Privacy Rings prover, which `/v1/intents/prover` forwards to for a caller that does not
    /// prove in its own host.
    #[arg(long)]
    prover: Option<String>,

    /// A Privacy Rings indexer. With it and `--prover`, the service builds a bunker owner's private
    /// spends (`/v1/bunker/private/*`).
    #[arg(long)]
    ring_indexer: Option<String>,

    /// The pool tree that new notes go into. The default is the tree of the Privacy Rings localnet
    /// snapshot.
    #[arg(long, default_value = "777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor")]
    ring_tree: String,

    /// The cluster that the ring program's texts name, as its build names it.
    #[arg(long, default_value = "mainnet")]
    cluster: String,

    /// What a remote recipe's endpoint may be: `public`, https at a public host, or `local`, any
    /// http URL. The default is `local` for an RPC on this machine and `public` otherwise.
    #[arg(long, value_parser = endpoint_policy)]
    endpoints: Option<EndpointPolicy>,
}

fn endpoint_policy(text: &str) -> Result<EndpointPolicy, String> {
    match text {
        "public" => Ok(EndpointPolicy::Public),
        "local" => Ok(EndpointPolicy::Local),
        _ => Err("`public` or `local`".to_owned()),
    }
}

fn private_bunker(args: &Args) -> Result<Option<PrivateBunker>, String> {
    let (Some(indexer), Some(prover)) = (&args.ring_indexer, &args.prover) else { return Ok(None) };
    let tree = args.ring_tree.parse().map_err(|_| format!("`{}` is not an address", args.ring_tree))?;

    Ok(Some(PrivateBunker::new(args.rpc.clone(), indexer.clone(), prover.clone(), tree, args.cluster.clone())))
}

#[tokio::main]
async fn main() -> ExitCode {
    match run(Args::parse()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}

async fn bunker_relay(args: &Args) -> Result<Option<sdp_intents_service::kora::KoraRelay>, String> {
    match &args.bunker_kora {
        None => Ok(None),
        Some(endpoint) => {
            if !args.listen.ip().is_loopback() {
                return Err("the local bunker relay must listen on loopback".to_owned());
            }
            let mint = sdp_intents_client::json::from_base58(&args.bunker_relay_mint)
                .ok_or("the relay mint is not an address")?;
            Ok(Some(
                sdp_intents_service::kora::KoraRelay::connect(
                    endpoint,
                    std::env::var("INTENTS_KORA_API_KEY").ok(),
                    mint,
                    args.bunker_relay_fee,
                )
                .await
                .map_err(|error| error.message)?,
            ))
        }
    }
}

async fn run(args: Args) -> Result<(), String> {
    let bunker_relay = bunker_relay(&args).await?;
    let ws = args.ws.clone().map_or_else(|| websocket_url(&args.rpc), Ok)?;
    let simulate_in = if args.simulate_on_rpc { SimulateIn::Rpc } else { SimulateIn::Process };
    let config =
        ChainConfig { max_age: Duration::from_millis(args.max_age_ms), simulate_in, limits: CacheLimits::DEFAULT };
    let followed = CachedRpc::connect(&args.rpc, &ws, config);
    let endpoints = args.endpoints.unwrap_or_else(|| EndpointPolicy::for_cluster(&args.rpc));
    let service = Service {
        chain: followed.chain,
        allow_tamper: args.allow_tamper,
        metrics: Metrics::default(),
        prover: args.prover.as_deref().map(sdp_intents_service::prover::Prover::new).transpose()?,
        private_bunker: private_bunker(&args)?,
        bunker_relay,
        found_witnesses: FoundWitnesses::default(),
        registry: RegistryListing::default(),
        remote: RemoteTransport::new(endpoints).map_err(|error| error.to_string())?,
    };

    let service = Arc::new(service);
    let starting = Arc::clone(&service);
    let follower = followed.follower;
    tokio::spawn(async move {
        sdp_intents_service::warm::keep_warm(follower, starting.chain.clone(), &starting.registry).await;
    });

    let listener = tokio::net::TcpListener::bind(args.listen)
        .await
        .map_err(|error| format!("cannot listen on {}: {error}", args.listen))?;
    eprintln!(
        "sdp-intents-service on http://{} over {} and {ws}, simulating in {simulate_in:?}, with {endpoints:?} endpoints",
        args.listen, args.rpc
    );

    axum::serve(listener, router(service))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .map_err(|error| error.to_string())
}

/// `http://host:8899` becomes `ws://host:8900`, and `https` becomes `wss`.
fn websocket_url(rpc: &str) -> Result<String, String> {
    let (scheme, rest) = rpc.split_once("://").ok_or_else(|| format!("`{rpc}` is not a URL"))?;
    let scheme = if scheme == "https" { "wss" } else { "ws" };
    let (host, path) = rest.split_once('/').map_or((rest, ""), |(host, path)| (host, path));

    let host = match host.rsplit_once(':') {
        Some((name, port)) => {
            let port: u16 = port.parse().map_err(|_| format!("`{rpc}` has no valid port"))?;
            format!("{name}:{}", port.checked_add(1).ok_or_else(|| format!("`{rpc}` has the last port"))?)
        }
        None => host.to_owned(),
    };

    Ok(format!("{scheme}://{host}/{path}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_websocket_is_at_the_next_port() {
        assert_eq!(websocket_url("http://127.0.0.1:8899").unwrap(), "ws://127.0.0.1:8900/");
        assert_eq!(websocket_url("https://rpc.example.com/key").unwrap(), "wss://rpc.example.com/key");
    }
}
