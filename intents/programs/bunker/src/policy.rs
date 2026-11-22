use anchor_lang::prelude::*;
use sdp_intents_bunker_text::{MessageAge, MessageWindow, WalletPolicy};

use crate::BunkerError;

pub(crate) fn maximum(account: &AccountView, owner: &Address) -> Result<MessageAge> {
    let bytes = account.try_borrow()?;
    if account.owner() == &anchor_lang::system_program::ID && bytes.is_empty() {
        return Ok(MessageAge::DEFAULT);
    }

    require!(account.owner() == &crate::ID, BunkerError::WrongAccount);
    let policy = WalletPolicy::parse(&bytes).map_err(|_| BunkerError::BadData)?;
    require!(policy.owner().0 == owner.to_bytes(), BunkerError::WrongAccount);

    Ok(policy.maximum())
}

pub(crate) fn window(issued_at: u64, expires_at: u64, maximum: MessageAge) -> Result<MessageWindow> {
    let now = u64::try_from(Clock::get()?.unix_timestamp).map_err(|_| BunkerError::InvalidWindow)?;

    MessageWindow::new(issued_at, expires_at, now, maximum).map_err(|_| BunkerError::InvalidWindow.into())
}
