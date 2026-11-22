use alloc::vec::Vec;
use anchor_lang::prelude::*;
use sdp_intents_bunker_wire::{Invocation, VersionIds, VERSION_DOCUMENT_OFFSET};
use sdp_intents_inner_intent::{discriminator, REGISTRY};

use crate::BunkerError;

pub(crate) fn expand(bytes: &[u8], accounts: &[AccountView]) -> Result<Vec<u8>> {
    let [_, _, _, _, interface, implementation, ..] = accounts else {
        return Err(BunkerError::WrongAccount.into());
    };
    let interface = document(interface, b"account:InterfaceV1")?;
    let implementation = document(implementation, b"account:ImplementationV1")?;
    let ids_at = VERSION_DOCUMENT_OFFSET.checked_add(11).ok_or(BunkerError::BadData)?;
    let ids = VersionIds {
        interface: interface.get(ids_at..).and_then(|data| data.first_chunk::<70>()).ok_or(BunkerError::BadData)?,
        implementation: implementation
            .get(ids_at..)
            .and_then(|data| data.first_chunk::<70>())
            .ok_or(BunkerError::BadData)?,
    };
    let addresses =
        accounts.iter().map(|account| sdp_intents_spec::Address(account.address().to_bytes())).collect::<Vec<_>>();

    Invocation::decode(bytes, &addresses)
        .and_then(|invocation| invocation.expand(ids, &discriminator(b"global:check_intent_digest")))
        .map_err(|_| BunkerError::BadData.into())
}

fn document<'a>(account: &'a AccountView, name: &[u8]) -> Result<pinocchio::account::Ref<'a, [u8]>> {
    require!(account.owner() == &REGISTRY, BunkerError::WrongAccount);
    let bytes = account.try_borrow()?;
    require!(bytes.get(..8) == Some(discriminator(name).as_slice()), BunkerError::WrongAccount);

    Ok(bytes)
}
