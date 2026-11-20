use anchor_lang::prelude::*;
use sdp_intents_spec::labels::{HEADER_LEN, LABELS_SEED};

use crate::error::RegistryError;
use crate::state::labels;

/// The list is the PDA of `owner` and the name's hash. A user's book has the user as `owner` and the
/// hash of the empty name. An organization's list has the organization account as `owner`.
#[derive(Accounts)]
// Anchor's exit hook binds the argument and does not read it. The underscore keeps that from a
// warning.
#[instruction(_args: ChangeLabelsArgs)]
pub struct AddLabels {
    #[account(mut)]
    pub payer: Signer,
    pub authority: Signer,
    pub owner: UncheckedAccount,
    /// Created here when it is missing, because a list grows past any size that `init` fixes.
    #[account(mut, seeds = [LABELS_SEED, owner.address().as_ref(), _args.name_hash.as_ref()], bump)]
    pub labels: UncheckedAccount,
    pub system_program: Program<System>,
}

/// Three lists of one length: the addresses, their labels, and their kinds. Static recipes encode
/// each list as an input array in borsh.
#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct ChangeLabelsArgs {
    pub name_hash: [u8; 32],
    pub addresses: Vec<[u8; 32]>,
    pub labels: Vec<String>,
    pub kinds: Vec<String>,
}

pub fn add_labels(ctx: &mut Context<AddLabels>, args: ChangeLabelsArgs) -> Result<()> {
    let accounts = &ctx.accounts;
    labels::authorize(&accounts.owner, accounts.authority.address())?;
    require!(
        args.addresses.len() == args.labels.len() && args.addresses.len() == args.kinds.len(),
        RegistryError::UnevenLabels
    );

    if accounts.labels.data_len() == 0 {
        let seeds: [&[u8]; 4] = [LABELS_SEED, accounts.owner.address().as_ref(), &args.name_hash, &[ctx.bumps.labels]];
        anchor_lang::create_account_signed(
            accounts.payer.account(),
            accounts.labels.account(),
            HEADER_LEN,
            &crate::ID,
            &seeds,
        )?;
    }

    let mut view = *accounts.labels.as_ref();
    labels::initialize(&mut view, accounts.owner.address(), args.name_hash)?;

    for ((address, label), kind) in args.addresses.iter().zip(&args.labels).zip(&args.kinds) {
        labels::add(&mut view, accounts.payer.as_ref(), sdp_intents_spec::Address(*address), label, kind)?;
    }

    Ok(())
}
