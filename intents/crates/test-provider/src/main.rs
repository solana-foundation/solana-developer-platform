//! A local stand-in for a provider that signs its own transactions, such as Plume's mint
//! (`DESIGN.md`, 4.16). It answers a remote call for `vault.requestDeposit` with a whole
//! transaction: it creates a new order account, which it signs for, and moves the owner's asset to
//! its receiving wallet. The signer adds the owner's and the payers' signatures.
//!
//!   sdp-intents-test-provider [rpc]      listens on 127.0.0.1:8792
//!
//! `POST /format` with `{ "version": "legacy" | "0" | "1", "lookupTable": address | null }` sets the
//! version of the next transactions. A v0 transaction names the accounts of the table through it.
//!
//! The order key is new for each transaction, so the provider holds no key between calls. Nothing
//! here holds value on a real cluster.

mod controllers;
mod error;
mod provider;
mod requests;

use provider::Provider;
use std::{net::SocketAddr, process::ExitCode, sync::Arc};
const LISTEN: &str = "127.0.0.1:8792";

#[tokio::main]
async fn main() -> ExitCode {
    let url = std::env::args().nth(1).unwrap_or_else(|| "http://127.0.0.1:8899".to_owned());
    let app = controllers::router(Arc::new(Provider::new(url)));

    let served = async {
        let address: SocketAddr = LISTEN.parse().map_err(|error| format!("{error}"))?;
        let listener = tokio::net::TcpListener::bind(address).await.map_err(|error| error.to_string())?;
        eprintln!("test provider on http://{LISTEN}");

        axum::serve(listener, app).await.map_err(|error| error.to_string())
    };

    match served.await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}
