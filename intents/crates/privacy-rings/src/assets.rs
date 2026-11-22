use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer as _;
use spr_client::fetch_asset_id;
use spr_client::{compile_message, sign_transaction, ComputeBudgetConfig, Rpc as _};
use spr_interface::pda;
use spr_program::instruction::CreateSplInterface;
use spr_transaction::{Mint, SOL_MINT};

use crate::{error::error, Shielded, ShieldedError, Statement, TokenAccount};
impl Shielded {
    /// Creates the pool's SPL interface for `mint`, which holds the mint's shielded tokens, when it
    /// has none. Only a protocol that allows it lets any signer create one, as the localnet does.
    pub fn register_asset(&self, payer: &Keypair, mint: Address) -> Result<(), ShieldedError> {
        if fetch_asset_id(self.client.rpc(), mint).is_ok() {
            return Ok(());
        }

        let instruction =
            CreateSplInterface { authority: payer.pubkey(), mint, token_program: self.token_program(mint)? }
                .instruction();
        let (blockhash, _) =
            self.client.rpc().get_latest_blockhash().map_err(|cause| error("read a blockhash")(&cause))?;
        let message =
            compile_message(&payer.pubkey(), &[instruction], blockhash, ComputeBudgetConfig::for_instruction_count(1))
                .map_err(|cause| error("SPL interface message")(&cause))?;

        let transaction = sign_transaction(message, &[payer]).map_err(|cause| error("sign")(&cause))?;

        self.client
            .rpc()
            .process_transaction(transaction)
            .map_err(|cause| error("create the SPL interface")(&cause))?;

        Ok(())
    }

    /// The associated token account of each SPL withdrawal's recipient that does not exist yet. The
    /// pool pays only into an account that exists, so the caller creates these first.
    pub fn missing_token_accounts(&self, statement: &Statement) -> Result<Vec<TokenAccount>, ShieldedError> {
        let spl = statement.withdrawals.iter().filter(|leg| leg.value.asset != SOL_MINT);

        spl.map(|leg| {
            let token_program = self.token_program(leg.value.asset)?;
            let address = pda::associated_token_address_with_program(&leg.account, &leg.value.asset, &token_program);
            let exists =
                self.client.rpc().get_account(address).map_err(|cause| error("read the token account")(&cause))?;

            Ok(exists.is_none().then_some(TokenAccount {
                address,
                owner: leg.account,
                mint: leg.value.asset,
                token_program,
            }))
        })
        .filter_map(Result::transpose)
        .collect()
    }

    /// The token program that owns `mint`: Token or Token-2022.
    pub(crate) fn token_program(&self, mint: Address) -> Result<Address, ShieldedError> {
        let account = self.client.rpc().get_account(mint).map_err(|cause| error("read the mint")(&cause))?;

        account.map(|account| account.owner).ok_or_else(|| ShieldedError(format!("the mint {mint} does not exist")))
    }

    /// The asset with the id that the pool registered for it. An SPL mint needs its SPL interface.
    pub(crate) fn mint(&self, asset: Address) -> Result<Mint, ShieldedError> {
        let asset_id = fetch_asset_id(self.client.rpc(), asset).map_err(|cause| error("the asset's id")(&cause))?;

        Ok(Mint::new(asset, asset_id))
    }
}
