//! The SPL Token programs and the layout of a token account, which spec holds.

pub use sdp_intents_spec::token::*;
#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{self, address};

    #[test]
    fn the_token_programs_are_their_addresses() {
        assert_eq!(TOKEN_PROGRAM, address(test_support::TOKEN_PROGRAM));
        assert_eq!(TOKEN_2022_PROGRAM, address(test_support::TOKEN_2022_PROGRAM));
    }
}
