//! The Squads v4 instructions that SDP sends: a multisig, a vault transaction and its proposal, a
//! vote, and an execution. `apply --squads` publishes definitions through them, and the tests of
//! `solana.org/squads.v4.approve` set up a multisig with them.
//! Squads is an Anchor program, so each instruction is its Anchor discriminator, then the arguments
//! in borsh. A vault transaction holds its instructions in Squads' compact message
//! (`sdp_intents_engine::squads_message`).

use sdp_intents_engine::{squads_message, SquadsMessage, SquadsMessageError};
use sdp_intents_planner::{AccountMeta, Instruction};
use sdp_intents_registry_client::{borsh_bytes, instruction_discriminator};
use sdp_intents_spec::{AccountRole, Address};

/// `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`.
pub const SQUADS_PROGRAM: Address = Address([
    6, 129, 196, 206, 71, 226, 35, 104, 184, 177, 85, 94, 200, 135, 175, 9, 46, 252, 126, 251, 182, 108, 163, 245, 47,
    191, 104, 212, 172, 156, 183, 168,
]);
const SYSTEM_PROGRAM: Address = Address([0; 32]);
/// A member who can initiate, vote, and execute.
pub const ALL_PERMISSIONS: u8 = 0b111;
/// A member who can only vote.
pub const VOTE: u8 = 0b010;
/// A member who can only execute.
pub const EXECUTE: u8 = 0b100;
/// A member who can only propose.
pub const INITIATE: u8 = 0b001;
/// The multisig account holds its last transaction index after the discriminator, the create key,
/// the config authority, the threshold, and the time lock.
const TRANSACTION_INDEX_OFFSET: usize = 8 + 32 + 32 + 2 + 4;
/// The program config holds its treasury after the discriminator, the authority, and the fee.
const TREASURY_OFFSET: usize = 8 + 32 + 8;

pub fn vault_address(multisig: &Address) -> Result<Address, String> {
    find(&[b"multisig", &multisig.0, b"vault", &[0]])
}

pub fn multisig_address(create_key: &Address) -> Result<Address, String> {
    find(&[b"multisig", b"multisig", &create_key.0])
}

pub fn program_config_address() -> Result<Address, String> {
    find(&[b"multisig", b"program_config"])
}

pub fn transaction_address(multisig: &Address, index: u64) -> Result<Address, String> {
    find(&[b"multisig", &multisig.0, b"transaction", &index.to_le_bytes()])
}

pub fn proposal_address(multisig: &Address, index: u64) -> Result<Address, String> {
    find(&[b"multisig", &multisig.0, b"transaction", &index.to_le_bytes(), b"proposal"])
}

/// The multisig's last transaction index. The next vault transaction takes the index after it.
pub fn transaction_index(multisig_data: &[u8]) -> Result<u64, String> {
    let bytes = multisig_data.get(TRANSACTION_INDEX_OFFSET..).and_then(|rest| rest.first_chunk::<8>());

    bytes.map(|bytes| u64::from_le_bytes(*bytes)).ok_or_else(|| "the account is not a Squads multisig".into())
}

pub fn treasury(program_config_data: &[u8]) -> Result<Address, String> {
    let bytes = program_config_data.get(TREASURY_OFFSET..).and_then(|rest| rest.first_chunk::<32>());

    bytes.map(|bytes| Address(*bytes)).ok_or_else(|| "the account is not the Squads program config".into())
}

/// A member's key and permissions.
pub struct Member {
    pub key: Address,
    pub permissions: u8,
}

/// A multisig of `members` with no config authority and no time lock. `create_key` signs, and seeds
/// the multisig's address. The first member pays its rent.
pub fn create_multisig(
    members: &[Member],
    threshold: u16,
    create_key: &Address,
    treasury: &Address,
) -> Result<Instruction, String> {
    let creator = members.first().ok_or("a multisig needs a member")?.key;
    let count = u32::try_from(members.len()).map_err(|_| "too many members".to_owned())?;
    let entries: Vec<u8> =
        members.iter().flat_map(|member| [&member.key.0[..], &[member.permissions]].concat()).collect();
    let args =
        [&[0][..], &threshold.to_le_bytes(), &count.to_le_bytes(), &entries, &0u32.to_le_bytes(), &[0], &[0]].concat();
    let accounts = vec![
        readonly(&program_config_address()?),
        writable(treasury),
        writable(&multisig_address(create_key)?),
        meta(create_key, AccountRole::ReadonlySigner),
        meta(&creator, AccountRole::WritableSigner),
        readonly(&SYSTEM_PROGRAM),
    ];

    Ok(instruction("multisig_create_v2", &args, accounts))
}

/// A vote for the proposal of the multisig's transaction at `index`.
pub fn approve(multisig: &Address, index: u64, member: &Address) -> Result<Instruction, String> {
    let accounts = vec![
        readonly(multisig),
        meta(member, AccountRole::WritableSigner),
        writable(&proposal_address(multisig, index)?),
    ];

    Ok(instruction("proposal_approve", &[0], accounts))
}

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

fn instruction(name: &str, args: &[u8], accounts: Vec<AccountMeta>) -> Instruction {
    Instruction { program: SQUADS_PROGRAM, accounts, data: [&instruction_discriminator(name)[..], args].concat() }
}

fn find(seeds: &[&[u8]]) -> Result<Address, String> {
    sdp_intents_registry_client::find_program_address(seeds, &SQUADS_PROGRAM).map_err(|error| error.to_string())
}

fn meta(address: &Address, role: AccountRole) -> AccountMeta {
    AccountMeta { address: *address, role }
}

fn readonly(address: &Address) -> AccountMeta {
    meta(address, AccountRole::Readonly)
}

fn writable(address: &Address) -> AccountMeta {
    meta(address, AccountRole::Writable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_constant_is_squads() {
        assert_eq!(bs58::encode(SQUADS_PROGRAM.0).into_string(), "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");
    }
}
