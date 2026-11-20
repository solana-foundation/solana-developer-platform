use anchor_lang::prelude::*;
use sdp_intents_bunker_text::{bunker_rent_text, bunker_suffix, relay_fee_text, BunkerRent, RelayFee};
use sdp_intents_inner_intent::{InnerIntent, PdaSigner, RentPolicy, SignedTextPolicy};

use crate::recent::recent_slot;
use crate::state::{BunkerV1, VAULT_SEED};
use crate::{BunkerError, ExecuteArgs, CLUSTER};

pub(crate) struct Execution<'a> {
    pub bunker: &'a mut Account<BunkerV1>,
    pub slot_hashes: &'a UncheckedAccount,
    pub vault_bump: u8,
}

impl Execution<'_> {
    pub(crate) fn run(
        &mut self,
        args: &ExecuteArgs<'_>,
        remaining: &[AccountView],
        fee: Option<&RelayFee>,
    ) -> Result<()> {
        let owner = self.bunker.owner;
        brine_ed25519::verify_strict(&owner, &args.signature, &[args.text]).map_err(|_| BunkerError::WrongSignature)?;

        let bump = [self.vault_bump];
        let vault_seeds = [VAULT_SEED, owner.as_ref(), &bump];
        let vault = PdaSigner::new(&vault_seeds, &crate::ID).map_err(ProgramError::from)?;
        let inner =
            InnerIntent::as_pda(remaining, args.check, vault, SignedTextPolicy::PdaBook, RentPolicy::SignedByOwner)
                .map_err(ProgramError::from)?;

        let rent = inner
            .rent_allowance()
            .map(|rent| {
                bunker_rent_text(&BunkerRent {
                    payer: sdp_intents_spec::Address(rent.payer.to_bytes()),
                    max_lamports: rent.max_lamports,
                })
            })
            .unwrap_or_default();

        let recent = recent_slot(self.slot_hashes.account(), args.recent)?;
        let suffix = alloc::format!(
            "{}{}{}",
            rent,
            fee.map(relay_fee_text).unwrap_or_default(),
            bunker_suffix(CLUSTER, self.bunker.nonce(), inner.expires_at(), &recent)
        );

        let intent_text = args.text.strip_suffix(suffix.as_bytes()).ok_or(BunkerError::WrongText)?;
        let checked = inner.checked_digest()?;
        require!(anchor_lang::sha256(intent_text) == checked.digest, BunkerError::WrongText);

        self.bunker.nonce = self.bunker.nonce().checked_add(1).ok_or(BunkerError::BadData)?.to_le_bytes();
        checked.intent.run()
    }
}
