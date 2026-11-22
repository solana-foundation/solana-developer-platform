use sdp_intents_planner::{AccountMeta, Instruction};
use sdp_intents_registry_client::instruction_discriminator;
use sdp_intents_spec::{AccountRole, Address};

use crate::{multisig_address, program_config_address, proposal_address, SQUADS_PROGRAM, SYSTEM_PROGRAM};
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

pub(crate) fn instruction(name: &str, args: &[u8], accounts: Vec<AccountMeta>) -> Instruction {
    Instruction { program: SQUADS_PROGRAM, accounts, data: [&instruction_discriminator(name)[..], args].concat() }
}

pub(crate) fn meta(address: &Address, role: AccountRole) -> AccountMeta {
    AccountMeta { address: *address, role }
}

pub(crate) fn readonly(address: &Address) -> AccountMeta {
    meta(address, AccountRole::Readonly)
}

pub(crate) fn writable(address: &Address) -> AccountMeta {
    meta(address, AccountRole::Writable)
}
