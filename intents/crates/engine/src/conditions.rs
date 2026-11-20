//! The postconditions of an intent, the interface's then the implementation's, with their values
//! resolved, then the standing rule of `DESIGN.md`, 4.5, rule 3: no authority of a signer input's
//! accounts changes. The planner checks them in simulation, and the Lighthouse assertions check them
//! onchain, so both read them from here.

use sdp_intents_spec::wire::PostConditionV1;
use sdp_intents_spec::{Address, CheckKind, SpecError, ValueRef, ValueSource, ValueType};

use crate::borsh::{unsigned, value_len};
use crate::{EngineError, Recipe};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Condition {
    Outflow {
        from: Address,
        mint: Address,
        max: u128,
    },
    Inflow {
        to: Address,
        mint: Address,
        min: u128,
    },
    NoOtherOutflows {
        from: Address,
    },
    NoAuthorityChange {
        owner: Address,
    },
    /// Every top-level instruction invokes a listed program. No account state shows it.
    InvokesOnly,
    /// After the span, each of `from`'s token accounts of `mint` names `to` as its delegate, for at
    /// most `max`. It is the one authority change that rule 3 then allows on those accounts.
    Delegates {
        from: Address,
        mint: Address,
        to: Address,
        max: u128,
    },
    /// After the span, no token account of `from` of `mint` has a delegate.
    NoDelegate {
        from: Address,
        mint: Address,
    },
}

/// The document whose address table a value with source `Address` indexes.
#[derive(Clone, Copy)]
pub(crate) enum Table {
    Interface,
    Implementation,
}

#[derive(Clone, Copy)]
pub(crate) struct ConditionValues<'r, 'a> {
    pub(crate) recipe: &'r Recipe<'a>,
    pub(crate) outputs: &'r [u8],
}

impl<'a> Recipe<'a> {
    /// `outputs` holds the interface's outputs in borsh, as a builder returns them.
    pub fn conditions<'r>(
        &'r self,
        outputs: &'r [u8],
    ) -> Result<impl Iterator<Item = Result<Condition, EngineError>> + 'r, EngineError> {
        let interface = self.interface().post_conditions()?.iter().map(|check| (check, Table::Interface));
        let implementation =
            self.implementation().post_conditions()?.iter().map(|check| (check, Table::Implementation));
        let values = ConditionValues { recipe: self, outputs };
        let stated = interface.chain(implementation).map(move |(check, table)| values.condition(check, table));

        Ok(stated.chain(self.signer_authorities()?))
    }

    /// The conditions that a check onchain enforces: each one that reads no private input, because
    /// the registry never sees a private value (`crate::private`). The spender's wallet checks
    /// the others against the spend it builds.
    pub fn onchain_conditions<'r>(
        &'r self,
        outputs: &'r [u8],
    ) -> Result<impl Iterator<Item = Result<Condition, EngineError>> + 'r, EngineError> {
        let private = self.private_inputs()?;
        let interface = self.interface().post_conditions()?.iter().map(|check| (check, Table::Interface));
        let implementation =
            self.implementation().post_conditions()?.iter().map(|check| (check, Table::Implementation));
        let values = ConditionValues { recipe: self, outputs };
        let stated = interface
            .chain(implementation)
            .filter(move |(check, _)| !reads_private(check, private))
            .map(move |(check, table)| values.condition(check, table));

        Ok(stated.chain(self.signer_authorities()?))
    }

    /// A `NoAuthorityChange` for each signer input that the intent holds, whether or not a
    /// postcondition states it. An optional signer that is present signs as a required one does.
    pub fn signer_authorities<'r>(
        &'r self,
    ) -> Result<impl Iterator<Item = Result<Condition, EngineError>> + 'r, EngineError> {
        Ok(self.present_signer_inputs()?.map(|owner| Ok(Condition::NoAuthorityChange { owner: owner? })))
    }

    /// The address of each signer input that the intent holds, in interface order. An optional
    /// signer that the intent leaves out names no signer. Every rule about the signer inputs reads
    /// them here.
    pub fn present_signer_inputs(
        &self,
    ) -> Result<impl Iterator<Item = Result<Address, EngineError>> + '_, EngineError> {
        let inputs = self.interface().inputs()?;
        let signers = inputs.iter().zip(0u8..).filter(|(input, _)| input.signer());
        let present = move |(input, index): (&sdp_intents_spec::wire::InputV1, u8)| {
            let bytes = self.intent().input(index)?;

            match (input.optional(), bytes.split_first()) {
                (false, _) => to_address(bytes).map(Some),
                (true, Some((0, []))) => Ok(None),
                (true, Some((1, value))) => to_address(value).map(Some),
                (true, _) => Err(EngineError::BadCondition),
            }
        };

        Ok(signers.map(present).filter_map(Result::transpose))
    }
}

impl ConditionValues<'_, '_> {
    fn condition(&self, check: &PostConditionV1, table: Table) -> Result<Condition, EngineError> {
        let [first, second, third] = check.args.map(ValueRef::try_from);
        let address = |value: Result<ValueRef, SpecError>| self.address(value?, table);

        Ok(match CheckKind::try_from(check.check)? {
            CheckKind::Outflow => {
                Condition::Outflow { from: address(first)?, mint: address(second)?, max: self.integer(third?)? }
            }
            CheckKind::Inflow => {
                Condition::Inflow { to: address(first)?, mint: address(second)?, min: self.integer(third?)? }
            }
            CheckKind::NoOtherOutflows => Condition::NoOtherOutflows { from: address(first)? },
            CheckKind::NoAuthorityChange => Condition::NoAuthorityChange { owner: address(first)? },
            CheckKind::InvokesOnly => Condition::InvokesOnly,
            CheckKind::Delegates => Condition::Delegates {
                from: address(first)?,
                mint: address(second)?,
                to: self.address(ValueRef::try_from(check.delegate())?, table)?,
                max: self.integer(third?)?,
            },
            CheckKind::NoDelegate => Condition::NoDelegate { from: address(first)?, mint: address(second)? },
            CheckKind::NoOutflow => Condition::Outflow { from: address(first)?, mint: address(second)?, max: 0 },
        })
    }

    pub(crate) fn address(&self, value: ValueRef, table: Table) -> Result<Address, EngineError> {
        let recipe = self.recipe;
        let index = value.index;

        match value.source {
            ValueSource::Input => to_address(self.input(index)?.bytes),
            ValueSource::Output => to_address(self.output(index)?.bytes),
            ValueSource::Payer if index == 0 => Ok(*recipe.payers().fee),
            ValueSource::Payer => Ok(*recipe.payers().rent),
            ValueSource::Account => recipe.address(index).copied().ok_or(EngineError::Unresolved { account: index }),
            ValueSource::Address => {
                let addresses = match table {
                    Table::Interface => recipe.interface().addresses()?,
                    Table::Implementation => recipe.implementation().addresses()?,
                };

                addresses.get(usize::from(index)).copied().ok_or(EngineError::BadCondition)
            }
            ValueSource::None
            | ValueSource::Literal
            | ValueSource::Bumps
            | ValueSource::StepOutput
            | ValueSource::StepFact
            | ValueSource::IntentInterface
            | ValueSource::IntentImplementation
            | ValueSource::StatedBuild => Err(EngineError::BadCondition),
        }
    }

    /// An unsigned integer input or output.
    fn integer(&self, value: ValueRef) -> Result<u128, EngineError> {
        let typed = match value.source {
            ValueSource::Input => self.input(value.index)?,
            ValueSource::Output => self.output(value.index)?,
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
            | ValueSource::StatedBuild => return Err(EngineError::BadCondition),
        };

        if typed.value_type.array {
            return Err(EngineError::BadCondition);
        }

        unsigned(typed.value_type.base, typed.bytes).ok_or(EngineError::BadCondition)
    }

    /// A present input without its option tag. `Recipe::bind` checked that it holds its type.
    fn input(&self, index: u8) -> Result<TypedBytes<'_>, EngineError> {
        let inputs = self.recipe.interface().inputs()?;
        let input = inputs.get(usize::from(index)).ok_or(EngineError::BadCondition)?;
        let bytes = self.recipe.intent().input(index)?;
        let bytes = match (input.optional(), bytes.split_first()) {
            (false, _) => bytes,
            (true, Some((1, value))) => value,
            (true, _) => return Err(EngineError::BadCondition),
        };

        Ok(TypedBytes { value_type: input.value_type()?, bytes })
    }

    /// Output `index`, after the outputs before it.
    fn output(&self, index: u8) -> Result<TypedBytes<'_>, EngineError> {
        let mut rest = self.outputs;

        for (output, position) in self.recipe.interface().outputs()?.iter().zip(0u8..) {
            let value_type = output.value_type()?;
            let len = value_len(value_type, rest).ok_or(EngineError::BadCondition)?;
            let (bytes, after) = rest.split_at_checked(len).ok_or(EngineError::BadCondition)?;

            if position == index {
                return Ok(TypedBytes { value_type, bytes });
            }

            rest = after;
        }

        Err(EngineError::BadCondition)
    }
}

struct TypedBytes<'b> {
    value_type: ValueType,
    bytes: &'b [u8],
}

fn to_address(bytes: &[u8]) -> Result<Address, EngineError> {
    bytes.try_into().map(Address).map_err(|_| EngineError::BadCondition)
}

/// Whether a postcondition reads an input that `private` marks.
fn reads_private(check: &PostConditionV1, private: u64) -> bool {
    let delegate = ValueRef::try_from(check.delegate());
    let mut values = check.args.iter().map(|arg| ValueRef::try_from(*arg)).chain([delegate]);

    values.any(|value| value.is_ok_and(|value| crate::private::is_private(value, private)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::*;

    /// The interface's postconditions, then the implementation's, then rule 3 for the signer input
    /// `from`.
    #[test]
    fn resolves_the_conditions_of_a_transfer() {
        let compiled = Compiled::compile(SYSTEM_TRANSFER, INTENT_SYSTEM_TRANSFER);
        let recipe = compiled.recipe().unwrap();

        let conditions: Vec<_> = recipe.conditions(&[]).unwrap().collect::<Result<_, _>>().unwrap();

        assert_eq!(
            conditions,
            [
                Condition::Outflow { from: address(FROM), mint: Address::default(), max: 250_000_000 },
                Condition::NoOtherOutflows { from: address(FROM) },
                Condition::Inflow { to: address(TO), mint: Address::default(), min: 250_000_000 },
                Condition::NoAuthorityChange { owner: address(FROM) },
            ]
        );
    }

    /// An optional signer that the intent holds signs as a required one, so rule 3 keeps its
    /// authorities too, and an absent one names no signer (F32).
    #[test]
    fn rule_3_keeps_the_authorities_of_a_present_optional_signer() {
        let interface = TOKEN_TRANSFER.replace(
            r#"{ "name": "memo", "type": "string", "optional": true }"#,
            r#"{ "name": "cosigner", "type": "address", "signer": true, "optional": true }"#,
        );
        // A remote recipe uses every input, so the intent may hold the optional signer.
        let implementation = r#"{ "spec": "sdp-intents@1.0", "kind": "implementation", "id": "solana.org/remote-transfer",
          "version": "1.0.0", "cluster": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
          "implements": "solana.org/token.transfer@^1", "message": "transfer {inputs.amount} of {inputs.mint} to {inputs.to}",
          "recipe": { "kind": "remote", "url": "https://example.invalid/transfer", "returns": "instructions" },
          "postConditions": [{ "invokesOnly": ["11111111111111111111111111111111"], "message": "only System instructions run" }] }"#;
        let intent =
            INTENT_SYSTEM_TRANSFER.replace("solana.org/system.token.transfer@^1", "solana.org/remote-transfer@^1");
        let cosigner = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWN";
        let with =
            intent.replace(r#""amount": "250000000""#, &format!(r#""amount": "250000000", "cosigner": "{cosigner}""#));
        let rule_3 = |intent: &str| {
            let compiled = Compiled::compile_with_interface(&interface, implementation, intent);
            let recipe = compiled.recipe().unwrap();
            let owners: Vec<_> = recipe.present_signer_inputs().unwrap().collect::<Result<_, _>>().unwrap();

            owners
        };

        assert_eq!(rule_3(&with), [address(FROM), address(cosigner)]);
        assert_eq!(rule_3(&intent), [address(FROM)]);
    }
}
