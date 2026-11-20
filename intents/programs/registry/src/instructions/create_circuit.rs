use anchor_lang::prelude::*;
use sdp_intents_spec::wire::DocumentKind;

use crate::error::RegistryError;
use crate::state::index::VersionIndexV1;
use crate::state::organization::OrganizationV1;
use crate::state::INDEX_SEED;

pub const CIRCUIT_KIND_SEED: &[u8] = &[DocumentKind::Circuit.code()];

/// A circuit that shielded recipes name at an exact version (`DESIGN.md`, 4.17). Nothing approves a
/// circuit: a recipe pins one version, which never changes.
#[derive(Accounts)]
// Anchor's exit hook binds the argument and does not read it. The underscore keeps that from a
// warning.
#[instruction(_name_hash: [u8; 32])]
pub struct CreateCircuit {
    #[account(mut)]
    pub payer: Signer,
    pub organization: Account<OrganizationV1>,
    #[account(address = organization.authority @ RegistryError::WrongAuthority)]
    pub authority: Signer,
    #[account(
        init,
        payer = payer,
        seeds = [INDEX_SEED, CIRCUIT_KIND_SEED, organization.address().as_ref(), _name_hash.as_ref()],
        bump
    )]
    pub index: Account<VersionIndexV1>,
    pub system_program: Program<System>,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct CreateCircuitArgs {
    pub name_hash: [u8; 32],
    pub update_authority: Address,
}

pub fn create_circuit(ctx: &mut Context<CreateCircuit>, args: CreateCircuitArgs) -> Result<()> {
    let organization = *ctx.accounts.organization.address();
    *ctx.accounts.index =
        VersionIndexV1::new(DocumentKind::Circuit, organization, args.name_hash, args.update_authority);

    Ok(())
}
