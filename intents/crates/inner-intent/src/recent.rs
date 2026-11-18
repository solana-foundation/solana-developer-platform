//! The recent slot that a signed text names. A program runs the text only while the SlotHashes
//! sysvar holds that slot, so a text dies about 512 slots after it, whatever its expiry says.

use pinocchio::{AccountView, Address};

use crate::InnerError;

pub const SLOT_HASHES: Address = Address::from_str_const("SysvarS1otHashes111111111111111111111111111");
/// A `u64` slot, then its 32-byte hash.
const ENTRY_LEN: usize = 40;

/// The hash of `slot` in the SlotHashes sysvar, or `None` when the sysvar no longer holds it. The
/// entries come newest first, after a `u64` count.
pub fn slot_hash(sysvar: &AccountView, slot: u64) -> Result<Option<[u8; 32]>, InnerError> {
    if *sysvar.address() != SLOT_HASHES {
        return Err(InnerError::WrongAccount);
    }

    let data = sysvar.try_borrow().map_err(|_| InnerError::WrongAccount)?;
    let (count, entries) = data.split_first_chunk::<8>().ok_or(InnerError::BadData)?;
    let len = usize::try_from(u64::from_le_bytes(*count))
        .ok()
        .and_then(|count| count.checked_mul(ENTRY_LEN))
        .ok_or(InnerError::BadData)?;
    let (entries, _) = entries.get(..len).ok_or(InnerError::BadData)?.as_chunks::<ENTRY_LEN>();

    let found = entries.binary_search_by(|entry| slot.cmp(&slot_of(entry))).ok();

    Ok(found.and_then(|at| entries.get(at)).and_then(|entry| entry.last_chunk::<32>()).copied())
}

fn slot_of(entry: &[u8; ENTRY_LEN]) -> u64 {
    entry.first_chunk::<8>().map_or(0, |slot| u64::from_le_bytes(*slot))
}
