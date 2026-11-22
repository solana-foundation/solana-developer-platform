use sdp_intents_engine::Recipe;
use sdp_intents_spec::{Address, BaseType, SpecError};

use crate::PlanError;

pub(crate) fn input_accounts(recipe: &Recipe<'_>) -> Result<Vec<Address>, PlanError> {
    let inputs = recipe.interface().inputs()?;
    let addresses = inputs
        .iter()
        .enumerate()
        .map(|(index, input)| {
            let value_type = input.value_type()?;
            if !matches!(value_type.base, BaseType::Address | BaseType::Mint) {
                return Ok(Vec::new());
            }

            let index = u8::try_from(index).map_err(|_| SpecError::TooLarge)?;
            let bytes = recipe.intent().input(index)?;
            let bytes = match (input.optional(), bytes) {
                (true, [0]) => return Ok(Vec::new()),
                (true, [1, bytes @ ..]) => bytes,
                (true, _) => return Err(SpecError::LengthMismatch),
                (false, bytes) => bytes,
            };
            let bytes = if value_type.array { bytes.get(4..).ok_or(SpecError::Truncated)? } else { bytes };
            let (keys, _) = bytes.as_chunks::<32>();

            Ok(keys.iter().copied().map(Address).collect())
        })
        .collect::<Result<Vec<_>, SpecError>>()?;

    Ok(addresses.into_iter().flatten().collect())
}
