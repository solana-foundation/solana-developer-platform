use anchor_lang::prelude::*;

use crate::error::RegistryError;
use crate::state::buffer::{self, BufferV1, FIXED_LEN, MAX_DOCUMENT_LEN};
use crate::state::wire::PodU16;
use crate::state::{owned_data_mut, BUFFER_SEED};

/// The first write creates the buffer at the size of the whole document, and the writer pays its
/// rent. Each later write must come from the same writer and name the same length. The handler
/// checks both, because the first write creates the account that it checks.
#[derive(Accounts)]
// Anchor's exit hook binds the argument and does not read it. The underscore keeps that from a
// warning.
#[instruction(_buffer_id: u32)]
pub struct WriteBuffer {
    #[account(mut)]
    pub writer: Signer,
    #[account(mut, seeds = [BUFFER_SEED, writer.address().as_ref(), &_buffer_id.to_le_bytes()], bump)]
    pub buffer: UncheckedAccount,
    pub system_program: Program<System>,
}

/// Where a part goes in the document, and its bytes.
#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct WriteBufferArgs<'a> {
    pub buffer_id: u32,
    pub document_len: u16,
    pub offset: u16,
    pub bytes: &'a [u8],
}

impl WriteBufferArgs<'_> {
    pub fn check_document_len(&self) -> Result<()> {
        require!(usize::from(self.document_len) <= MAX_DOCUMENT_LEN, RegistryError::DocumentTooLarge);

        Ok(())
    }
}

pub fn write_buffer(ctx: &mut Context<WriteBuffer>, args: WriteBufferArgs<'_>) -> Result<()> {
    let accounts = &ctx.accounts;
    if accounts.buffer.data_len() == 0 {
        create(accounts, &args, ctx.bumps.buffer)?;
    }

    let mut view = *accounts.buffer.account();
    let mut data = owned_data_mut(&mut view, BufferV1::DISCRIMINATOR)?;
    let header = buffer::fixed(&data)?;

    require!(
        header.authority == *accounts.writer.address() && header.document_len.get() == args.document_len,
        RegistryError::WrongBuffer
    );

    let start = FIXED_LEN.checked_add(usize::from(args.offset)).ok_or(ProgramError::ArithmeticOverflow)?;
    let end = start.checked_add(args.bytes.len()).ok_or(ProgramError::ArithmeticOverflow)?;
    data.get_mut(start..end).ok_or(RegistryError::OutOfBuffer)?.copy_from_slice(args.bytes);

    Ok(())
}

fn create(accounts: &WriteBuffer, args: &WriteBufferArgs<'_>, bump: u8) -> Result<()> {
    let space = FIXED_LEN.checked_add(usize::from(args.document_len)).ok_or(ProgramError::ArithmeticOverflow)?;
    let buffer_id = args.buffer_id.to_le_bytes();
    let seeds: [&[u8]; 4] = [BUFFER_SEED, accounts.writer.address().as_ref(), &buffer_id, &[bump]];
    anchor_lang::create_account_signed(
        accounts.writer.account(),
        accounts.buffer.account(),
        space,
        &crate::ID,
        &seeds,
    )?;

    let header = BufferV1 { authority: *accounts.writer.address(), document_len: PodU16::from(args.document_len) };
    let mut view = *accounts.buffer.account();
    let mut data = view.try_borrow_mut()?;
    data.get_mut(..8).ok_or(RegistryError::WrongAccount)?.copy_from_slice(BufferV1::DISCRIMINATOR);
    data.get_mut(8..FIXED_LEN).ok_or(RegistryError::WrongAccount)?.copy_from_slice(bytemuck::bytes_of(&header));

    Ok(())
}
