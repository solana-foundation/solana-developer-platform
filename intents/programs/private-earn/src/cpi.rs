use alloc::vec::Vec;

use anchor_lang::prelude::*;
use pinocchio::cpi::{invoke_signed_with_slice, Seed, Signer};
use pinocchio::instruction::{InstructionAccount, InstructionView};

/// Calls `program` with `accounts` in their order and roles, and signs for the PDA of each seed
/// list in `signers`.
pub(crate) fn invoke_signed(
    program: &Address,
    accounts: &[AccountView],
    data: &[u8],
    signers: &[&[&[u8]]],
) -> Result<()> {
    let pdas = signers.iter().map(|seeds| create_program_address(seeds, &crate::ID)).collect::<Result<Vec<_>>>()?;
    let metas: Vec<InstructionAccount<'_>> = accounts
        .iter()
        .map(|view| {
            let is_signer = view.is_signer() || pdas.contains(view.address());

            InstructionAccount::new(view.address(), view.is_writable(), is_signer)
        })
        .collect();
    let instruction = InstructionView { program_id: program, accounts: &metas, data };
    let seeds: Vec<Vec<Seed<'_>>> =
        signers.iter().map(|seeds| seeds.iter().map(|seed| Seed::from(*seed)).collect()).collect();
    let signers: Vec<Signer<'_, '_>> = seeds.iter().map(|seeds| Signer::from(seeds.as_slice())).collect();

    invoke_signed_with_slice(&instruction, accounts, &signers)
}
