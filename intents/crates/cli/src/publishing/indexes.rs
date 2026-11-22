use sdp_intents_client::json::base58;
use sdp_intents_compiler::Id;
use sdp_intents_registry_client::{Deprecation, IndexChange, IndexView};

use sdp_intents_spec::Address;

use crate::lint::publisher;
use crate::settings::IndexSettings;
use crate::tree::Kind;

use super::{document_kind, index_of, step, Step, Sync};
impl Sync<'_> {
    /// The head, then the authorities, that the index file states.
    pub(super) fn index_tail(&self, kind: Kind, id: &Id) -> Result<Vec<Step>, String> {
        let Some(settings) = self.index_settings(kind, id) else { return Ok(Vec::new()) };
        let index = index_of(document_kind(kind), id)?;
        let view = self.index(&index)?;
        let change = self.change(id, index);

        let current_head = view.as_ref().and_then(IndexView::head);
        let head = settings
            .head
            .filter(|head| current_head != Some(*head))
            .map(|head| step(format!("set the head of {id} to {}", head), vec![change.set_head(&head)]));

        let update = view.as_ref().map_or(Address::default(), |view| *view.update_authority());
        let update_step = (update != settings.update_authority).then(|| {
            let description = format!("move the update authority of {id} to {}", base58(&settings.update_authority));

            step(description, vec![change.set_update_authority(&settings.update_authority)])
        });

        let approve = view.as_ref().map_or(Address::default(), |view| *view.approve_authority());
        let approve_step = (kind == Kind::Interface && approve != settings.approve_authority).then(|| {
            let description = format!("move the approve authority of {id} to {}", base58(&settings.approve_authority));

            step(description, vec![change.set_approve_authority(&settings.approve_authority)])
        });

        Ok(head.into_iter().chain(update_step).chain(approve_step).collect())
    }

    /// The deprecation that the index file states, when the index holds another. Every
    /// replacement exists by now, and no authority has moved yet.
    pub(super) fn deprecation_step(&self, kind: Kind, id: &Id) -> Result<Option<Step>, String> {
        let Some(settings) = self.index_settings(kind, id) else { return Ok(None) };
        let index = index_of(document_kind(kind), id)?;
        let view = self.index(&index)?;
        let change = self.change(id, index);

        let deprecation = settings
            .deprecated
            .as_ref()
            .map(|deprecated| {
                let replaced_by = deprecated
                    .replaced_by
                    .as_ref()
                    .map(|replacement| index_of(document_kind(kind), replacement))
                    .transpose()?;

                Ok::<_, String>(Deprecation { replaced_by, end_of_life: deprecated.end_of_life })
            })
            .transpose()?;

        Ok((view.as_ref().and_then(IndexView::deprecation) != deprecation).then(|| {
            let description = match deprecation {
                Some(_) => format!("deprecate {id}"),
                None => format!("clear the deprecation of {id}"),
            };

            step(description, vec![change.set_deprecation(deprecation.as_ref())])
        }))
    }

    pub(super) fn change(&self, id: &Id, index: Address) -> IndexChange {
        IndexChange { authority: self.authority, organization: publisher(&id.organization), index }
    }

    pub(super) fn index_settings(&self, kind: Kind, id: &Id) -> Option<&IndexSettings> {
        self.indexes.iter().find(|settings| settings.kind == kind && settings.id == *id)
    }

    /// The index at `address`, or `None` when the registry holds no index there.
    pub(super) fn index(&self, address: &Address) -> Result<Option<IndexView<'_>>, String> {
        self.accounts
            .get(address)
            .map(|account| IndexView::parse(&account.data).map_err(|error| error.to_string()))
            .transpose()
    }

    pub(super) fn exists(&self, address: &Address) -> bool {
        self.accounts.contains_key(address)
    }
}
