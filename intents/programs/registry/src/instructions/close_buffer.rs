use anchor_lang::prelude::*;

use crate::error::RegistryError;
use crate::state::buffer::BufferAccount;

/// Returns the rent of a buffer that its writer does not publish.
#[derive(Accounts)]
pub struct CloseBuffer {
    #[account(mut, address = buffer.writer()? @ RegistryError::WrongBuffer)]
    pub writer: Signer,
    #[account(mut, close = writer)]
    pub buffer: BufferAccount,
}

pub fn close_buffer(_ctx: &mut Context<CloseBuffer>) -> Result<()> {
    Ok(())
}
