//! `Validated<T>`: a registry account with a tail after its fixed part, checked at load.
//!
//! Anchor's `Account<T>` holds the exclusive borrow of a mutable account until the instruction
//! ends. A handler then cannot resize the account or read its tail. This wrapper checks the owner,
//! the discriminator, and the layout at load, and then releases the data. Each read borrows the
//! data again for that read only.

use core::marker::PhantomData;
use core::ops::Deref;

use anchor_lang::prelude::*;
use anchor_lang::{AccountClose, AnchorAccount, CpiHandle, CpiHandleMut, ToCpiHandle, ToCpiHandleMut};
use pinocchio::account::Ref;

use crate::state::{close, owned_data};

/// The layout of an account that `Validated` loads.
pub trait Layout: Discriminator {
    /// Checks the whole account data, discriminator included.
    fn check(data: &[u8]) -> Result<()>;
}

pub struct Validated<T> {
    view: AccountView,
    layout: PhantomData<T>,
}

impl<T: Layout> Validated<T> {
    pub fn address(&self) -> &Address {
        self.view.address()
    }

    /// The whole account data, discriminator included, for one read.
    pub fn data(&self) -> Result<Ref<'_, [u8]>> {
        owned_data(&self.view, T::DISCRIMINATOR)
    }
}

impl<T: Layout> AnchorAccount for Validated<T> {
    type Data = AccountView;

    fn load(view: AccountView) -> Result<Self> {
        T::check(&owned_data(&view, T::DISCRIMINATOR)?)?;

        Ok(Self { view, layout: PhantomData })
    }

    fn account(&self) -> &AccountView {
        &self.view
    }
}

impl<T: Layout> AccountClose for Validated<T> {
    fn close(&mut self, destination: AccountView) -> Result<()> {
        let mut view = self.view;
        let mut destination = destination;

        close(&mut view, &mut destination)
    }
}

impl<T> Deref for Validated<T> {
    type Target = AccountView;

    fn deref(&self) -> &AccountView {
        &self.view
    }
}

impl<T> AsRef<AccountView> for Validated<T> {
    fn as_ref(&self) -> &AccountView {
        &self.view
    }
}

impl<T> AsRef<Address> for Validated<T> {
    fn as_ref(&self) -> &Address {
        self.view.address()
    }
}

impl<T: Layout> ToCpiHandle for Validated<T> {
    fn to_cpi_handle(&self) -> CpiHandle<'_> {
        self.cpi_handle()
    }
}

impl<T: Layout> ToCpiHandleMut for Validated<T> {
    fn try_to_cpi_handle_mut(&mut self) -> Result<CpiHandleMut<'_>> {
        self.try_cpi_handle_mut()
    }
}

impl<T> anchor_lang::IdlAccountType for Validated<T> {}
