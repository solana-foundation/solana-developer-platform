//! The text that the owner signed: one signature of the Ed25519 program's instruction right before
//! `execute`. The runtime checks the signature before the transaction runs, so a program reads the
//! key and the text from the instruction. Every offset must point into that instruction itself,
//! because offsets into another instruction could pair the key with other text.

use alloc::vec::Vec;

use anchor_lang::prelude::*;

use crate::error::BunkerError;

/// `Ed25519SigVerify111111111111111111111111111`.
const ED25519_PROGRAM: Address = Address::from_str_const("Ed25519SigVerify111111111111111111111111111");
/// The signature count and a padding byte come before the offsets.
const OFFSETS_START: usize = 2;
/// An instruction index of `u16::MAX` names the Ed25519 instruction itself.
const THIS_INSTRUCTION: u16 = u16::MAX;
const PUBLIC_KEY_LEN: usize = 32;

pub(crate) struct SignedText {
    pub signer: Address,
    pub text: Vec<u8>,
}

/// The seven `u16` offsets of one signature, in the order that the Ed25519 program reads them.
struct Offsets {
    signature_instruction: u16,
    public_key: u16,
    public_key_instruction: u16,
    message: u16,
    message_len: u16,
    message_instruction: u16,
}

pub(crate) fn signed_text(sysvar: &SysvarInstructions) -> Result<SignedText> {
    let instruction = sysvar.get_instruction_relative(-1).map_err(|_| BunkerError::NotSigned)?;
    require!(*instruction.get_program_id() == ED25519_PROGRAM, BunkerError::NotSigned);

    let data = instruction.get_instruction_data();
    require!(data.first() == Some(&1), BunkerError::NotSigned);

    let offsets = Offsets::read(data)?;
    require!(
        [offsets.signature_instruction, offsets.public_key_instruction, offsets.message_instruction]
            .iter()
            .all(|index| *index == THIS_INSTRUCTION),
        BunkerError::NotSigned
    );

    let key_start = usize::from(offsets.public_key);
    let key_end = key_start.checked_add(PUBLIC_KEY_LEN).ok_or(BunkerError::NotSigned)?;
    let key: [u8; PUBLIC_KEY_LEN] =
        data.get(key_start..key_end).and_then(|key| key.try_into().ok()).ok_or(BunkerError::NotSigned)?;

    let text_start = usize::from(offsets.message);
    let text_end = text_start.checked_add(usize::from(offsets.message_len)).ok_or(BunkerError::NotSigned)?;
    let text = data.get(text_start..text_end).ok_or(BunkerError::NotSigned)?;

    Ok(SignedText { signer: Address::new_from_array(key), text: text.to_vec() })
}

impl Offsets {
    /// The signature's offset is the first word. The bunker does not read the signature, because
    /// the runtime checks it.
    fn read(data: &[u8]) -> Result<Self> {
        let word = |index: usize| -> Result<u16> {
            let start =
                index.checked_mul(2).and_then(|at| at.checked_add(OFFSETS_START)).ok_or(BunkerError::NotSigned)?;
            let bytes = data.get(start..).and_then(<[u8]>::first_chunk::<2>).ok_or(BunkerError::NotSigned)?;

            Ok(u16::from_le_bytes(*bytes))
        };

        Ok(Self {
            signature_instruction: word(1)?,
            public_key: word(2)?,
            public_key_instruction: word(3)?,
            message: word(4)?,
            message_len: word(5)?,
            message_instruction: word(6)?,
        })
    }
}
