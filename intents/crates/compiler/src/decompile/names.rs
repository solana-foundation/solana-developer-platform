//! Names in place of positions: a `ValueRef` becomes `{inputs.amount}`, and a compiled template
//! becomes the template that JSON writes.

use sdp_intents_spec::{Address, Interface, Placeholder, SpecError, Template, TemplatePart, ValueRef, ValueSource};

use super::json::utf8;
use super::DecompileError;
use crate::encoding::base58;
use crate::reference::is_name;

const PAYERS: [&str; 2] = ["fee", "rent"];

/// The names that a reference in one document can resolve to.
pub(super) struct Names<'d> {
    pub(super) inputs: Vec<String>,
    pub(super) outputs: Vec<String>,
    pub(super) landed: Vec<String>,
    pub(super) accounts: Vec<String>,
    pub(super) addresses: &'d [Address],
}

impl<'d> Names<'d> {
    pub(super) fn new(
        interface: &Interface<'_>,
        accounts: Vec<String>,
        addresses: &'d [Address],
    ) -> Result<Self, DecompileError> {
        let text = |name| interface.text(name).map_err(DecompileError::from).and_then(utf8).map(str::to_owned);

        Ok(Self {
            inputs: interface.inputs()?.iter().map(|input| text(input.name)).collect::<Result<_, _>>()?,
            outputs: interface.outputs()?.iter().map(|output| text(output.name)).collect::<Result<_, _>>()?,
            landed: interface.landed_outputs()?.iter().map(|output| text(output.name)).collect::<Result<_, _>>()?,
            accounts,
            addresses,
        })
    }

    /// A reference such as `{inputs.amount}`. An address or a literal has no reference.
    pub(super) fn reference(&self, value: ValueRef) -> Result<String, DecompileError> {
        let index = value.index;

        match value.source {
            ValueSource::Input => scoped("inputs", &self.inputs, index),
            ValueSource::IntentInterface | ValueSource::IntentImplementation => {
                let part = if value.source == ValueSource::IntentInterface { "interface" } else { "implementation" };
                let name = scoped("inputs", &self.inputs, index)?;

                Ok(format!("{}.{part}}}", name.trim_end_matches('}')))
            }
            ValueSource::Output => scoped("outputs", &self.outputs, index),
            ValueSource::Account => scoped("accounts", &self.accounts, index),
            ValueSource::Payer => PAYERS
                .get(usize::from(index))
                .map(|payer| format!("{{payers.{payer}}}"))
                .ok_or(DecompileError::Spec(SpecError::BadIndex)),
            ValueSource::Bumps if index == 0 => Ok("{builder.bumps}".to_owned()),
            ValueSource::StatedBuild if index == 0 => Ok("{builder.intent}".to_owned()),
            ValueSource::StatedBuild => Err(DecompileError::Spec(SpecError::BadIndex)),
            ValueSource::Bumps => Err(DecompileError::Spec(SpecError::BadIndex)),
            ValueSource::Address
            | ValueSource::Literal
            | ValueSource::None
            | ValueSource::StepOutput
            | ValueSource::StepFact => {
                Err(DecompileError::Unrepresentable("an address, a literal, or nothing where a reference must be"))
            }
        }
    }

    /// A reference, or the base58 text of an address from the addresses table.
    pub(super) fn value(&self, value: ValueRef) -> Result<String, DecompileError> {
        match value.source {
            ValueSource::Address => self.address(value.index),
            ValueSource::None
            | ValueSource::Input
            | ValueSource::Output
            | ValueSource::Payer
            | ValueSource::Account
            | ValueSource::Literal
            | ValueSource::Bumps
            | ValueSource::StepOutput
            | ValueSource::StepFact
            | ValueSource::IntentInterface
            | ValueSource::IntentImplementation
            | ValueSource::StatedBuild => self.reference(value),
        }
    }

    pub(super) fn address(&self, index: u8) -> Result<String, DecompileError> {
        self.addresses.get(usize::from(index)).map(base58).ok_or(DecompileError::Spec(SpecError::BadIndex))
    }

    /// An account's name, as an instruction's account list or an output binding writes it.
    pub(super) fn account(&self, index: u8) -> Result<&str, DecompileError> {
        unique_name(&self.accounts, index)
    }

    /// `{accounts.vault}`.
    pub(super) fn account_reference(&self, index: u8) -> Result<String, DecompileError> {
        scoped("accounts", &self.accounts, index)
    }

    pub(super) fn output(&self, index: u8) -> Result<&str, DecompileError> {
        unique_name(&self.outputs, index)
    }

    /// Turns `{i3}` back into `{inputs.amount}`. The compiler writes literal braces as `{{` and `}}`,
    /// and a template keeps them so.
    pub(super) fn template(&self, template: Template<'_>) -> Result<String, DecompileError> {
        template.parts().try_fold(String::with_capacity(template.as_bytes().len()), |mut text, part| {
            match part.map_err(|_| DecompileError::BadTemplate)? {
                TemplatePart::Literal(literal) => text.push_str(literal),
                TemplatePart::Brace(brace) => text.extend([brace, brace]),
                TemplatePart::Placeholder(placeholder) => text.push_str(&self.placeholder(placeholder)?),
            }

            Ok(text)
        })
    }

    /// `{e.<path>}` is a field of a condition's event, and `{l3}` is landed output 3.
    fn placeholder(&self, placeholder: Placeholder<'_>) -> Result<String, DecompileError> {
        let value = |source, index| self.reference(ValueRef { source, index });

        match placeholder {
            Placeholder::Event(path) => Ok(format!("{{event.{path}}}")),
            Placeholder::Landed(index) => scoped("landed", &self.landed, index),
            Placeholder::Input(index) => value(ValueSource::Input, index),
            Placeholder::Output(index) => value(ValueSource::Output, index),
            Placeholder::Payer(role) => value(ValueSource::Payer, role.index()),
            Placeholder::Account(index) => value(ValueSource::Account, index),
        }
    }
}

/// A reference resolves a name to its first entry, so a name that an earlier entry also uses
/// cannot name this entry.
fn unique_name(names: &[String], index: u8) -> Result<&str, DecompileError> {
    let position = usize::from(index);
    let name = names.get(position).ok_or(DecompileError::Spec(SpecError::BadIndex))?;

    if names.iter().position(|known| known == name) != Some(position) {
        return Err(DecompileError::Unrepresentable("a reference to a name that an earlier entry also uses"));
    }

    Ok(name)
}

fn scoped(scope: &str, names: &[String], index: u8) -> Result<String, DecompileError> {
    let name = unique_name(names, index)?;

    if !is_name(name) {
        return Err(DecompileError::Unrepresentable(
            "a reference to a name that is empty or has a character other than a letter, a digit, or `_`",
        ));
    }

    Ok(format!("{{{scope}.{name}}}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sdp_intents_spec::TemplateScope;

    impl Names<'_> {
        fn text(&self, bytes: &[u8]) -> Result<String, DecompileError> {
            self.template(Template::parse(bytes, TemplateScope::CONDITION).map_err(|_| DecompileError::BadTemplate)?)
        }

        fn accounts_text(&self, bytes: &[u8]) -> Result<String, DecompileError> {
            let template =
                Template::parse(bytes, TemplateScope::VALUES_AND_ACCOUNTS).map_err(|_| DecompileError::BadTemplate)?;

            self.template(template)
        }
    }

    fn names(accounts: &[&str]) -> Names<'static> {
        Names {
            inputs: vec!["amount".to_owned()],
            outputs: Vec::new(),
            landed: vec!["paid".to_owned()],
            accounts: accounts.iter().map(|name| (*name).to_owned()).collect(),
            addresses: &[],
        }
    }

    #[test]
    fn a_template_gets_its_names_and_keeps_its_escapes() {
        let names = names(&["vault"]);

        assert_eq!(names.accounts_text(b"{{x}} {i0} to {a0}").unwrap(), "{{x}} {inputs.amount} to {accounts.vault}");
        assert_eq!(names.text(b"{p1}").unwrap(), "{payers.rent}");
        assert_eq!(names.text(b"{e.amounts.shares} {l0}").unwrap(), "{event.amounts.shares} {landed.paid}");
    }

    #[test]
    fn refuses_a_placeholder_that_templates_do_not_have() {
        let names = names(&[]);

        assert_eq!(names.text(b"{x0}"), Err(DecompileError::BadTemplate));
        assert_eq!(names.text(b"{i01}"), Err(DecompileError::BadTemplate));
        assert_eq!(names.text(b"a } b"), Err(DecompileError::BadTemplate));
        assert_eq!(names.text(b"{i0"), Err(DecompileError::BadTemplate));
        assert_eq!(names.text(b"{i1}"), Err(DecompileError::Spec(SpecError::BadIndex)));
    }

    #[test]
    fn refuses_a_reference_that_resolves_to_an_earlier_entry() {
        let names = names(&["vault", "vault", "my-vault", ""]);

        assert!(names.accounts_text(b"{a0}").is_ok());
        assert!(matches!(names.accounts_text(b"{a1}"), Err(DecompileError::Unrepresentable(_))));
        assert!(matches!(names.accounts_text(b"{a2}"), Err(DecompileError::Unrepresentable(_))));
        assert!(matches!(names.accounts_text(b"{a3}"), Err(DecompileError::Unrepresentable(_))));
        assert_eq!(names.account(2), Ok("my-vault"));
    }
}
