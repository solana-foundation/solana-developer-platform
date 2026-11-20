//! A surfnet's RPC: account reads, the cheatcodes that fund keys and place programs, and the send
//! that measures a transaction's size and compute units.

use crate::text;
use sdp_intents_spec::token::{is_token_account, AMOUNT};
use sdp_intents_spec::Address as SpecAddress;
use serde_json::{json, Value};
use solana_address::Address;
use solana_commitment_config::CommitmentConfig;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_message::{v0, AddressLookupTableAccount, VersionedMessage};
use solana_rpc_client::rpc_client::RpcClient;
use solana_rpc_client_api::config::RpcSimulateTransactionConfig;
use solana_rpc_client_api::request::RpcRequest;
use solana_signer::Signer as _;
use solana_transaction::versioned::VersionedTransaction;
use spr_client::ComputeBudgetConfig;

/// The packet limit of a legacy or v0 transaction.
pub const PACKET_LIMIT: usize = 1_232;
pub const COMPUTE_LIMIT: u32 = 1_400_000;

const LOOKUP_TABLE_PROGRAM: Address = Address::from_str_const("AddressLookupTab1e1111111111111111111111111");

pub struct Rpc {
    client: RpcClient,
}

/// A landed transaction: its size as v0 with a lookup table, the version it went as, and its
/// compute units.
#[derive(Debug)]
pub struct Sent {
    pub v0_size: usize,
    pub sent_as: &'static str,
    pub sent_size: usize,
    pub compute_units: u64,
}

impl Rpc {
    pub fn new(url: &str) -> Self {
        Self { client: RpcClient::new_with_commitment(url.to_owned(), CommitmentConfig::confirmed()) }
    }

    pub fn client(&self) -> &RpcClient {
        &self.client
    }

    pub fn data(&self, address: &Address) -> Result<Vec<u8>, String> {
        self.client.get_account_data(address).map_err(|cause| format!("read {address}: {cause}"))
    }

    pub fn exists(&self, address: &Address) -> Result<bool, String> {
        let account = self.client.get_account_with_commitment(address, self.client.commitment()).map_err(text)?;

        Ok(account.value.is_some())
    }

    /// The amount of a Token account.
    pub fn token_amount(&self, address: &Address) -> Result<u64, String> {
        let account = self.client.get_account(address).map_err(|cause| format!("read {address}: {cause}"))?;

        token_amount(&SpecAddress(account.owner.to_bytes()), &account.data)
            .ok_or_else(|| "not a token account".to_owned())
    }

    fn cheat(&self, method: &'static str, params: Value) -> Result<Value, String> {
        self.client.send(RpcRequest::Custom { method }, params).map_err(|cause| format!("{method}: {cause}"))
    }

    pub fn fund(&self, address: &Address, lamports: u64) -> Result<(), String> {
        self.cheat("surfnet_setAccount", json!([address.to_string(), { "lamports": lamports }])).map(drop)
    }

    /// Sets the amount of `owner`'s associated token account of `mint`, under `token_program`.
    pub fn set_token_amount(
        &self,
        owner: &Address,
        mint: &Address,
        amount: u64,
        token_program: &Address,
    ) -> Result<(), String> {
        let params = json!([owner.to_string(), mint.to_string(), { "amount": amount }, token_program.to_string()]);

        self.cheat("surfnet_setTokenAccount", params).map(drop)
    }

    pub fn write_program(&self, address: &Address, elf: &[u8]) -> Result<(), String> {
        let hex: String = elf.iter().map(|byte| format!("{byte:02x}")).collect();

        self.cheat("surfnet_writeProgram", json!([address.to_string(), hex, 0])).map(drop)
    }

    pub fn set_program_authority(&self, program: &Address, authority: &Address) -> Result<(), String> {
        self.cheat("surfnet_setProgramAuthority", json!([program.to_string(), authority.to_string()])).map(drop)
    }

    /// Places an active lookup table that holds `addresses`: the table's tag, a deactivation slot of
    /// `u64::MAX`, and zeros to 56 bytes, then the addresses.
    pub fn set_lookup_table(&self, table: &Address, addresses: &[Address]) -> Result<(), String> {
        let header = [&[1u8, 0, 0, 0][..], &[0xff; 8], &[0; 44]].concat();
        let data = addresses.iter().fold(header, |data, address| [&data[..], address.as_ref()].concat());
        let hex: String = data.iter().map(|byte| format!("{byte:02x}")).collect();
        let account = json!({ "lamports": 100_000_000u64, "owner": LOOKUP_TABLE_PROGRAM.to_string(), "data": hex });

        self.cheat("surfnet_setAccount", json!([table.to_string(), account])).map(drop)
    }

    /// Sends `instructions` as v0 with a lookup table of every account that is not a signer or a
    /// called program, when that fits a packet. Otherwise it sends them as v1, which has no lookup
    /// tables and allows 4,096 bytes. Each records the v0 size and the compute units.
    pub fn send(&self, instructions: &[Instruction], payer: &Keypair, table: &Address) -> Result<Sent, String> {
        self.send_with(instructions, payer, &[], table)
    }

    /// [`Self::send`], with `others` signing beside the payer.
    pub fn send_with(
        &self,
        instructions: &[Instruction],
        payer: &Keypair,
        others: &[&Keypair],
        table: &Address,
    ) -> Result<Sent, String> {
        let signers: Vec<&Keypair> = std::iter::once(payer).chain(others.iter().copied()).collect();
        let addresses = lookup_addresses(instructions);
        self.set_lookup_table(table, &addresses)?;

        let blockhash = self.client.get_latest_blockhash().map_err(text)?;
        let limit = ComputeBudgetInstruction::set_compute_unit_limit(COMPUTE_LIMIT);
        let with_limit: Vec<Instruction> = std::iter::once(limit).chain(instructions.iter().cloned()).collect();
        let lookup = AddressLookupTableAccount { key: *table, addresses };
        let v0 = v0::Message::try_compile(&payer.pubkey(), &with_limit, &[lookup], blockhash).map_err(text)?;
        let v0 = VersionedTransaction::try_new(VersionedMessage::V0(v0), &signers).map_err(text)?;
        let v0_size = serialized_size(&v0)?;

        let (transaction, sent_as) = match v0_size <= PACKET_LIMIT {
            true => (v0, "v0"),
            false => {
                let budget = ComputeBudgetConfig::new(COMPUTE_LIMIT);
                let message =
                    spr_client::compile_message(&payer.pubkey(), instructions, blockhash, budget).map_err(text)?;

                (spr_client::sign_transaction(message, &dyn_signers(&signers)).map_err(text)?, "v1")
            }
        };
        let sent_size = serialized_size(&transaction)?;
        let compute_units = self.simulate(&transaction)?;

        self.client.send_and_confirm_transaction(&transaction).map_err(|cause| format!("send: {cause}"))?;

        Ok(Sent { v0_size, sent_as, sent_size, compute_units })
    }

    /// The compute units of `transaction`, which must succeed.
    pub fn simulate(&self, transaction: &VersionedTransaction) -> Result<u64, String> {
        let config = RpcSimulateTransactionConfig { sig_verify: true, ..RpcSimulateTransactionConfig::default() };
        let simulated = self.client.simulate_transaction_with_config(transaction, config).map_err(text)?.value;

        match simulated.err {
            None => simulated.units_consumed.ok_or_else(|| "no compute units".to_owned()),
            Some(error) => Err(format!("{error:?}\n{}", simulated.logs.unwrap_or_default().join("\n"))),
        }
    }

    /// The error of `instructions` in simulation, when they fail.
    pub fn simulate_failure(&self, instructions: &[Instruction], payer: &Keypair) -> Result<Option<String>, String> {
        self.simulate_failure_with(instructions, payer, &[])
    }

    /// [`Self::simulate_failure`], with `others` signing beside the payer.
    pub fn simulate_failure_with(
        &self,
        instructions: &[Instruction],
        payer: &Keypair,
        others: &[&Keypair],
    ) -> Result<Option<String>, String> {
        let signers: Vec<&Keypair> = std::iter::once(payer).chain(others.iter().copied()).collect();
        let blockhash = self.client.get_latest_blockhash().map_err(text)?;
        let message = spr_client::compile_message(
            &payer.pubkey(),
            instructions,
            blockhash,
            ComputeBudgetConfig::new(COMPUTE_LIMIT),
        )
        .map_err(text)?;
        let transaction = spr_client::sign_transaction(message, &dyn_signers(&signers)).map_err(text)?;

        Ok(self.simulate(&transaction).err())
    }
}

/// The amount of a token account of either token program, or `None` for any other account.
pub(crate) fn token_amount(owner: &SpecAddress, data: &[u8]) -> Option<u64> {
    if !is_token_account(owner, data) {
        return None;
    }

    data.get(AMOUNT).and_then(|bytes| bytes.first_chunk::<8>()).map(|amount| u64::from_le_bytes(*amount))
}

fn dyn_signers<'a>(signers: &[&'a Keypair]) -> Vec<&'a dyn solana_signer::Signer> {
    signers.iter().copied().map(|signer| -> &'a dyn solana_signer::Signer { signer }).collect()
}

/// Every account of `instructions` that may go in a lookup table: not a signer, and not a program
/// that an instruction of the transaction calls.
fn lookup_addresses(instructions: &[Instruction]) -> Vec<Address> {
    let called: Vec<Address> = instructions.iter().map(|instruction| instruction.program_id).collect();
    let mut addresses: Vec<Address> = instructions
        .iter()
        .flat_map(|instruction| &instruction.accounts)
        .filter(|meta| !meta.is_signer && !called.contains(&meta.pubkey))
        .map(|meta| meta.pubkey)
        .collect();
    addresses.sort_unstable();
    addresses.dedup();

    addresses
}

/// A v0 transaction prefixes its signatures with their count. A v1 transaction writes them after
/// the message, with no count. Each message serializes with its version prefix.
fn serialized_size(transaction: &VersionedTransaction) -> Result<usize, String> {
    let signatures = transaction.signatures.len().checked_mul(64).ok_or("overflow")?;
    let count_prefix = usize::from(!matches!(transaction.message, VersionedMessage::V1(_)));

    [signatures, count_prefix, transaction.message.serialize().len()]
        .into_iter()
        .try_fold(0usize, |sum, part| sum.checked_add(part))
        .ok_or_else(|| "overflow".to_owned())
}
