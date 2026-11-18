//! What a bunker owner reads from the chain alone: the user tree, from the program's `register`
//! calls, and the owner's notes, from the recovery records of its private spends. The shared PDA
//! is an account of every private spend, and only the program spends its notes, so those spends
//! also publish every nullifier of the owner's notes.

use std::collections::HashSet;

use sdp_intents_bunker_text::RecentSlot;
use serde_json::{json, Value};
use solana_address::Address;
use solana_rpc_client::rpc_client::GetConfirmedSignaturesForAddress2Config;
use solana_rpc_client_api::request::RpcRequest;
use spr_client::{ProgramAccountsFilter, SolanaRpc};
use spr_interface::instruction::instruction_data::transact::TransactIxData;
use spr_interface::state::discriminator::SPL_ASSET_REGISTRY;
use spr_interface::state::SplAssetRegistry;
use spr_interface::PROGRAM_ID_PUBKEY;
use spr_transaction::Mint;

use super::notes::{recover, BunkerNote, Records, RECOVERY_FIELDS};
use super::owner::BunkerOwner;
use super::program::{discriminator, shared_owner, users};
use crate::program::PROGRAM;
use crate::Rpc;

const PAGE: usize = 1_000;
const PROOF_LEN: usize = 256;

/// The user tree's leaves, in the order that `register` appended them.
pub fn registered_leaves(rpc: &Rpc) -> Result<Vec<[u8; 32]>, String> {
    let register = discriminator("register");
    let calls = program_calls(rpc, &users())?;

    Ok(calls
        .iter()
        .filter_map(|data| data.strip_prefix(register.as_slice()))
        .filter_map(|args| args.first_chunk::<32>().copied())
        .collect())
}

/// A private spend of the program: its spend data and its recovery records.
pub struct PrivateCall {
    pub output_hashes: Vec<[u8; 32]>,
    pub nullifiers: Vec<[u8; 32]>,
    pub records: Records,
}

/// Every private spend of the program, oldest first.
pub fn private_calls(rpc: &Rpc) -> Result<Vec<PrivateCall>, String> {
    let shield = discriminator("shield_private");
    let transfer = discriminator("transfer_private");
    let execute = discriminator("execute_private");

    program_calls(rpc, &shared_owner())?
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
        let records = private.get(PROOF_LEN.saturating_add(32)..).ok_or("the private argument is too short")?;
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
    let calls = private_calls(rpc)?;
    let spent: HashSet<[u8; 32]> = calls.iter().flat_map(|call| call.nullifiers.iter().copied()).collect();
    let mut notes = Vec::new();

    for call in &calls {
        notes.extend(recover(owner, &call.output_hashes, &call.records, mints, tree_id)?);
    }

    notes.into_iter().try_fold(Vec::new(), |mut unspent, note| {
        if !spent.contains(&note.nullifier(owner)?) {
            unspent.push(note);
        }

        Ok(unspent)
    })
}

/// The data of each top-level instruction of the program in the landed transactions that name
/// `address`, oldest first.
fn program_calls(rpc: &Rpc, address: &Address) -> Result<Vec<Vec<u8>>, String> {
    let mut signatures = Vec::new();
    let mut before = None;

    loop {
        let config = GetConfirmedSignaturesForAddress2Config {
            before,
            limit: Some(PAGE),
            commitment: Some(rpc.client().commitment()),
            ..GetConfirmedSignaturesForAddress2Config::default()
        };
        let page = rpc.client().get_signatures_for_address_with_config(address, config).map_err(text)?;
        let full = page.len() == PAGE;
        before = page.last().map(|status| status.signature.parse()).transpose().map_err(text)?;
        signatures.extend(page.into_iter().filter(|status| status.err.is_none()).map(|status| status.signature));

        if !full {
            break;
        }
    }

    signatures.iter().rev().try_fold(Vec::new(), |mut calls, signature| {
        calls.extend(transaction_calls(rpc, signature)?);
        Ok(calls)
    })
}

fn transaction_calls(rpc: &Rpc, signature: &str) -> Result<Vec<Vec<u8>>, String> {
    let config = json!({ "encoding": "json", "maxSupportedTransactionVersion": 1, "commitment": "confirmed" });
    let transaction: Value = rpc.client().send(RpcRequest::GetTransaction, json!([signature, config])).map_err(text)?;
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

fn text(cause: impl core::fmt::Display) -> String {
    cause.to_string()
}

/// The newest slot that the SlotHashes sysvar holds, which a private spend's text names.
pub fn recent_slot(rpc: &Rpc) -> Result<RecentSlot, String> {
    let data = rpc.data(&Address::from_str_const("SysvarS1otHashes111111111111111111111111111"))?;

    RecentSlot::newest(&data).ok_or_else(|| "the SlotHashes sysvar holds no slot".to_owned())
}
