//! The segments of a stored message (`DESIGN.md`, 4.7.1). A message is bare, with no check of this
//! program, or covered: each instruction is a `verify_intent_v1` at the position that its data
//! names, or one of the instructions of the check before it. No instruction of a segment is this
//! program's or names the binding signer, which only a check takes.

use alloc::vec::Vec;
use core::ops::Range;

use sdp_intents_engine::StoredSegment;
use sdp_intents_spec::Address;

use crate::message::LoadedInstruction;
use crate::refusal::Refusal;

/// How the instructions of a stored message are checked when it runs.
pub enum Coverage {
    Bare,
    Checked(Vec<Segment>),
}

/// A check's position, and the positions of the instructions that it checks.
pub struct Segment {
    pub check: usize,
    pub span: Range<usize>,
}

/// `binding` is the transaction's first ephemeral signer, which a transaction with no ephemeral
/// signer lacks. A check there cannot run, so the message is uncovered.
pub fn coverage(instructions: &[LoadedInstruction<'_>], binding: Option<&Address>) -> Result<Coverage, Refusal> {
    let ours = Address(crate::ID.to_bytes());
    let check_at = |position: usize| {
        let instruction = instructions.get(position)?;

        (instruction.program == ours).then(|| StoredSegment::of(instruction.data)).flatten()
    };

    if !(0..instructions.len()).any(|position| check_at(position).is_some()) {
        return Ok(Coverage::Bare);
    }

    let binding = binding.ok_or(Refusal::NotBindable)?;

    let mut segments = Vec::new();
    let mut position = 0;

    while position < instructions.len() {
        let check = check_at(position).ok_or(Refusal::Uncovered)?;

        if usize::from(check.at) != position || check.built == 0 {
            return Err(Refusal::Uncovered);
        }

        let start = position.checked_add(1).ok_or(Refusal::Uncovered)?;
        let span = start..start.checked_add(usize::from(check.built)).ok_or(Refusal::Uncovered)?;
        let built = instructions.get(span.clone()).ok_or(Refusal::Uncovered)?;
        let foreign = |instruction: &LoadedInstruction<'_>| {
            instruction.program != ours && instruction.accounts.iter().all(|key| key.address != *binding)
        };

        if !built.iter().all(foreign) {
            return Err(Refusal::Uncovered);
        }

        position = span.end;
        segments.push(Segment { check: check.at.into(), span });
    }

    Ok(Coverage::Checked(segments))
}
