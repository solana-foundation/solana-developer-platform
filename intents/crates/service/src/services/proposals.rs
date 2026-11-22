//! The witness of a Squads vote, found from the transaction that proposed the stored transaction
//! (`DESIGN.md`, 4.7). A proposal through the registry holds the propose intent in its
//! `verify_intent` or in a bunker's check, and the propose intent states the stored transaction's
//! intent. The service reads that intent back, so a vote needs no witness from its caller.
//!
//! Anyone can send a transaction that names the account, so a found witness is only a candidate.
//! The planner checks that it builds the stored instructions, and the service keeps it only after
//! a plan accepts it. A search costs one `getSignaturesForAddress`, one `getTransaction` for each
//! transaction that it reads, and at most one `getMultipleAccounts` for the stated intent's
//! documents and organizations. A kept witness costs no call.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Value};

use sdp_intents_chain::{CachedRpc, Freshness, SearchLimit};
use sdp_intents_client::json::{base58, from_base58};
use sdp_intents_client::landed::{called_intents, ProgramCall};
use sdp_intents_client::message::read_transaction;
use sdp_intents_compiler::{decompile_intent, IdRange, IntentDocumentBytes, Organizations};
use sdp_intents_spec::wire::{DocumentIdV1, DocumentKind};
use sdp_intents_spec::{Address, Intent};

use crate::error::ServiceError;
use crate::registry::VersionChoice;
use crate::Service;

/// The implementations whose intent output is a Squads v4 vault transaction.
const SQUADS_VOTES: [&str; 2] = ["solana.org/squads.v4.approve", "solana.org/squads.v4.execute"];
/// The witnesses that the service keeps. It forgets them all when it holds more.
const MAX_KEPT: usize = 4096;
/// The oldest 4 transactions of the account that a search reads, in order, until one proposes it,
/// from at most 2 pages of its history. A transaction that names the account before its proposal
/// moves the proposal back.
const HISTORY: SearchLimit = SearchLimit { pages: 2, signatures: 4 };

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

/// Reads the oldest transactions of the stored transaction's account until one proposes it. Anyone
/// can name the account in a transaction, so the search reads at most [`HISTORY`], and a longer
/// history needs the caller's witness.
async fn proposed_witness(chain: &CachedRpc, stored: &StoredTransaction) -> Result<Value, ServiceError> {
    let found = chain.oldest_signatures(&stored.account, HISTORY).await?;

    if !found.complete {
        return Err(stored.needs_witness("its history is longer than the service reads"));
    }

    if found.signatures.is_empty() {
        return Err(stored.needs_witness("the cluster holds no transaction that names it"));
    }

    for signature in &found.signatures {
        let wire = chain.landed_transaction(signature).await?;

        if let Some(stated) = wire.as_deref().and_then(|wire| stated_intent(wire, stored)) {
            return witness_json(chain, &stated, &stored.vault).await;
        }
    }

    Err(stored.needs_witness("no intent proposed it"))
}

/// The intent that the proposal in `wire` states for `stored`, when `wire` holds one.
fn stated_intent(wire: &[u8], stored: &StoredTransaction) -> Option<Vec<u8>> {
    let message = read_transaction(wire).ok()?.message;
    let keys = message.solana().static_account_keys();

    for instruction in message.solana().instructions() {
        let program = keys.get(usize::from(instruction.program_id_index))?;
        if program.to_bytes() != sdp_intents_client::bunker::BUNKER_PROGRAM.0 {
            continue;
        }

        let accounts = instruction
            .accounts
            .iter()
            .map(|index| keys.get(usize::from(*index)).map(|address| Address(address.to_bytes())))
            .collect::<Option<Vec<_>>>()?;
        let invocation = sdp_intents_client::bunker::compact_invocation(&instruction.data, &accounts).ok().flatten();
        if let Some(invocation) = invocation {
            let inputs = (0..invocation.num_inputs().ok()?)
                .map(|index| invocation.input(index))
                .collect::<Result<Vec<_>, _>>()
                .ok()?;

            if let Some(stated) = proposed_inputs(&inputs, stored) {
                return Some(stated.to_vec());
            }
        }
    }

    let calls: Vec<ProgramCall<'_>> = message
        .solana()
        .instructions()
        .iter()
        .filter_map(|instruction| {
            let program = keys.get(usize::from(instruction.program_id_index))?;

            Some(ProgramCall { program: Address(program.to_bytes()), data: &instruction.data })
        })
        .collect();

    called_intents(&calls).into_iter().find_map(|intent| proposed_in(intent, stored)).map(<[u8]>::to_vec)
}

/// The stated intent of `intent` when it proposes `stored`: it has an input that is the multisig,
/// one that is the index, and one that is an intent document.
fn proposed_in<'a>(intent: &'a [u8], stored: &StoredTransaction) -> Option<&'a [u8]> {
    let intent = Intent::parse(intent).ok()?;
    let count = u8::try_from(intent.inputs().ok()?.len()).ok()?;
    let inputs: Vec<&[u8]> = (0..count).map(|index| intent.input(index)).collect::<Result<_, _>>().ok()?;

    proposed_inputs(&inputs, stored)
}

fn proposed_inputs<'a>(inputs: &[&'a [u8]], stored: &StoredTransaction) -> Option<&'a [u8]> {
    let names_multisig = inputs.contains(&&stored.multisig.0[..]);
    let names_index = inputs.contains(&&stored.index.to_le_bytes()[..]);

    (names_multisig && names_index).then(|| inputs.iter().find_map(|input| stated_document(input))).flatten()
}

/// The document of a stated intent input, which is a borsh `Vec<u8>` of an intent.
fn stated_document(input: &[u8]) -> Option<&[u8]> {
    let (len, document) = input.split_first_chunk::<4>()?;
    let whole = usize::try_from(u32::from_le_bytes(*len)).ok()? == document.len();

    (whole && Intent::parse(document).is_ok()).then_some(document)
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

    fn stored() -> StoredTransaction {
        StoredTransaction { account: Address([1; 32]), multisig: Address([2; 32]), index: 7, vault: Address([3; 32]) }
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
    fn a_proposal_of_the_transaction_states_its_intent() {
        let catalog = catalog();
        let proposal = json!({
            "interface": "solana.org/multisig.propose@^1",
            "implementation": "solana.org/squads.v4.propose@^1",
            "inputs": { "member": multisig_text(), "multisig": multisig_text(), "transactionIndex": "7", "transaction": transfer() },
        });
        let proposed = catalog.compile_intent(&intent_text(&proposal)).unwrap().bytes;
        let transfer = catalog.compile_intent(&intent_text(&transfer())).unwrap();

        assert_eq!(proposed_in(&proposed, &stored()), Some(&transfer.bytes[..]));
        assert_eq!(proposed_in(&proposed, &StoredTransaction { index: 8, ..stored() }), None);
        assert_eq!(proposed_in(&transfer.bytes, &stored()), None);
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

    #[test]
    fn a_stated_document_is_a_whole_intent() {
        let document = catalog().compile_intent(&intent_text(&transfer())).unwrap().bytes;
        let input = [&u32::try_from(document.len()).unwrap().to_le_bytes()[..], &document].concat();

        assert_eq!(stated_document(&input), Some(&document[..]));
        assert_eq!(stated_document(&input[..input.len() - 1]), None);
        assert_eq!(stated_document(&[0, 0, 0, 0]), None);
    }
}
