//! `LabelsV1`: a list of addresses with a label and a kind each, in the layout of
//! `sdp_intents_spec::labels`. A user's book holds the labels that a signed message may print. An
//! organization's lists only suggest values to UIs.
//!
//! Entries are not sorted: a reader finds an entry by the index that a hint gives. Adding a kind
//! moves the entries, and removing an entry moves the last entry into its place.

use anchor_lang::prelude::*;
use bytemuck::bytes_of;
use pinocchio::account::RefMut;
use sdp_intents_spec::labels::{
    KindV1, LabelV1, Labels, LabelsHeaderV1, ENTRY_LEN, HEADER_LEN, KIND_LEN, LABELS_DISCRIMINATOR, MAX_KINDS,
};
use sdp_intents_spec::wire::PodU32;
use sdp_intents_spec::{account_fixed, Address as SpecAddress};

use crate::error::RegistryError;
use crate::state::organization::OrganizationV1;
use crate::state::{owned_data, owned_fixed_mut, write_fixed};

/// Whether `authority` may change the lists of `owner`: the owner itself, or the authority of the
/// organization that `owner` is.
pub fn authorize(owner: &AccountView, authority: &Address) -> Result<()> {
    if owner.address() == authority {
        return Ok(());
    }

    let data = owned_data(owner, OrganizationV1::DISCRIMINATOR)?;
    let organization: &OrganizationV1 = account_fixed(&data).ok_or(RegistryError::WrongAccount)?;

    require!(organization.authority == *authority, RegistryError::WrongAuthority);

    Ok(())
}

/// Writes the fixed part of a list that `init_if_needed` just created, which holds only zeros.
pub fn initialize(view: &mut AccountView, owner: &Address, name_hash: [u8; 32]) -> Result<()> {
    let owner = crate::state::spec_address(owner);
    require!(view.owned_by(&crate::ID), RegistryError::WrongAccount);

    let mut data = view.try_borrow_mut()?;
    if data.get(..8) == Some(&LABELS_DISCRIMINATOR[..]) {
        return Ok(());
    }

    require!(data.iter().all(|byte| *byte == 0), RegistryError::WrongAccount);
    let header = LabelsHeaderV1 { authority: owner, owner, name_hash, ..LabelsHeaderV1::default() };

    write_fixed(&mut data, &LABELS_DISCRIMINATOR, &header)
}

/// Labels `address`, or changes its label. A list holds each label once, so that two addresses never
/// read the same. `payer` funds the bytes that the list grows by.
pub fn add(view: &mut AccountView, payer: &AccountView, address: SpecAddress, label: &str, kind: &str) -> Result<()> {
    let found = {
        let data = owned_data(view, &LABELS_DISCRIMINATOR)?;
        let labels = Labels::parse(&data).map_err(|_| RegistryError::WrongAccount)?;
        let holders = labels.entries.iter().filter_map(|entry| entry.label().ok().map(|held| (entry.address, held)));
        require!(!sdp_intents_spec::labels::label_taken(holders, &address, label), RegistryError::LabelTaken);

        Found {
            kind: labels.kind_index(kind),
            entry: labels.find(&address).map(|(position, _)| usize::from(position)),
            kinds: usize::from(labels.header.kind_count),
        }
    };

    let kind = match found.kind {
        Some(kind) => kind,
        None => push_kind(view, payer, kind, found.kinds)?,
    };
    let entry = LabelV1::new(address, kind, label).map_err(|_| RegistryError::BadLabel)?;

    match found.entry {
        Some(position) => write_entry(view, position, &entry),
        None => push_entry(view, payer, &entry),
    }
}

/// Takes `address` out of the list. The last entry moves into its place, and the rent of 64 bytes
/// goes to `recipient`.
pub fn remove(view: &mut AccountView, recipient: &AccountView, address: &SpecAddress) -> Result<()> {
    let gap = {
        let data = owned_data(view, &LABELS_DISCRIMINATOR)?;
        let labels = Labels::parse(&data).map_err(|_| RegistryError::WrongAccount)?;
        let (position, _) = labels.find(address).ok_or(RegistryError::UnknownLabel)?;
        let last = labels.entries.last().copied().ok_or(RegistryError::UnknownLabel)?;

        Gap { position: usize::from(position), last, len: data.len() }
    };

    write_entry(view, gap.position, &gap.last)?;
    let mut header = header_mut(view)?;
    header.count = sub(header.count)?;
    drop(header);

    let shrunk = gap.len.checked_sub(ENTRY_LEN).ok_or(ProgramError::ArithmeticOverflow)?;
    anchor_lang::realloc_account(view, shrunk, recipient, false)
}

/// What `add` found in the list before it changes it.
struct Found {
    kind: Option<u8>,
    entry: Option<usize>,
    kinds: usize,
}

/// The entry that `remove` takes out, the last entry that fills its place, and the length.
struct Gap {
    position: usize,
    last: LabelV1,
    len: usize,
}

/// Appends a kind after the others. The entries move by one kind's length.
fn push_kind(view: &mut AccountView, payer: &AccountView, text: &str, kinds: usize) -> Result<u8> {
    require!(kinds < MAX_KINDS, RegistryError::TooManyKinds);
    let kind = KindV1::new(text).map_err(|_| RegistryError::BadLabel)?;

    let len = view.data_len();
    let grown = len.checked_add(KIND_LEN).ok_or(ProgramError::ArithmeticOverflow)?;
    anchor_lang::realloc_account(view, grown, payer, true)?;

    let start = kinds.checked_mul(KIND_LEN).and_then(|offset| offset.checked_add(HEADER_LEN));
    let start = start.ok_or(ProgramError::ArithmeticOverflow)?;
    let mut data = view.try_borrow_mut()?;
    data.get_mut(start..grown).ok_or(RegistryError::WrongAccount)?.rotate_right(KIND_LEN);
    data.get_mut(start..)
        .and_then(|rest| rest.get_mut(..KIND_LEN))
        .ok_or(RegistryError::WrongAccount)?
        .copy_from_slice(bytes_of(&kind));
    drop(data);

    let mut header = header_mut(view)?;
    header.kind_count = header.kind_count.checked_add(1).ok_or(RegistryError::TooManyKinds)?;

    u8::try_from(kinds).map_err(|_| RegistryError::TooManyKinds.into())
}

fn push_entry(view: &mut AccountView, payer: &AccountView, entry: &LabelV1) -> Result<()> {
    let len = view.data_len();
    let grown = len.checked_add(ENTRY_LEN).ok_or(ProgramError::ArithmeticOverflow)?;
    anchor_lang::realloc_account(view, grown, payer, true)?;

    let mut data = view.try_borrow_mut()?;
    data.get_mut(len..grown).ok_or(RegistryError::WrongAccount)?.copy_from_slice(bytes_of(entry));
    drop(data);

    let mut header = header_mut(view)?;
    header.count = PodU32::new(header.count.get().checked_add(1).ok_or(ProgramError::ArithmeticOverflow)?);

    Ok(())
}

fn write_entry(view: &mut AccountView, position: usize, entry: &LabelV1) -> Result<()> {
    let kinds = usize::from(header_mut(view)?.kind_count);
    let start = position
        .checked_mul(ENTRY_LEN)
        .and_then(|offset| offset.checked_add(kinds.checked_mul(KIND_LEN)?))
        .and_then(|offset| offset.checked_add(HEADER_LEN))
        .ok_or(ProgramError::ArithmeticOverflow)?;
    let end = start.checked_add(ENTRY_LEN).ok_or(ProgramError::ArithmeticOverflow)?;

    let mut data = view.try_borrow_mut()?;
    data.get_mut(start..end).ok_or(RegistryError::WrongAccount)?.copy_from_slice(bytes_of(entry));

    Ok(())
}

fn header_mut(view: &mut AccountView) -> Result<RefMut<'_, LabelsHeaderV1>> {
    owned_fixed_mut(view, &LABELS_DISCRIMINATOR)
}

fn sub(count: PodU32) -> Result<PodU32> {
    count.get().checked_sub(1).map(PodU32::new).ok_or(ProgramError::ArithmeticOverflow)
}
