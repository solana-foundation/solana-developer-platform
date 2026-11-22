use sdp_intents_engine::{squads_message, SquadsMessage, SquadsMessageError};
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

        self.create_encoded(&message.bytes)
    }

    /// `create` for a message that the caller encoded in Squads' compact form, such as one that
    /// loads keys from lookup tables. `instructions` is unused.
    pub fn create_encoded(&self, message: &[u8]) -> Result<Vec<Instruction>, String> {
        let message = borsh_bytes(message).ok_or("the message is too long")?;
        let args = [&[0u8, 0][..], &message, &[0]].concat();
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
        let proposal = proposal_address(self.multisig, self.index)?;
        let approve = approve(self.multisig, self.index, self.proposer)?;
        let message = vault_message(self.instructions, &vault_address(self.multisig)?)?;
        let fixed = [
            readonly(self.multisig),
            writable(&proposal),
            readonly(&transaction_address(self.multisig, self.index)?),
            meta(self.proposer, AccountRole::ReadonlySigner),
        ];
        let execute = instruction(
            "vault_transaction_execute",
            &[],
            fixed.into_iter().chain(execute_accounts(&message)).collect(),
        );

        Ok(vec![approve, execute])
    }
}

/// The compact message of a vault transaction. Every signer must be the vault.
fn vault_message(instructions: &[Instruction], vault: &Address) -> Result<SquadsMessage, String> {
    squads_message(instructions, vault).map_err(|error| {
        match error {
            SquadsMessageError::NotVaultSigner => "a vault transaction can need only the vault's signature",
            SquadsMessageError::TooManyAccounts => "a vault transaction names more than 255 accounts",
            SquadsMessageError::TooManyInstructions => "a vault transaction holds more than 255 instructions",
            SquadsMessageError::DataTooLong => "the instruction data exceeds 65,535 bytes",
        }
        .to_owned()
    })
}

/// Each message account for `vault_transaction_execute`, with the role that the message gives it.
/// The vault signs by its seeds, so the transaction marks it as no signer.
fn execute_accounts(message: &SquadsMessage) -> impl Iterator<Item = AccountMeta> + '_ {
    message
        .keys
        .iter()
        .map(|key| AccountMeta { address: key.address, role: AccountRole::new(key.role.writable(), false) })
}
