//! `transfer_private`: a bunker owner's private transfer to another owner of the pool. The text
//! names the recipient, whom the spend's output shows anyway, and masks the amount and the mint,
//! which stay private: the circuit renders both from the recipient's note into the text that the
//! owner signs. The recipient's nullifier key comes from the pool's user registry, so a page cannot
//! pay a note that the recipient cannot spend.
//!
//! The remaining accounts are the pool's, in its order. The spend has no public leg.

use anchor_lang::prelude::*;
use sdp_intents_bunker_proof::owner_hash;
use sdp_intents_bunker_text::bunker_transfer_text;
use sdp_intents_inner_intent::SLOT_HASHES;
use sdp_intents_spec::Address as SpecAddress;

use crate::error::PrivateEarnError;
use crate::pool;
use crate::private::proof::PrivateProof;
use crate::private::{recent_slot, CLUSTER, OWNER_SEED};
use crate::state::RegistrationV1;
use crate::RING_AUTH_SEED;

pub const USER_REGISTRY: Address = Address::from_str_const("regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ");
pub const USER_RECORD_SEED: &[u8] = b"zolana/registry/v0";
/// A user record: a discriminator of 1, the owner, the bump, the nullifier key, the viewing key,
/// and the merge scheme.
const USER_RECORD_LEN: usize = 100;
const USER_RECORD: u8 = 1;
const RECORD_OWNER: core::ops::Range<usize> = 1..33;
const RECORD_BUMP: usize = 33;
const RECORD_NULLIFIER_KEY: core::ops::Range<usize> = 34..66;

#[derive(Accounts)]
pub struct TransferPrivate {
    #[account(seeds = [OWNER_SEED], bump)]
    pub owner: UncheckedAccount,
    #[account(seeds = [RING_AUTH_SEED], bump)]
    pub ring_config: UncheckedAccount,
    /// The registration that keeps the user tree root that the proof names.
    pub root_registration: Account<RegistrationV1>,
    /// The recipient's record in the pool's user registry.
    #[account(owner = USER_REGISTRY @ PrivateEarnError::WrongAccount)]
    pub recipient_record: UncheckedAccount,
    #[account(address = SLOT_HASHES @ PrivateEarnError::WrongAccount)]
    pub slot_hashes: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct TransferPrivateArgs<'a> {
    pub spend: &'a [u8],
    /// The spend's proof, the user tree's root, and the recovery records.
    pub private: &'a [u8],
    /// The slot that the text names.
    pub recent: u64,
}

impl TransferPrivate {
    pub fn handler(ctx: &mut Context<Self>, args: &TransferPrivateArgs<'_>) -> Result<()> {
        let pool = ctx.remaining_accounts();
        let accounts = &ctx.accounts;

        let facts = pool::spend_facts(args.spend)?;
        require!(facts.legs.iter().all(Option::is_none), PrivateEarnError::WrongLegs);

        let recipient = recipient(&facts.output_owners, accounts.owner.address())?;
        let nullifier_key = registered_nullifier_key(&accounts.recipient_record, &recipient)?;
        let recipient_owner_hash = owner_hash(&recipient, &nullifier_key).map_err(|_| PrivateEarnError::BadData)?;

        let recent = recent_slot(accounts.slot_hashes.account(), args.recent)?;
        let text = bunker_transfer_text(None, &SpecAddress(recipient), CLUSTER, facts.expiry, &recent);
        let proof = PrivateProof::read(args.private)?;
        proof.check(
            text.as_bytes(),
            &facts,
            &accounts.root_registration,
            accounts.owner.address(),
            &recipient_owner_hash,
        )?;

        let ring_seeds: [&[u8]; 2] = [RING_AUTH_SEED, &[ctx.bumps.ring_config]];
        let owner_seeds: [&[u8]; 2] = [OWNER_SEED, &[ctx.bumps.owner]];

        pool::ring_transact(&pool, args.spend, &[&ring_seeds, &owner_seeds])
    }
}

/// The one owner besides the shared PDA that the spend's outputs name.
fn recipient(output_owners: &[[u8; 32]], shared: &Address) -> Result<[u8; 32]> {
    let mut others = output_owners.iter().filter(|owner| *owner != shared.as_array());
    let first = *others.next().ok_or(PrivateEarnError::WrongRecipient)?;
    require!(others.all(|owner| *owner == first), PrivateEarnError::WrongRecipient);

    Ok(first)
}

/// The nullifier key that `owner` registered with the pool, from its user record. The record's
/// address depends on `owner`, which the spend names, so this check stays out of the constraints.
fn registered_nullifier_key(record: &UncheckedAccount, owner: &[u8; 32]) -> Result<[u8; 32]> {
    let data = record.try_borrow()?;
    let fields = (data.first(), data.get(RECORD_OWNER), data.get(RECORD_BUMP), data.get(RECORD_NULLIFIER_KEY));
    let (Some(&USER_RECORD), Some(record_owner), Some(&bump), Some(key)) = fields else {
        return Err(PrivateEarnError::WrongAccount.into());
    };
    require!(data.len() == USER_RECORD_LEN && record_owner == owner.as_slice(), PrivateEarnError::WrongAccount);

    let address = create_program_address(&[USER_RECORD_SEED, owner, &[bump]], &USER_REGISTRY)?;
    require!(address == *record.address(), PrivateEarnError::WrongAccount);

    Ok(*key.first_chunk::<32>().ok_or(PrivateEarnError::WrongAccount)?)
}
