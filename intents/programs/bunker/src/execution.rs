use anchor_lang::prelude::*;
use sdp_intents_bunker_text::{bunker_message_suffix, bunker_rent_text, relay_fee_text, BunkerRent, RelayFee};
use sdp_intents_inner_intent::{InnerIntent, PdaSigner, RentPolicy, SignedTextPolicy};

use crate::policy;
use crate::state::{BunkerV1, VAULT_SEED};
use crate::CompactExecuteArgs;
use crate::{BunkerError, CLUSTER};

pub(crate) struct Execution<'a> {
    pub bunker: &'a mut Account<BunkerV1>,
    pub wallet_lookup: &'a UncheckedAccount,
    pub vault_bump: u8,
}

impl Execution<'_> {
    pub(crate) fn run_compact(
        &mut self,
        args: &CompactExecuteArgs<'_>,
        remaining: &[AccountView],
        fee: Option<&RelayFee>,
    ) -> Result<()> {
        let check = crate::compact::expand(args.invocation, remaining)?;
        let owner = self.bunker.owner;
        let bump = [self.vault_bump];
        let vault_seeds = [VAULT_SEED, owner.as_ref(), &bump];
        let vault = PdaSigner::new(&vault_seeds, &crate::ID).map_err(ProgramError::from)?;
        let inner = InnerIntent::as_pda(remaining, &check, vault, SignedTextPolicy::PdaBook, RentPolicy::SignedByOwner)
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
        let maximum = policy::maximum(self.wallet_lookup.account(), &owner)?;
        let window = policy::window(args.issued_at, inner.expires_at(), maximum)?;
        let suffix = alloc::format!(
            "{}{}{}",
            rent,
            fee.map(relay_fee_text).unwrap_or_default(),
            bunker_message_suffix(CLUSTER, self.bunker.nonce(), window)
        );
        let checked = inner.authorized(&owner, &args.signature, suffix.as_bytes())?;
        self.bunker.nonce = self.bunker.nonce().checked_add(1).ok_or(BunkerError::BadData)?.to_le_bytes();

        checked.run()
    }
}
