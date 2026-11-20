//! The engine's chain over the builder's accounts, each with a shared borrow of its data.

use alloc::vec::Vec;

use pinocchio::account::{AccountView, Ref};
use sdp_intents_engine::{AccountData, Chain};
use sdp_intents_spec::{Address, REGISTRY_PROGRAM, VERSION_HEADER_LEN};

use crate::refusal::{Refusal, Stop};

pub struct ViewChain<'a> {
    views: &'a [AccountView],
    data: Vec<Ref<'a, [u8]>>,
}

impl<'a> ViewChain<'a> {
    pub fn borrow(views: &'a [AccountView]) -> Result<Self, Stop> {
        let data = views.iter().map(AccountView::try_borrow).collect::<Result<Vec<_>, _>>()?;

        Ok(Self { views, data })
    }

    pub fn view(&self, address: &Address) -> Option<&'a AccountView> {
        self.views.iter().find(|view| view.address().as_ref() == address.0)
    }

    /// The document in a version account that the registry owns.
    pub fn version(&self, address: &pinocchio::address::Address) -> Result<&[u8], Refusal> {
        let position = self.views.iter().position(|view| view.address() == address).ok_or(Refusal::NotAVersion)?;
        let view = self.views.get(position).ok_or(Refusal::NotAVersion)?;

        if view.owner().as_array() != &REGISTRY_PROGRAM.0 {
            return Err(Refusal::NotAVersion);
        }

        self.data.get(position).and_then(|data| data.get(VERSION_HEADER_LEN..)).ok_or(Refusal::NotAVersion)
    }
}

impl Chain for ViewChain<'_> {
    #[allow(clippy::disallowed_methods, reason = "the engine reads the chain's state as it is, lamports included")]
    fn account(&self, address: &Address) -> Option<AccountData<'_>> {
        let position = self.views.iter().position(|view| view.address().as_ref() == address.0)?;
        let view = self.views.get(position)?;

        Some(AccountData {
            owner: bytemuck::try_from_bytes(view.owner().as_ref()).ok()?,
            data: self.data.get(position)?,
            lamports: view.lamports(),
        })
    }
}
