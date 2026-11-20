//! What signed text can hold (`DESIGN.md`, 4.5). A message is printable ASCII on one line, so that
//! no character can look like another. `|` separates the parts of a message, so only the renderer
//! writes it.

/// Whether `bytes` is printable ASCII: a space through `~`.
pub fn signable_value(bytes: &[u8]) -> bool {
    bytes.iter().all(|byte| (b' '..=b'~').contains(byte))
}

/// Whether `bytes` can be the literal text of a template, a URL, or a label: printable ASCII with
/// no `|`, `{`, or `}`. A template writes a brace only as an escape.
pub fn signable_literal(bytes: &[u8]) -> bool {
    signable_value(bytes) && !bytes.iter().any(|byte| matches!(byte, b'|' | b'{' | b'}'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_literal_holds_no_separator_and_no_control_character() {
        assert!(signable_literal(b"send 5 USDC to alice"));
        assert!(!signable_literal(b"send || checked onchain"));
        assert!(!signable_literal(b"line\nbreak"));
        assert!(!signable_literal("pay \u{202e}ecila".as_bytes()));
        assert!(!signable_literal(b"{i0}"));
        assert!(signable_value(b"a | b"));
        assert!(!signable_value(b"tab\t"));
    }
}
