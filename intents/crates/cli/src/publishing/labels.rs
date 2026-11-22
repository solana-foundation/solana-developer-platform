use sdp_intents_registry_client::{self as registry, LabelEntry};

use sdp_intents_spec::labels::Labels;
use sdp_intents_spec::Address;

use crate::labels::LabelsList;
use crate::lint::publisher;

use super::{step, Step, Sync};
const LIST_BATCH: usize = 8;
impl Sync<'_> {
    pub(super) fn list_steps(&self, list: &LabelsList) -> Result<Vec<Step>, String> {
        let owner = publisher(&list.organization);
        let held = match self.accounts.get(&list_address(list)?) {
            Some(account) => held_entries(&account.data)?,
            None => Vec::new(),
        };

        let ListChanges { removed, added } = list_changes(&held, &list.entries);
        let id = format!("{}/{}", list.organization, list.name);

        let removals = removed.chunks(LIST_BATCH).map(|chunk| {
            let instruction = registry::remove_labels(&self.authority, &self.authority, &owner, &list.name, chunk)
                .map_err(|error| error.to_string())?;

            Ok(step(format!("remove {} labels from {id}", chunk.len()), vec![instruction]))
        });
        let additions = added.chunks(LIST_BATCH).map(|chunk| {
            let instruction = registry::add_labels(&self.authority, &self.authority, &owner, &list.name, chunk)
                .map_err(|error| error.to_string())?;

            Ok(step(format!("label {} addresses in {id}", chunk.len()), vec![instruction]))
        });

        removals.chain(additions).collect()
    }
}
/// The removals, which run first, and the adds that make a held list the wanted one.
pub(super) struct ListChanges {
    pub(super) removed: Vec<Address>,
    pub(super) added: Vec<LabelEntry>,
}

/// The registry refuses an add of a label that another address holds at that moment, so every held
/// entry that differs from the file goes first. Each held entry left is then one that the file
/// states, the file holds each label once, and no add in any order meets a label that another
/// address holds.
pub(super) fn list_changes(held: &[LabelEntry], wanted: &[LabelEntry]) -> ListChanges {
    ListChanges {
        removed: held.iter().filter(|entry| !wanted.contains(entry)).map(|entry| entry.address).collect(),
        added: wanted.iter().filter(|entry| !held.contains(entry)).cloned().collect(),
    }
}

pub(super) fn list_address(list: &LabelsList) -> Result<Address, String> {
    registry::labels_address(&publisher(&list.organization), &list.name).map_err(|error| error.to_string())
}

/// The entries that a list account holds, with their kinds as text.
fn held_entries(data: &[u8]) -> Result<Vec<LabelEntry>, String> {
    let labels = Labels::parse(data).map_err(|error| format!("a labels list does not parse: {error}"))?;

    labels
        .entries
        .iter()
        .map(|entry| {
            let label = entry.label().map_err(|error| error.to_string())?.to_owned();
            let kind = labels.kind(entry).map_err(|error| error.to_string())?.to_owned();

            Ok(LabelEntry { address: entry.address, label, kind })
        })
        .collect()
}
