//! The grammar of a compiled template, such as `Send {i3} {i2} to {i1}` (`DESIGN.md`, 4.5). The
//! compiler writes each placeholder with [`Placeholder`]'s `Display`, and every reader walks a
//! template with [`Template::parts`], so the grammar has one owner.
//!
//! A walk refuses literal text that [`crate::text::signable_literal`] refuses, and a placeholder
//! that the template's place cannot name. So a template that a document holds reaches signed text
//! only through the checks, even in a document that `parse_published` read.

use core::fmt;

use crate::text::signable_literal;
use crate::{SpecError, ValueRef, ValueSource};

/// The placeholders that a template's place can name, beside inputs and outputs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TemplateScope {
    accounts: bool,
    payers: bool,
    event: bool,
    landed: bool,
}

impl TemplateScope {
    /// An interface's display and postcondition messages, and an implementation's message and
    /// name labels.
    pub const VALUES: Self = Self { accounts: false, payers: false, event: false, landed: false };
    /// An implementation's postcondition messages, which can name an account that it pins.
    pub const VALUES_AND_ACCOUNTS: Self = Self { accounts: true, ..Self::VALUES };
    /// A flow condition's message, which can name the payers, its event's fields, and the landed
    /// outputs of its outcome.
    pub const CONDITION: Self = Self { payers: true, event: true, landed: true, ..Self::VALUES };

    fn allows(self, placeholder: Placeholder<'_>) -> bool {
        match placeholder {
            Placeholder::Input(_) | Placeholder::Output(_) => true,
            Placeholder::Payer(_) => self.payers,
            Placeholder::Account(_) => self.accounts,
            Placeholder::Landed(_) => self.landed,
            Placeholder::Event(_) => self.event,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PayerRole {
    Fee,
    Rent,
}

/// A reference in a template: `{i3}` is input 3, `{o0}` output 0, `{p0}` the fee payer, `{p1}` the
/// rent payer, `{a2}` account 2, `{l1}` landed output 1, and `{e.amounts.shares}` a field of a
/// condition's event.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Placeholder<'t> {
    Input(u8),
    Output(u8),
    Payer(PayerRole),
    Account(u8),
    Landed(u8),
    Event(&'t str),
}

/// A piece of a template, in order. `Brace` is an escaped `{` or `}`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TemplatePart<'t> {
    Literal(&'t str),
    Brace(char),
    Placeholder(Placeholder<'t>),
}

/// A template's bytes and the place that holds them. Its text is readable only through
/// [`Self::parts`], which checks each part.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Template<'t> {
    bytes: &'t [u8],
    scope: TemplateScope,
}

impl<'t> Template<'t> {
    /// A template whose every part passes the checks of [`Self::parts`].
    pub fn parse(bytes: &'t [u8], scope: TemplateScope) -> Result<Self, SpecError> {
        let template = Self::unchecked(bytes, scope);
        template.parts().try_for_each(|part| part.map(|_| ()))?;

        Ok(template)
    }

    /// A template that a view reads lazily. A walk still checks every part.
    pub(crate) fn unchecked(bytes: &'t [u8], scope: TemplateScope) -> Self {
        Self { bytes, scope }
    }

    /// The stored bytes, for a length or a hash. Signed text comes from [`Self::parts`].
    pub fn as_bytes(&self) -> &'t [u8] {
        self.bytes
    }

    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    pub fn parts(&self) -> Parts<'t> {
        Parts { rest: self.bytes, scope: self.scope }
    }

    /// Walks the template and checks each input, output, and account index against `counts`.
    pub(crate) fn check(&self, counts: crate::counts::Counts) -> Result<(), SpecError> {
        self.placeholders().try_for_each(|placeholder| {
            let value = |source, index| counts.check_value(ValueRef { source, index });

            match placeholder? {
                Placeholder::Input(index) => value(ValueSource::Input, index),
                Placeholder::Output(index) => value(ValueSource::Output, index),
                Placeholder::Account(index) => value(ValueSource::Account, index),
                Placeholder::Payer(_) | Placeholder::Landed(_) | Placeholder::Event(_) => Ok(()),
            }
        })
    }

    /// Each placeholder of the template, in order.
    pub fn placeholders(&self) -> impl Iterator<Item = Result<Placeholder<'t>, SpecError>> + 't {
        self.parts().filter_map(|part| match part {
            Ok(TemplatePart::Placeholder(placeholder)) => Some(Ok(placeholder)),
            Ok(TemplatePart::Literal(_) | TemplatePart::Brace(_)) => None,
            Err(error) => Some(Err(error)),
        })
    }
}

/// The parts of a template. After an error, the walk ends.
pub struct Parts<'t> {
    rest: &'t [u8],
    scope: TemplateScope,
}

impl<'t> Iterator for Parts<'t> {
    type Item = Result<TemplatePart<'t>, SpecError>;

    fn next(&mut self) -> Option<Self::Item> {
        let part = match self.rest {
            [] => return None,
            [b'{', b'{', after @ ..] => Ok((TemplatePart::Brace('{'), after)),
            [b'}', b'}', after @ ..] => Ok((TemplatePart::Brace('}'), after)),
            [b'{', after @ ..] => self.placeholder(after),
            [b'}', ..] => Err(SpecError::BadText),
            text => literal(text),
        };

        match part {
            Ok((part, rest)) => {
                self.rest = rest;
                Some(Ok(part))
            }
            Err(error) => {
                self.rest = &[];
                Some(Err(error))
            }
        }
    }
}

impl<'t> Parts<'t> {
    fn placeholder(&self, after: &'t [u8]) -> Result<(TemplatePart<'t>, &'t [u8]), SpecError> {
        let end = after.iter().position(|byte| *byte == b'}').ok_or(SpecError::BadText)?;
        let (inside, rest) = after.split_at(end);
        let placeholder = Placeholder::parse(inside)?;

        match self.scope.allows(placeholder) {
            true => Ok((TemplatePart::Placeholder(placeholder), rest.get(1..).unwrap_or_default())),
            false => Err(SpecError::BadText),
        }
    }
}

/// The run of text before the next brace.
fn literal(text: &[u8]) -> Result<(TemplatePart<'_>, &[u8]), SpecError> {
    let end = text.iter().position(|byte| matches!(byte, b'{' | b'}')).unwrap_or(text.len());
    let (run, rest) = text.split_at(end);

    if !signable_literal(run) {
        return Err(SpecError::BadText);
    }

    let run = core::str::from_utf8(run).map_err(|_| SpecError::BadText)?;

    Ok((TemplatePart::Literal(run), rest))
}

impl<'t> Placeholder<'t> {
    /// The text between the braces, such as `i3` or `e.amounts.shares`.
    pub fn parse(inside: &'t [u8]) -> Result<Self, SpecError> {
        if let Some(path) = inside.strip_prefix(b"e.") {
            return event_path(path).map(Self::Event);
        }

        let (letter, digits) = inside.split_first().ok_or(SpecError::BadText)?;
        let index = decimal(digits)?;

        match letter {
            b'i' => Ok(Self::Input(index)),
            b'o' => Ok(Self::Output(index)),
            b'p' => PayerRole::from_index(index).map(Self::Payer),
            b'a' => Ok(Self::Account(index)),
            b'l' => Ok(Self::Landed(index)),
            _ => Err(SpecError::BadText),
        }
    }
}

impl PayerRole {
    pub fn from_index(index: u8) -> Result<Self, SpecError> {
        match index {
            0 => Ok(Self::Fee),
            1 => Ok(Self::Rent),
            _ => Err(SpecError::BadIndex),
        }
    }

    pub fn index(self) -> u8 {
        match self {
            Self::Fee => 0,
            Self::Rent => 1,
        }
    }
}

/// A value that a template can name. Every other source has no text of its own, so a template
/// refuses it.
impl TryFrom<ValueRef> for Placeholder<'static> {
    type Error = SpecError;

    fn try_from(value: ValueRef) -> Result<Self, Self::Error> {
        match value.source {
            ValueSource::Input => Ok(Self::Input(value.index)),
            ValueSource::Output => Ok(Self::Output(value.index)),
            ValueSource::Payer => PayerRole::from_index(value.index).map(Self::Payer),
            ValueSource::Account => Ok(Self::Account(value.index)),
            ValueSource::None
            | ValueSource::Address
            | ValueSource::Literal
            | ValueSource::Bumps
            | ValueSource::StepOutput
            | ValueSource::StepFact
            | ValueSource::IntentInterface
            | ValueSource::IntentImplementation
            | ValueSource::StatedBuild => Err(SpecError::BadText),
        }
    }
}

impl fmt::Display for Placeholder<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Input(index) => write!(f, "{{i{index}}}"),
            Self::Output(index) => write!(f, "{{o{index}}}"),
            Self::Payer(role) => write!(f, "{{p{}}}", role.index()),
            Self::Account(index) => write!(f, "{{a{index}}}"),
            Self::Landed(index) => write!(f, "{{l{index}}}"),
            Self::Event(path) => write!(f, "{{e.{path}}}"),
        }
    }
}

/// A `u8` in decimal with no leading zero, so each index has one spelling.
fn decimal(digits: &[u8]) -> Result<u8, SpecError> {
    let canonical = match digits {
        [b'0'] => true,
        [first, rest @ ..] => (b'1'..=b'9').contains(first) && rest.iter().all(u8::is_ascii_digit),
        [] => false,
    };

    if !canonical || digits.len() > 3 {
        return Err(SpecError::BadText);
    }

    let value = digits.iter().try_fold(0u16, |value, digit| {
        value.checked_mul(10).and_then(|value| value.checked_add(u16::from(digit.saturating_sub(b'0'))))
    });

    value.and_then(|value| u8::try_from(value).ok()).ok_or(SpecError::BadText)
}

/// A path of field names joined by `.`, such as `amounts.shares`.
fn event_path(path: &[u8]) -> Result<&str, SpecError> {
    let names_fit = path
        .split(|byte| *byte == b'.')
        .all(|name| !name.is_empty() && name.iter().all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_'));

    match names_fit {
        true => core::str::from_utf8(path).map_err(|_| SpecError::BadText),
        false => Err(SpecError::BadText),
    }
}

#[cfg(test)]
mod tests {
    extern crate std;

    use super::*;
    use std::string::{String, ToString};
    use std::vec::Vec;

    fn parts(bytes: &[u8], scope: TemplateScope) -> Result<Vec<TemplatePart<'_>>, SpecError> {
        Template::unchecked(bytes, scope).parts().collect()
    }

    #[test]
    fn a_template_splits_into_its_parts() {
        let parts = parts(b"Send {i3} {{to}} {o0}", TemplateScope::VALUES).unwrap();

        assert_eq!(
            parts,
            [
                TemplatePart::Literal("Send "),
                TemplatePart::Placeholder(Placeholder::Input(3)),
                TemplatePart::Literal(" "),
                TemplatePart::Brace('{'),
                TemplatePart::Literal("to"),
                TemplatePart::Brace('}'),
                TemplatePart::Literal(" "),
                TemplatePart::Placeholder(Placeholder::Output(0)),
            ]
        );
    }

    #[test]
    fn a_place_names_only_its_placeholders() {
        assert_eq!(parts(b"to {a3}", TemplateScope::VALUES), Err(SpecError::BadText));
        assert!(parts(b"to {a3}", TemplateScope::VALUES_AND_ACCOUNTS).is_ok());
        assert_eq!(parts(b"by {p0}", TemplateScope::VALUES), Err(SpecError::BadText));
        assert!(parts(b"by {p1} {e.amounts.shares} {l2}", TemplateScope::CONDITION).is_ok());
        assert_eq!(parts(b"{l2}", TemplateScope::VALUES_AND_ACCOUNTS), Err(SpecError::BadText));
    }

    #[test]
    fn a_literal_cannot_forge_a_separator_or_a_line() {
        for bytes in [&b"send || checked onchain"[..], b"a\nb", b"tab\t", "x\u{202e}".as_bytes(), b"a } b"] {
            assert_eq!(Template::parse(bytes, TemplateScope::VALUES), Err(SpecError::BadText), "{bytes:?}");
        }
    }

    #[test]
    fn an_index_has_one_spelling() {
        for inside in [&b"i01"[..], b"i256", b"i", b"x1", b"p2", b"e.", b"e.a..b", b"e.a-b"] {
            assert!(Placeholder::parse(inside).is_err(), "{inside:?}");
        }

        assert_eq!(Placeholder::parse(b"i255"), Ok(Placeholder::Input(255)));
        assert_eq!(Placeholder::parse(b"p1"), Ok(Placeholder::Payer(PayerRole::Rent)));
    }

    #[test]
    fn a_value_without_text_has_no_placeholder() {
        let interface = ValueRef { source: ValueSource::IntentInterface, index: 3 };
        let input = ValueRef { source: ValueSource::Input, index: 3 };

        assert_eq!(Placeholder::try_from(interface), Err(SpecError::BadText));
        assert_eq!(Placeholder::try_from(input), Ok(Placeholder::Input(3)));
    }

    #[test]
    fn a_placeholder_parses_back_from_its_text() {
        let placeholders = [
            Placeholder::Input(0),
            Placeholder::Output(255),
            Placeholder::Payer(PayerRole::Fee),
            Placeholder::Payer(PayerRole::Rent),
            Placeholder::Account(17),
            Placeholder::Landed(3),
            Placeholder::Event("amounts.shares"),
        ];

        for placeholder in placeholders {
            let text = placeholder.to_string();
            let inside = text.strip_prefix('{').and_then(|text| text.strip_suffix('}')).unwrap();

            assert_eq!(Placeholder::parse(inside.as_bytes()), Ok(placeholder));
        }
    }

    mod properties {
        use super::*;
        use proptest::prelude::*;

        fn rejoin(parts: &[TemplatePart<'_>]) -> String {
            parts
                .iter()
                .map(|part| match part {
                    TemplatePart::Literal(text) => (*text).to_string(),
                    TemplatePart::Brace(brace) => std::format!("{brace}{brace}"),
                    TemplatePart::Placeholder(placeholder) => placeholder.to_string(),
                })
                .collect()
        }

        proptest! {
            #[test]
            fn arbitrary_bytes_never_panic(bytes in proptest::collection::vec(any::<u8>(), 0..64)) {
                let _ = Template::parse(&bytes, TemplateScope::CONDITION);
            }

            #[test]
            fn a_template_that_parses_writes_back_to_its_bytes(
                text in "([a-z ]{0,6}(\\{[ioal][1-9]?[0-9]\\}|\\{p[01]\\}|\\{e\\.[a-z]{1,3}\\}|\\{\\{|\\}\\})?){0,6}"
            ) {
                let parsed = parts(text.as_bytes(), TemplateScope::CONDITION);
                prop_assume!(parsed.is_ok());

                prop_assert_eq!(rejoin(&parsed.unwrap()), text);
            }

            #[test]
            fn a_parsed_template_renders_only_signable_text(bytes in proptest::collection::vec(any::<u8>(), 0..64)) {
                if let Ok(parsed) = parts(&bytes, TemplateScope::CONDITION) {
                    let joined = rejoin(&parsed);

                    prop_assert!(crate::text::signable_value(joined.as_bytes()));
                    prop_assert!(!joined.contains('|'));
                }
            }
        }
    }
}
