//! The signer's own labels in an intent's message (`DESIGN.md`, 4.5). Only the signer's book labels
//! an address, because a list that another party can change could rename a worthless mint `USDC`.
//!
//! A message renders with every entry of the book as a name, ahead of the derived names, so a
//! signer's label wins. It applies to nested messages too, such as a multisig vote's transaction.
//! An entry whose address the text never prints changes nothing. So the registry, which applies
//! only the hinted entries, renders the same text when the hints hold every entry whose label the
//! text holds. A label that appears by chance costs a hint and changes no text.

use sdp_intents_engine::Chain;
use sdp_intents_render::Name;
use sdp_intents_spec::labels::Labels;
use sdp_intents_spec::Address;

use crate::PlanError;

/// Every entry of the signer's book as a name, in entry order. A signer with no book yet has none.
/// `book` must be the list of the empty name of one of `signers`, which the registry keeps at the
/// address that it derives from the owner. A request names the book, so any other list fails, and
/// no caller can print a label that a third party chose.
pub(crate) fn book_names<C: Chain>(
    chain: &C,
    book: Option<&Address>,
    signers: &[Address],
) -> Result<Vec<Name>, PlanError> {
    let Some((book, account)) = book.and_then(|book| Some((book, chain.account(book)?))) else {
        return Ok(Vec::new());
    };

    if *account.owner != crate::REGISTRY_PROGRAM || account.data.is_empty() {
        return Ok(Vec::new());
    }

    let labels = Labels::parse(account.data).map_err(|_| PlanError::NotABook(*book))?;
    let owner = labels.header.owner;
    let own = sdp_intents_registry_client::labels_address(&owner, "").is_ok_and(|derived| derived == *book);

    if !own || !signers.contains(&owner) {
        return Err(PlanError::NotTheSignersBook(*book));
    }

    labels
        .entries
        .iter()
        .map(|entry| {
            let label = entry.label().map_err(|_| PlanError::NotABook(*book))?;

            Ok(Name { address: entry.address, label: label.to_owned() })
        })
        .collect()
}

/// The hints for `text`, which rendered with `names` from [`book_names`]: each entry whose label
/// the text holds. `None` when it holds none, and the plan then passes no book.
pub(crate) fn planned_labels(book: Option<&Address>, names: &[Name], text: &str) -> Option<PlannedLabels> {
    let hints: Vec<u16> =
        names.iter().zip(0u16..).filter(|(name, _)| text.contains(name.label.as_str())).map(|(_, hint)| hint).collect();

    let book = *book?;

    (!hints.is_empty()).then_some(PlannedLabels { book, hints })
}

/// The book that an intent's message took labels from, and the index of each entry that it used.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedLabels {
    pub book: Address,
    pub hints: Vec<u16>,
}

impl PlannedLabels {
    /// The `labels` argument of `check_intent_message` and `check_intent_digest`: the book, then
    /// each hint as a `u16`. Empty when the message uses no label.
    pub fn check_argument(labels: Option<&Self>) -> Vec<u8> {
        labels.map_or_else(Vec::new, |labels| {
            labels.book.0.iter().copied().chain(labels.hints.iter().flat_map(|hint| hint.to_le_bytes())).collect()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hints_each_entry_whose_label_the_text_holds() {
        let names = [
            Name { address: Address([1; 32]), label: "USDC".to_owned() },
            Name { address: Address([2; 32]), label: "Bob".to_owned() },
        ];
        let book = Address([9; 32]);

        let labels = planned_labels(Some(&book), &names, "transfer 1 of USDC to someone").unwrap();
        assert_eq!(labels.hints, [0]);
        assert_eq!(PlannedLabels::check_argument(Some(&labels)).len(), 34);
        assert!(planned_labels(Some(&book), &names, "nothing").is_none());
        assert!(planned_labels(None, &names, "USDC").is_none());
    }
}
