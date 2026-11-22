use solana_address::Address;
use spr_client::UtxoScan;
use spr_transaction::{AssetRegistry, SpendableDecryptionResult, SOL_MINT};

use crate::{error::error, Amount, Shielded, ShieldedError, ShieldedWallet};
impl Shielded {
    /// Waits until the wallet's private balance of `amount.asset` reaches `amount.amount`, such as
    /// after a deposit that the indexer has not read yet.
    pub fn await_balance(
        &self,
        wallet: &ShieldedWallet,
        amount: Amount,
        timeout: std::time::Duration,
    ) -> Result<(), ShieldedError> {
        let deadline = std::time::Instant::now().checked_add(timeout);

        loop {
            let balance = self.balance(wallet, amount.asset)?;
            let expired = deadline.is_none_or(|deadline| std::time::Instant::now() >= deadline);

            match (balance >= amount.amount, expired) {
                (true, _) => return Ok(()),
                (false, true) => {
                    return Err(ShieldedError(format!(
                        "the private balance is {balance}, short of {}, after {} seconds",
                        amount.amount,
                        timeout.as_secs()
                    )))
                }
                (false, false) => std::thread::sleep(std::time::Duration::from_secs(1)),
            }
        }
    }

    /// The wallet's private balance of SOL and of each of `assets` that it holds, from its unspent
    /// notes.
    pub fn balances(&self, wallet: &ShieldedWallet, assets: &[Address]) -> Result<Vec<Amount>, ShieldedError> {
        let spendable = self.spendable(wallet, assets)?;

        Ok(spendable
            .balances
            .assets
            .iter()
            .map(|balance| Amount { asset: balance.mint, amount: balance.amount })
            .collect())
    }

    /// The wallet's private balance of `asset`, from its unspent notes.
    pub fn balance(&self, wallet: &ShieldedWallet, asset: Address) -> Result<u64, ShieldedError> {
        let spendable = self.spendable(wallet, &[asset])?;

        Ok(spendable.balances.get_balance(asset).map_or(0, |balance| balance.amount))
    }

    /// The wallet's unspent notes of SOL and of `assets`, decrypted from what the indexer holds for
    /// its tags. Each SPL asset's id comes from its registry account in the pool, so the scan needs
    /// no search of the pool's accounts. A note of another asset is left out.
    pub(crate) fn spendable(
        &self,
        wallet: &ShieldedWallet,
        assets: &[Address],
    ) -> Result<SpendableDecryptionResult, ShieldedError> {
        let known = assets
            .iter()
            .filter(|asset| **asset != SOL_MINT)
            .map(|asset| self.mint(*asset).map(|mint| (mint.asset_id, mint.asset)))
            .collect::<Result<Vec<_>, _>>()?;

        let registry = AssetRegistry::new(known).map_err(|cause| error("the assets")(&cause))?;
        let scan = UtxoScan::new(&wallet.keypair, &registry)
            .fetch(&self.indexer)
            .map_err(|cause| error("scan the wallet's notes")(&cause))?;

        Ok(scan.spendable)
    }
}
