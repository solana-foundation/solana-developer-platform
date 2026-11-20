pub use sdp_intents_builder::refusal::finish;

/// A precondition of the upgrade that does not hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    NotUpgradeable,
    NotTheAuthority,
    BufferAuthority,
    NotMetadata,
    SpillNotAuthority,
}

impl sdp_intents_builder::refusal::Refusal for Refusal {
    fn code(self) -> &'static str {
        match self {
            Self::NotUpgradeable => "notUpgradeable",
            Self::NotTheAuthority => "notTheAuthority",
            Self::BufferAuthority => "bufferAuthority",
            Self::NotMetadata => "notMetadata",
            Self::SpillNotAuthority => "spillNotAuthority",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::NotUpgradeable => "the program, its program data, or the buffer is not the upgradeable loader's",
            Self::NotTheAuthority => "the signer is not the program's upgrade authority",
            Self::BufferAuthority => "the buffer's authority is not the signer",
            Self::NotMetadata => {
                "the metadata account is not a mutable metadata account of the program, or the buffer is not a buffer"
            }
            Self::SpillNotAuthority => "the buffer's lamports go only to the upgrade authority",
        }
    }
}

pub type Stop = sdp_intents_builder::refusal::Stop<Refusal>;
