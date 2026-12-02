use sdp_intents_engine::{squads_message, MessageKey, SquadsMessage, SquadsMessageError};
use sdp_intents_planner::{AccountMeta, Instruction};
use sdp_intents_registry_client::borsh_bytes;
use sdp_intents_spec::{AccountRole, Address};

use crate::instructions::{instruction, meta, readonly, writable};
use crate::{approve, proposal_address, transaction_address, vault_address, SYSTEM_PROGRAM};
/// A vault transaction that runs `instructions` with the vault as their signer.
pub struct VaultTransaction<'v> {
    pub multisig: &'v Address,
    pub index: u64,
    pub proposer: &'v Address,
    pub instructions: &'v [Instruction],
}

impl VaultTransaction<'_> {
    /// Creates the vault transaction and its proposal. The proposer pays their rent.
    pub fn create(&self) -> Result<Vec<Instruction>, String> {
        let message = vault_message(self.instructions, &vault_address(self.multisig)?)?;

        self.create_encoded(&message.bytes, 0)
    }

    /// `create` for a message that the caller encoded in Squads' compact form, such as one that
    /// loads keys from lookup tables or names `ephemeral_signers` ephemeral signers. `instructions`
    /// is unused.
    pub fn create_encoded(&self, message: &[u8], ephemeral_signers: u8) -> Result<Vec<Instruction>, String> {
        let message = borsh_bytes(message).ok_or("the message is too long")?;
        let args = [&[0u8, ephemeral_signers][..], &message, &[0]].concat();
        let create = instruction(
            "vault_transaction_create",
            &args,
            vec![
                writable(self.multisig),
                writable(&transaction_address(self.multisig, self.index)?),
                meta(self.proposer, AccountRole::ReadonlySigner),
                meta(self.proposer, AccountRole::WritableSigner),
                readonly(&SYSTEM_PROGRAM),
            ],
        );

        let proposal = instruction(
            "proposal_create",
            &[&self.index.to_le_bytes()[..], &[0]].concat(),
            vec![
                readonly(self.multisig),
                writable(&proposal_address(self.multisig, self.index)?),
                meta(self.proposer, AccountRole::ReadonlySigner),
                meta(self.proposer, AccountRole::WritableSigner),
                readonly(&SYSTEM_PROGRAM),
            ],
        );

        Ok(vec![create, proposal])
    }

    /// Approves the proposal and executes the vault transaction. The proposer must meet the
    /// threshold alone.
    pub fn approve_and_execute(&self) -> Result<Vec<Instruction>, String> {
        let approve = approve(self.multisig, self.index, self.proposer)?;
        let message = vault_message(self.instructions, &vault_address(self.multisig)?)?;

        Ok(vec![approve, execute(self.multisig, self.index, self.proposer, &message.keys)?])
    }
}

/// `vault_transaction_execute` by `member` of the transaction at `index`, whose stored message
/// loads no keys from tables and holds `keys`.
pub fn execute(multisig: &Address, index: u64, member: &Address, keys: &[MessageKey]) -> Result<Instruction, String> {
    let fixed = [
        readonly(multisig),
        writable(&proposal_address(multisig, index)?),
        readonly(&transaction_address(multisig, index)?),
        meta(member, AccountRole::ReadonlySigner),
    ];

    Ok(instruction("vault_transaction_execute", &[], fixed.into_iter().chain(execute_accounts(keys)).collect()))
}

/// The compact message of a vault transaction. Every signer must be the vault.
fn vault_message(instructions: &[Instruction], vault: &Address) -> Result<SquadsMessage, String> {
    squads_message(instructions, &[*vault]).map_err(|error| {
        match error {
            SquadsMessageError::NotMultisigSigner => "a vault transaction can need only the vault's signature",
            SquadsMessageError::TooManyAccounts => "a vault transaction names more than 255 accounts",
            SquadsMessageError::TooManyInstructions => "a vault transaction holds more than 255 instructions",
            SquadsMessageError::DataTooLong => "the instruction data exceeds 65,535 bytes",
            SquadsMessageError::UnusedTable => "a lookup table loads no key of the vault transaction",
        }
        .to_owned()
    })
}

/// Each message account for `vault_transaction_execute`, with the role that the message gives it.
/// The vault and the ephemeral signers sign by their seeds, so the transaction marks no signer.
fn execute_accounts(keys: &[MessageKey]) -> impl Iterator<Item = AccountMeta> + '_ {
    keys.iter().map(|key| AccountMeta { address: key.address, role: AccountRole::new(key.role.writable(), false) })
}
