//! The checks that `Interface::parse` runs. After them, every accessor of the view returns `Ok`.

use super::view::Interface;
use super::wire::{
    InputV1, InterfaceExtensionV1, InterfaceLandedV1, InterfaceSuggestionsV1, LandedOutputV1, OutputV1, INPUT_OPTIONAL,
    INPUT_SIGNER, INTERFACE_READ, INTERFACE_SETTLES_LATER,
};
use crate::counts::Counts;
use crate::{
    BaseType, CheckKind, PostConditionV1, SpecError, ValueRef, ValueSource, ValueType, EXTENSION_MINOR, LANDED_MINOR,
    SUGGESTIONS_MINOR,
};

impl Interface<'_> {
    pub(super) fn validate(&self) -> Result<(), SpecError> {
        crate::name::check_id_part(self.name()?)?;

        let inputs = self.inputs()?;
        let outputs = self.outputs()?;
        let counts = Counts {
            inputs: Some(inputs.len()),
            outputs: Some(outputs.len()),
            accounts: 0,
            addresses: self.addresses()?.len(),
            literals: self.literals()?.len(),
            bumps: false,
        };

        self.display()?.check(counts)?;
        inputs.iter().try_for_each(|input| self.check_input(counts, input))?;
        outputs.iter().try_for_each(|output| self.check_output(output))?;

        let stated =
            inputs.iter().filter(|input| input.value_type().is_ok_and(|kind| kind.base == BaseType::StatedIntent));

        if stated.count() > 1 {
            return Err(SpecError::BadCode);
        }

        self.post_conditions()?.iter().try_for_each(|condition| self.check_post_condition(counts, condition))?;
        self.check_read()?;
        self.check_output_displays(counts)?;
        self.check_landed_outputs(counts)?;
        self.literals()?.iter().try_for_each(|literal| {
            if matches!(ValueType::try_from(literal.value_type)?.base, BaseType::Intent | BaseType::StatedIntent) {
                return Err(SpecError::BadCode);
            }

            self.text(literal.bytes).map(|_| ())
        })
    }

    /// A read moves nothing and no one signs it, so it has no postcondition, no signer, and no
    /// settlement. Its outputs are what it reads, so it has at least one, and no intent output.
    fn check_read(&self) -> Result<(), SpecError> {
        let flags = self.fixed().flags;

        if flags & !(INTERFACE_SETTLES_LATER | INTERFACE_READ) != 0 {
            return Err(SpecError::BadCode);
        }

        if !self.is_read() {
            return Ok(());
        }

        let outputs = self.outputs()?;
        let intent_output =
            outputs.iter().any(|output| output.value_type().is_ok_and(|kind| kind.base == BaseType::Intent));
        let fits = !self.settles_later()
            && self.post_conditions()?.is_empty()
            && !self.inputs()?.iter().any(InputV1::signer)
            && !outputs.is_empty()
            && !intent_output;

        if !fits {
            return Err(SpecError::BadCode);
        }

        Ok(())
    }

    /// The extension needs spec 1.1, and names one display for each output.
    fn check_output_displays(&self, counts: Counts) -> Result<(), SpecError> {
        let Some(extension) = self.extension_fields()? else { return Ok(()) };
        let outputs = self.outputs()?;

        if self.fixed().header.spec_minor < EXTENSION_MINOR
            || usize::from(extension.output_amount_mints.count) != outputs.len()
        {
            return Err(SpecError::BadCode);
        }

        outputs.iter().zip(0u8..).try_for_each(|(output, index)| {
            self.check_amount_mint(counts, output.value_type()?, self.output_amount_mint(index)?)
        })
    }

    /// From spec 1.3 the extension holds the output displays and the landed outputs, and nothing
    /// else. A landed output is a scalar of fixed size, and a read reports none.
    fn check_landed_outputs(&self, counts: Counts) -> Result<(), SpecError> {
        let minor = self.fixed().header.spec_minor;
        let landed_len =
            core::mem::size_of::<InterfaceExtensionV1>().saturating_add(core::mem::size_of::<InterfaceLandedV1>());
        let expected_len = match minor >= SUGGESTIONS_MINOR {
            true => landed_len.saturating_add(core::mem::size_of::<InterfaceSuggestionsV1>()),
            false => landed_len,
        };
        let extension_len = usize::from(self.fixed().header.extension_len.get());

        if minor >= LANDED_MINOR && extension_len != expected_len {
            return Err(SpecError::BadCode);
        }

        self.check_input_kinds(counts)?;

        let landed = self.landed_outputs()?;

        if self.is_read() && !landed.is_empty() {
            return Err(SpecError::BadCode);
        }

        landed.iter().try_for_each(|output| self.check_landed_output(counts, output))
    }

    /// Each input names one kind at most, as a kind of a labels list spells it.
    fn check_input_kinds(&self, counts: Counts) -> Result<(), SpecError> {
        if let Some(suggestions) = self.suggestions()? {
            core::str::from_utf8(self.text(suggestions.name)?).map_err(|_| SpecError::BadCode)?;
        }

        let kinds = self.input_kinds()?;
        let inputs = counts.inputs.unwrap_or_default();

        kinds.iter().enumerate().try_for_each(|(position, entry)| {
            let repeated = kinds.iter().skip(position.saturating_add(1)).any(|other| other.input == entry.input);
            let text = core::str::from_utf8(self.text(entry.kind)?).map_err(|_| SpecError::BadCode)?;

            match usize::from(entry.input) < inputs && !repeated && crate::labels::check_kind(text).is_ok() {
                true => Ok(()),
                false => Err(SpecError::BadIndex),
            }
        })
    }

    fn check_landed_output(&self, counts: Counts, output: &LandedOutputV1) -> Result<(), SpecError> {
        self.text(output.name)?;
        let value_type = output.value_type()?;

        if value_type.fixed_len().is_none() {
            return Err(SpecError::BadCode);
        }

        self.check_amount_mint(counts, value_type, output.amount_mint()?)
    }

    /// An `amount` display names a mint for an integer, so the display can place the decimal point.
    fn check_input(&self, counts: Counts, input: &InputV1) -> Result<(), SpecError> {
        if input.flags & !(INPUT_SIGNER | INPUT_OPTIONAL) != 0 {
            return Err(SpecError::BadCode);
        }

        self.text(input.name)?;
        let value_type = input.value_type()?;
        let amount_mint = input.amount_mint()?;

        let stated_intent = value_type.base == BaseType::StatedIntent;

        if value_type.base == BaseType::Intent || (stated_intent && (value_type.array || input.optional())) {
            return Err(SpecError::BadCode);
        }

        self.check_amount_mint(counts, value_type, amount_mint)
    }

    fn check_amount_mint(&self, counts: Counts, value_type: ValueType, amount_mint: ValueRef) -> Result<(), SpecError> {
        if amount_mint.source == ValueSource::None {
            return Ok(());
        }

        counts.check_value(amount_mint)?;

        let mint_type = match amount_mint.source {
            ValueSource::Input => self.inputs()?.get(usize::from(amount_mint.index)).map(InputV1::value_type),
            ValueSource::Output => self.outputs()?.get(usize::from(amount_mint.index)).map(OutputV1::value_type),
            ValueSource::None
            | ValueSource::Payer
            | ValueSource::Account
            | ValueSource::Address
            | ValueSource::Literal
            | ValueSource::Bumps
            | ValueSource::StepOutput
            | ValueSource::StepFact
            | ValueSource::IntentInterface
            | ValueSource::IntentImplementation
            | ValueSource::StatedBuild => None,
        }
        .ok_or(SpecError::BadIndex)??;

        if mint_type.base != BaseType::Mint || value_type.array || !value_type.base.is_unsigned() {
            return Err(SpecError::BadIndex);
        }

        Ok(())
    }

    /// An intent output is one intent, never a list of them.
    fn check_output(&self, output: &OutputV1) -> Result<(), SpecError> {
        self.text(output.name)?;

        match output.value_type()? {
            ValueType { base: BaseType::Intent, array: true } | ValueType { base: BaseType::StatedIntent, .. } => {
                Err(SpecError::BadCode)
            }
            _ => Ok(()),
        }
    }

    fn check_post_condition(&self, counts: Counts, condition: &PostConditionV1) -> Result<(), SpecError> {
        self.post_condition_message(condition)?.check(counts)?;

        match CheckKind::try_from(condition.check)? {
            CheckKind::InvokesOnly => return Err(SpecError::BadCode),
            CheckKind::Delegates => counts.check_value(condition.delegate().try_into()?)?,
            _ if condition.programs.count != 0 => return Err(SpecError::BadCode),
            CheckKind::Outflow
            | CheckKind::Inflow
            | CheckKind::NoOtherOutflows
            | CheckKind::NoAuthorityChange
            | CheckKind::NoDelegate
            | CheckKind::NoOutflow => {}
        }

        condition.args.iter().try_for_each(|arg| counts.check_value((*arg).try_into()?))
    }
}

#[cfg(test)]
mod tests {
    use crate::test_support::InterfaceFixture;
    use crate::{CheckKind, Interface, SpecError, ValueRefV1};

    #[test]
    fn refuses_an_amount_display_whose_mint_is_not_a_mint() {
        let mut fixture = InterfaceFixture::token_transfer();
        fixture.inputs.get_mut(3).unwrap().amount_mint = ValueRefV1 { source: 1, index: 1 };

        assert_eq!(Interface::parse(&fixture.build()).err(), Some(SpecError::BadIndex));
    }

    #[test]
    fn refuses_invokes_only_in_an_interface() {
        let mut fixture = InterfaceFixture::token_transfer();
        fixture.post_conditions.first_mut().unwrap().check = CheckKind::InvokesOnly.into();

        assert_eq!(Interface::parse(&fixture.build()).err(), Some(SpecError::BadCode));
    }

    #[test]
    fn refuses_a_condition_on_an_input_that_does_not_exist() {
        let mut fixture = InterfaceFixture::token_transfer();
        fixture.post_conditions.first_mut().unwrap().args[0] = ValueRefV1 { source: 1, index: 9 };

        assert_eq!(Interface::parse(&fixture.build()).err(), Some(SpecError::BadIndex));
    }
}
