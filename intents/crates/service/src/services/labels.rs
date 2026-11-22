//! The entries of a labels list (`DESIGN.md`, 4.5). An organization's list suggests values for an
//! interface's inputs, and no message prints it. A user's book holds the only labels that the
//! user's messages print.

use serde_json::{json, Value};

use sdp_intents_chain::Freshness;
use sdp_intents_client::json::{base58, from_base58};
use sdp_intents_registry_client::{labels_address, organization_address};
use sdp_intents_spec::labels::Labels;
use sdp_intents_spec::Address;

use crate::error::ServiceError;
use crate::Service;

/// `GET /v1/labels/{organization}/{name}`: an organization's list, such as `solana.org/assets`.
pub async fn list(service: &Service, organization: &str, name: &str) -> Result<Value, ServiceError> {
    let owner = organization_address(organization).map_err(refused)?;
    let address = labels_address(&owner, name).map_err(refused)?;

    entries(service, &address).await
}

/// `GET /v1/labels/book/{owner}`: the book of a user, or of a bunker's vault.
pub async fn book(service: &Service, owner: &str) -> Result<Value, ServiceError> {
    let owner = from_base58(owner).ok_or_else(|| ServiceError::invalid_request("the owner is a base58 address"))?;

    entries(service, &labels_address(&owner, "").map_err(refused)?).await
}

/// The list's entries, or none when the registry holds no list there yet.
async fn entries(service: &Service, address: &Address) -> Result<Value, ServiceError> {
    let account = service.chain.accounts(&[*address], Freshness::Live).await?.into_iter().next().flatten();
    let Some(account) = account else { return Ok(json!({ "address": base58(address), "entries": [] })) };
    let labels = Labels::parse(&account.data).map_err(|error| refused(format!("not a labels list: {error}")))?;

    let entries = labels
        .entries
        .iter()
        .map(|entry| {
            let label = entry.label().map_err(|error| refused(error.to_string()))?;
            let kind = labels.kind(entry).map_err(|error| refused(error.to_string()))?;

            Ok(json!({ "address": base58(&entry.address), "label": label, "kind": kind }))
        })
        .collect::<Result<Vec<_>, ServiceError>>()?;

    Ok(json!({ "address": base58(address), "entries": entries }))
}

fn refused(error: impl ToString) -> ServiceError {
    ServiceError::refused("labels", error.to_string())
}
