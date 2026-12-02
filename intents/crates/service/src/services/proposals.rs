//! The witness of a Squads vote, read from the stored transaction (`DESIGN.md`, 4.7.1). A proposal
//! through the registry stores a check before the intent's instructions, and the first check holds
//! the stated intent. The service reads that intent back, so a vote needs no witness from its
//! caller. A transaction that holds no check needs the caller's witness.
//!
//! Anyone can propose a transaction with a check, so a found witness is only a candidate. The
//! planner checks that it builds the stored instructions, and the service keeps it only after a
//! plan accepts it. A read costs one `getMultipleAccounts` for the transaction, one for its lookup
//! tables when its message loads keys from them, and at most one for the stated intent's documents
//! and organizations. A kept witness costs no call.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Value};

use sdp_intents_chain::{CachedRpc, Freshness};
use sdp_intents_client::json::{base58, from_base58};
use sdp_intents_compiler::{decompile_intent, IdRange, IntentDocumentBytes, Organizations};
use sdp_intents_engine::LookupTable;
use sdp_intents_spec::wire::{DocumentIdV1, DocumentKind};
use sdp_intents_spec::{Address, Intent};
use sdp_intents_squads::NoStoredIntent;

use crate::error::ServiceError;
use crate::registry::VersionChoice;
use crate::Service;

/// The implementations whose intent output is a Squads v4 vault transaction.
const SQUADS_VOTES: [&str; 2] = ["solana.org/squads.v4.approve", "solana.org/squads.v4.execute"];
/// The witnesses that the service keeps. It forgets them all when it holds more.
const MAX_KEPT: usize = 4096;

/// The witnesses that plans accepted, by the stored transaction's account. The transaction that
/// created an account never changes, so an entry never goes stale.
#[derive(Default)]
pub struct FoundWitnesses {
    by_account: Mutex<HashMap<Address, Value>>,
}

/// A witness that the service found for one intent, and the stored transaction's account.
pub struct FoundWitness {
    pub account: Address,
    pub witness: Value,
}

impl FoundWitnesses {
    fn get(&self, account: &Address) -> Option<Value> {
        self.by_account.lock().ok()?.get(account).cloned()
    }

    /// Keeps each found witness of a plan that accepted them.
    pub fn keep(&self, found: &[Option<FoundWitness>]) {
        let Ok(mut by_account) = self.by_account.lock() else { return };

        for found in found.iter().flatten() {
            if by_account.len() >= MAX_KEPT {
                by_account.clear();
            }

            by_account.insert(found.account, found.witness.clone());
        }
    }
}

/// The vault transaction that a Squads vote names.
struct StoredTransaction {
    account: Address,
    multisig: Address,
    index: u64,
    vault: Address,
}

impl StoredTransaction {
    /// `None` for an intent that is no Squads vote, or that names no multisig and index.
    fn of(intent: &Value) -> Option<Self> {
        let implementation = IdRange::parse(intent.get("implementation")?.as_str()?).ok()?;

        if !SQUADS_VOTES.contains(&implementation.id.to_string().as_str()) {
            return None;
        }

        let multisig = from_base58(intent.pointer("/inputs/multisig")?.as_str()?)?;
        let index = match intent.pointer("/inputs/transactionIndex")? {
            Value::String(text) => text.parse().ok()?,
            other @ (Value::Null | Value::Bool(_) | Value::Number(_) | Value::Array(_) | Value::Object(_)) => {
                other.as_u64()?
            }
        };

        Some(Self {
            account: sdp_intents_squads::transaction_address(&multisig, index).ok()?,
            multisig,
            index,
            vault: sdp_intents_squads::vault_address(&multisig).ok()?,
        })
    }

    fn needs_witness(&self, reason: &str) -> ServiceError {
        ServiceError::refused(
            "needsWitness",
            format!(
                "the service cannot find the intent of transaction {} of {}: {reason}. Send the intent that \
                 builds its instructions in the intent's `witnesses`, with the multisig's vault as `rentPayer`.",
                self.index,
                base58(&self.multisig),
            ),
        )
    }
}

/// Puts a found witness in each Squads vote of `request` that has no `witnesses`. Answers the
/// witness that it put in each intent, in the order of the intents.
pub async fn add_found_witnesses(
    service: &Service,
    request: &mut Value,
) -> Result<Vec<Option<FoundWitness>>, ServiceError> {
    let intents = request.get_mut("intents").and_then(Value::as_array_mut).map(Vec::as_mut_slice).unwrap_or_default();
    let mut found = Vec::with_capacity(intents.len());

    for intent in intents.iter_mut() {
        let given = intent.get("witnesses").and_then(Value::as_array).is_some_and(|witnesses| !witnesses.is_empty());
        let stored = StoredTransaction::of(intent).filter(|_| !given);
        let Some(stored) = stored else {
            found.push(None);
            continue;
        };

        let witness = match service.found_witnesses.get(&stored.account) {
            Some(witness) => witness,
            None => proposed_witness(&service.chain, &stored).await?,
        };

        if let Some(intent) = intent.as_object_mut() {
            intent.insert("witnesses".to_owned(), json!([witness]));
        }

        found.push(Some(FoundWitness { account: stored.account, witness }));
    }

    Ok(found)
}

/// The intent that the stored transaction's first check holds. Squads never changes a vault
/// transaction after it creates it, so any cached copy of the account serves.
async fn proposed_witness(chain: &CachedRpc, stored: &StoredTransaction) -> Result<Value, ServiceError> {
    let account = chain.accounts(&[stored.account], Freshness::Published).await?.into_iter().next().flatten();
    let account = account.ok_or_else(|| stored.needs_witness("the cluster holds no such transaction"))?;
    let no_intent = |reason| {
        stored.needs_witness(match reason {
            NoStoredIntent::NotVaultTransaction => "the account is not a Squads vault transaction",
            NoStoredIntent::MissingTable => "a lookup table that it loads keys from lacks a key",
            NoStoredIntent::Unchecked => "no intent proposed it",
            NoStoredIntent::BadCheck => "its check does not parse",
        })
    };
    let addresses = sdp_intents_squads::stored_tables(&account.data).map_err(no_intent)?;
    let fetched = crate::planning::lookup_tables(chain, &addresses).await?;
    let tables: Vec<LookupTable<'_>> =
        fetched.iter().map(|table| LookupTable { address: table.address, addresses: &table.addresses }).collect();
    let stated = sdp_intents_squads::stored_intent(&account.data, &tables).map_err(no_intent)?;

    witness_json(chain, &stated, &stored.vault).await
}

/// The stated intent as a witness, with its documents and organizations read in one call.
async fn witness_json(chain: &CachedRpc, stated: &[u8], rent_payer: &Address) -> Result<Value, ServiceError> {
    let intent = Intent::parse(stated).map_err(ServiceError::bad_document)?;
    let interface = version_choice(DocumentKind::Interface, intent.interface());
    let implementation = version_choice(DocumentKind::Implementation, intent.implementation());
    let interface_publisher = intent.interface().publisher;
    let implementation_publisher = intent.implementation().publisher;
    let publishers = match interface_publisher == implementation_publisher {
        true => vec![interface_publisher],
        false => vec![interface_publisher, implementation_publisher],
    };

    let reads: Vec<Address> =
        [interface.address()?, implementation.address()?].into_iter().chain(publishers.clone()).collect();

    let mut accounts = chain.accounts(&reads, Freshness::Published).await?.into_iter();
    let interface = interface.document(accounts.next().flatten())?;
    let implementation = implementation.document(accounts.next().flatten())?;
    let organizations: Organizations = publishers
        .into_iter()
        .zip(accounts)
        .filter_map(|(publisher, account)| Some((publisher, crate::resources::organization_name(&account?.data)?)))
        .collect();

    let documents = IntentDocumentBytes { interface: &interface, implementation: &implementation };
    let mut witness = decompile_intent(stated, documents, &organizations).map_err(ServiceError::bad_document)?;

    if let Some(witness) = witness.as_object_mut() {
        witness.insert("rentPayer".to_owned(), Value::from(base58(rent_payer)));
    }

    Ok(witness)
}

fn version_choice(kind: DocumentKind, id: &DocumentIdV1) -> VersionChoice {
    VersionChoice { kind, organization: id.publisher, name_hash: id.name_hash, version: id.version }
}

#[cfg(test)]
mod tests {
    use sdp_intents_compiler::Catalog;

    use super::*;

    const DEFINITIONS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../definitions/solana.org");
    const SOLANA_ORG: Address = Address([7; 32]);

    fn multisig_text() -> String {
        bs58::encode([2; 32]).into_string()
    }

    fn catalog() -> Catalog {
        let read = |path: &str| std::fs::read_to_string(format!("{DEFINITIONS}/{path}.json")).unwrap();
        let mut catalog = Catalog::default().with_publisher("solana.org", SOLANA_ORG);
        catalog.compile_interface(&read("interfaces/token/transfer")).unwrap();
        catalog.compile_interface(&read("interfaces/multisig/propose")).unwrap();
        catalog.compile_implementation(&read("implementations/system/token/transfer")).unwrap();
        catalog.compile_implementation(&read("implementations/squads/v4/propose")).unwrap();

        catalog
    }

    fn transfer() -> Value {
        json!({
            "interface": "solana.org/token.transfer@1.0.0",
            "implementation": "solana.org/system.token.transfer@1.0.0",
            "inputs": {
                "from": bs58::encode([3; 32]).into_string(),
                "to": bs58::encode([4; 32]).into_string(),
                "mint": "11111111111111111111111111111111",
                "amount": "100000000",
                "memo": null,
            },
            "options": {},
        })
    }

    fn intent_text(intent: &Value) -> String {
        let mut text = intent.clone();
        text["spec"] = Value::from("sdp-intents@1.0");
        text["kind"] = Value::from("intent");

        text.to_string()
    }

    #[test]
    fn a_vote_names_its_stored_transaction() {
        let vote = json!({
            "implementation": "solana.org/squads.v4.approve@^1",
            "inputs": { "multisig": multisig_text(), "transactionIndex": "7", "member": multisig_text() },
        });
        let found = StoredTransaction::of(&vote).unwrap();

        assert_eq!(found.index, 7);
        assert_eq!(found.account, sdp_intents_squads::transaction_address(&Address([2; 32]), 7).unwrap());
        assert_eq!(found.vault, sdp_intents_squads::vault_address(&Address([2; 32])).unwrap());

        let proposal = json!({ "implementation": "solana.org/squads.v4.propose@^1", "inputs": vote["inputs"] });
        assert!(StoredTransaction::of(&proposal).is_none());
    }

    #[test]
    fn the_stated_intent_decompiles_to_the_witness_that_compiles_to_it() {
        let catalog = catalog();
        let compiled = catalog.compile_intent(&intent_text(&transfer())).unwrap();
        let documents = IntentDocumentBytes {
            interface: &compiled.interface.bytes,
            implementation: &compiled.implementation.bytes,
        };
        let organizations = Organizations::from([(SOLANA_ORG, "solana.org".to_owned())]);
        let witness = decompile_intent(&compiled.bytes, documents, &organizations).unwrap();

        assert_eq!(witness, transfer());
    }
}
