//! What a bunker owner reads from the chain alone: the user tree, from the program's `register`
//! calls, and the owner's notes, from the recovery records of its private spends. The shared PDA
//! is an account of every private spend, and only the program spends its notes, so those spends
//! also publish every nullifier of the owner's notes.
//!
//! Anyone can add to those histories for one fee per transaction, so every read has a
//! [`HistoryLimit`]. A [`ProgramHistories`] keeps what it read, and each later read asks only for
//! the transactions since. A read past its limit fails, and never answers a partial tree or a
//! partial set of notes. The histories are read at `confirmed`.

use std::collections::HashSet;
use std::sync::{Mutex, PoisonError};

use sdp_intents_bunker_text::RecentSlot;
use sdp_intents_registry_client::instruction_discriminator;
use serde_json::{json, Value};
use solana_address::Address;
use solana_rpc_client::rpc_client::{GetConfirmedSignaturesForAddress2Config, RpcClient};
use solana_rpc_client_api::request::RpcRequest;
use solana_signature::Signature;
use spr_client::{ProgramAccountsFilter, SolanaRpc};
use spr_interface::instruction::instruction_data::transact::TransactIxData;
use spr_interface::state::discriminator::SPL_ASSET_REGISTRY;
use spr_interface::state::SplAssetRegistry;
use spr_interface::PROGRAM_ID_PUBKEY;
use spr_transaction::Mint;

use super::notes::{recover, BunkerNote, Records, RECOVERY_FIELDS};
use super::owner::BunkerOwner;
use super::program::{shared_owner, users, SLOT_HASHES};
use super::spend::RECORDS_AT;
use crate::program::PROGRAM;
use crate::text;
use crate::Rpc;

const PAGE: usize = 1_000;

/// How much new history one read takes in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HistoryLimit {
    /// The `getSignaturesForAddress` calls, of 1,000 signatures each.
    pub pages: u8,
    /// The `getTransaction` calls, one for each new successful transaction.
    pub reads: u16,
}

/// What a read of the whole history may take in, for a caller that keeps nothing.
pub const WHOLE_HISTORY: HistoryLimit = HistoryLimit { pages: 10, reads: 10_000 };

/// The program's calls in the transactions that name one address, oldest first, and the newest
/// transaction read.
#[derive(Default)]
pub struct CallHistory {
    newest: Option<Signature>,
    calls: Vec<Vec<u8>>,
}

impl CallHistory {
    /// Reads the transactions that name `address` since the newest one that this history holds.
    /// Past `limit`, it keeps what it read and fails, and the next read goes on from there.
    pub fn update(&mut self, rpc: &RpcClient, address: &Address, limit: HistoryLimit) -> Result<&[Vec<u8>], String> {
        let new = self.new_signatures(rpc, address, limit)?;
        let reads = usize::from(limit.reads);

        for signature in new.iter().take(reads) {
            self.calls.extend(transaction_calls(rpc, &signature.to_string())?);
            self.newest = Some(*signature);
        }

        if new.len() > reads {
            return Err(format!(
                "{} new transactions name {address}, and one read takes in {reads}: ask again",
                new.len()
            ));
        }

        Ok(&self.calls)
    }

    /// The successful transactions after `newest`, oldest first.
    fn new_signatures(
        &self,
        rpc: &RpcClient,
        address: &Address,
        limit: HistoryLimit,
    ) -> Result<Vec<Signature>, String> {
        let mut newest_first: Vec<Signature> = Vec::new();
        let mut before = None;

        for _ in 0..limit.pages {
            let config = GetConfirmedSignaturesForAddress2Config {
                before,
                until: self.newest,
                limit: Some(PAGE),
                commitment: Some(rpc.commitment()),
            };
            let page = rpc.get_signatures_for_address_with_config(address, config).map_err(text)?;
            let full = page.len() == PAGE;
            before = page.last().map(|status| status.signature.parse()).transpose().map_err(text)?;
            let succeeded = page.into_iter().filter(|status| status.err.is_none());
            newest_first.extend(
                succeeded
                    .map(|status| status.signature.parse::<Signature>())
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(text)?,
            );

            if !full {
                newest_first.reverse();

                return Ok(newest_first);
            }
        }

        Err(format!("more than {} pages of transactions name {address}", limit.pages))
    }
}

/// The histories of `users()` and `shared_owner()`, which a service keeps across requests.
#[derive(Default)]
pub struct ProgramHistories {
    users: Mutex<CallHistory>,
    shared_owner: Mutex<CallHistory>,
}

impl ProgramHistories {
    /// The user tree's leaves, in the order that `register` appended them.
    pub fn registered_leaves(&self, rpc: &Rpc, limit: HistoryLimit) -> Result<Vec<[u8; 32]>, String> {
        let mut history = self.users.lock().unwrap_or_else(PoisonError::into_inner);

        Ok(leaves_in(history.update(rpc.client(), &users(), limit)?))
    }

    /// The owner's unspent notes of `mints`, in tree `tree_id`.
    pub fn unspent_notes(
        &self,
        rpc: &Rpc,
        owner: &BunkerOwner,
        mints: &[Mint],
        tree_id: u16,
        limit: HistoryLimit,
    ) -> Result<Vec<BunkerNote>, String> {
        let mut history = self.shared_owner.lock().unwrap_or_else(PoisonError::into_inner);

        unspent_in(&private_calls_in(history.update(rpc.client(), &shared_owner(), limit)?)?, owner, mints, tree_id)
    }
}

/// The user tree's leaves, in the order that `register` appended them.
pub fn registered_leaves(rpc: &Rpc) -> Result<Vec<[u8; 32]>, String> {
    ProgramHistories::default().registered_leaves(rpc, WHOLE_HISTORY)
}

fn leaves_in(calls: &[Vec<u8>]) -> Vec<[u8; 32]> {
    let register = instruction_discriminator("register");

    calls
        .iter()
        .filter_map(|data| data.strip_prefix(register.as_slice()))
        .filter_map(|args| args.first_chunk::<32>().copied())
        .collect()
}

/// A private spend of the program: its spend data and its recovery records.
pub struct PrivateCall {
    pub output_hashes: Vec<[u8; 32]>,
    pub nullifiers: Vec<[u8; 32]>,
    pub records: Records,
}

/// Every private spend of the program, oldest first.
pub fn private_calls(rpc: &Rpc) -> Result<Vec<PrivateCall>, String> {
    private_calls_in(CallHistory::default().update(rpc.client(), &shared_owner(), WHOLE_HISTORY)?)
}

fn private_calls_in(calls: &[Vec<u8>]) -> Result<Vec<PrivateCall>, String> {
    let shield = instruction_discriminator("shield_private");
    let transfer = instruction_discriminator("transfer_private");
    let execute = instruction_discriminator("execute_private");

    calls
        .iter()
        .filter_map(|data| {
            let (name, args) = data.split_first_chunk::<8>()?;
            let skip = match *name {
                name if name == shield || name == transfer => 0,
                name if name == execute => 1,
                _ => return None,
            };

            Some(PrivateCall::read(args.get(skip..)?, name == &execute))
        })
        .collect()
}

impl PrivateCall {
    /// `args` start at the spend. An `execute_private` passes the inner intent's check between the
    /// spend and the proof.
    fn read(args: &[u8], has_check: bool) -> Result<Self, String> {
        let (spend, rest) = vec_arg(args)?;
        let rest = match has_check {
            true => vec_arg(rest)?.1,
            false => rest,
        };
        let (private, _) = vec_arg(rest)?;

        let spend = TransactIxData::deserialize(spend).map_err(text)?;
        let records = private.get(RECORDS_AT..).ok_or("the private argument is too short")?;
        let (records, []) = records.as_chunks::<32>() else { return Err("the records are not whole".to_owned()) };
        let records: &[[u8; 32]; RECOVERY_FIELDS] = records.try_into().map_err(text)?;

        Ok(Self {
            output_hashes: spend.outputs.iter().map(|output| output.utxo_hash).collect(),
            nullifiers: spend.inputs.iter().map(|input| input.nullifier_hash).collect(),
            records: *records,
        })
    }
}

/// Every mint that the pool registered, as candidates for the owner's notes. A recovered note counts
/// only when its whole hash matches, so an entry that does not parse is left out, not refused. A
/// spend reads each mint's asset id on its own.
pub fn pool_mints(rpc: &SolanaRpc) -> Result<Vec<Mint>, String> {
    let filter = ProgramAccountsFilter::new(SplAssetRegistry::SIZE).with_memcmp(0, [SPL_ASSET_REGISTRY]);
    let accounts = rpc.get_program_accounts_filtered(PROGRAM_ID_PUBKEY, &filter).map_err(text)?;

    Ok(accounts
        .iter()
        .filter(|(_, account)| account.owner == PROGRAM_ID_PUBKEY)
        .filter_map(|(_, account)| SplAssetRegistry::from_account_bytes(&account.data).ok())
        .map(|registration| Mint::new(registration.mint, registration.asset_id))
        .collect())
}

/// The owner's unspent notes of `mints`, in tree `tree_id`.
pub fn unspent_notes(rpc: &Rpc, owner: &BunkerOwner, mints: &[Mint], tree_id: u16) -> Result<Vec<BunkerNote>, String> {
    unspent_in(&private_calls(rpc)?, owner, mints, tree_id)
}

fn unspent_in(
    calls: &[PrivateCall],
    owner: &BunkerOwner,
    mints: &[Mint],
    tree_id: u16,
) -> Result<Vec<BunkerNote>, String> {
    let spent: HashSet<[u8; 32]> = calls.iter().flat_map(|call| call.nullifiers.iter().copied()).collect();
    let mut notes = Vec::new();

    for call in calls {
        notes.extend(recover(owner, &call.output_hashes, &call.records, mints, tree_id)?);
    }

    notes.into_iter().try_fold(Vec::new(), |mut unspent, note| {
        if !spent.contains(&note.nullifier(owner)?) {
            unspent.push(note);
        }

        Ok(unspent)
    })
}

fn transaction_calls(rpc: &RpcClient, signature: &str) -> Result<Vec<Vec<u8>>, String> {
    let config = json!({ "encoding": "json", "maxSupportedTransactionVersion": 1, "commitment": "confirmed" });
    let transaction: Value = rpc.send(RpcRequest::GetTransaction, json!([signature, config])).map_err(text)?;
    let message = transaction.get("transaction").and_then(|transaction| transaction.get("message"));
    let field = |name: &str| message.and_then(|message| message.get(name)).and_then(Value::as_array);
    let keys = field("accountKeys").ok_or("the transaction has no account keys")?;
    let program = PROGRAM.to_string();

    field("instructions")
        .ok_or("the transaction has no instructions")?
        .iter()
        .filter(|instruction| {
            let index = instruction.get("programIdIndex").and_then(Value::as_u64);
            let index = index.and_then(|index| usize::try_from(index).ok());
            index.and_then(|index| keys.get(index)).and_then(Value::as_str) == Some(program.as_str())
        })
        .map(|instruction| {
            let data = instruction.get("data").and_then(Value::as_str).ok_or("an instruction has no data")?;
            bs58::decode(data).into_vec().map_err(text)
        })
        .collect()
}

/// A `Vec<u8>` argument, as a `u32` length and its bytes, and the bytes after it.
fn vec_arg(bytes: &[u8]) -> Result<(&[u8], &[u8]), String> {
    let (len, rest) = bytes.split_first_chunk::<4>().ok_or("an argument has no length")?;
    let len = usize::try_from(u32::from_le_bytes(*len)).map_err(text)?;

    rest.split_at_checked(len).ok_or_else(|| "an argument is past the data".to_owned())
}

/// The newest slot that the SlotHashes sysvar holds, which a private spend's text names.
pub fn recent_slot(rpc: &Rpc) -> Result<RecentSlot, String> {
    let data = rpc.data(&SLOT_HASHES)?;

    RecentSlot::newest(&data).ok_or_else(|| "the SlotHashes sysvar holds no slot".to_owned())
}

#[cfg(test)]
mod tests {
    use solana_rpc_client::mock_sender::MocksMap;

    use super::*;

    const LIMIT: HistoryLimit = HistoryLimit { pages: 2, reads: 3 };

    fn signature(seed: u8) -> String {
        Signature::from([seed; 64]).to_string()
    }

    /// One page of successful transactions, newest first.
    fn page(seeds: &[u8]) -> Value {
        json!(seeds.iter().rev().map(|seed| json!({ "signature": signature(*seed), "slot": seed, "err": null, "memo": null, "blockTime": null, "confirmationStatus": "confirmed" })).collect::<Vec<_>>())
    }

    /// A transaction with one call of the program, whose data is `[seed]`.
    fn call(seed: u8) -> Value {
        let data = bs58::encode([seed]).into_string();

        json!({ "transaction": { "message": { "accountKeys": [PROGRAM.to_string()], "instructions": [{ "programIdIndex": 0, "data": data }] } } })
    }

    fn rpc(answers: Vec<(RpcRequest, Value)>) -> RpcClient {
        RpcClient::new_mock_with_mocks_map("fails", answers.into_iter().collect::<MocksMap>())
    }

    /// A read past its limit keeps what it read and fails. The next read goes on from there, and
    /// reads only the transactions that the first one left.
    #[test]
    fn a_history_reads_each_transaction_once_and_at_most_its_limit_at_a_time() {
        let address = Address::new_from_array([1; 32]);
        let mut history = CallHistory::default();
        let first = rpc([(RpcRequest::GetSignaturesForAddress, page(&[1, 2, 3, 4, 5]))]
            .into_iter()
            .chain((1..=3).map(|seed| (RpcRequest::GetTransaction, call(seed))))
            .collect());

        assert!(history.update(&first, &address, LIMIT).unwrap_err().contains("ask again"));
        assert_eq!(history.calls, [[1], [2], [3]]);

        let second = rpc([(RpcRequest::GetSignaturesForAddress, page(&[4, 5]))]
            .into_iter()
            .chain((4..=5).map(|seed| (RpcRequest::GetTransaction, call(seed))))
            .collect());

        assert_eq!(history.update(&second, &address, LIMIT).unwrap(), [[1], [2], [3], [4], [5]]);
        assert_eq!(history.newest.map(|newest| newest.to_string()), Some(signature(5)));
    }

    /// A history longer than the page limit fails, and reads no transaction.
    #[test]
    fn a_history_past_its_page_limit_fails() {
        let full: Vec<u8> = (0..=255).cycle().take(PAGE).collect();
        let mut history = CallHistory::default();
        let rpc = rpc(vec![(RpcRequest::GetSignaturesForAddress, page(&full)); 3]);

        let refused = history.update(&rpc, &Address::new_from_array([1; 32]), LIMIT);

        assert!(refused.unwrap_err().contains("more than 2 pages"));
        assert!(history.calls.is_empty());
    }
}
