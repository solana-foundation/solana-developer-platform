//! The registry's organizations and indexes, as the start-up read listed them. A list route reads
//! these addresses through the cache, which the follower keeps current, so no request lists the
//! registry with `getProgramAccounts`. The start-up read lists it again every `warm::REFRESH`, so a
//! new organization or index joins the lists within that time.

use std::sync::{Arc, PoisonError, RwLock};

use axum::http::StatusCode;

use sdp_intents_spec::Address;

use crate::error::ServiceError;

#[derive(Default)]
pub struct RegistryListing {
    listed: RwLock<Option<Arc<Listed>>>,
}

/// One listing of the registry.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Listed {
    pub organizations: Vec<Address>,
    pub indexes: Vec<Address>,
}

impl RegistryListing {
    pub(crate) fn set(&self, listed: Listed) {
        *self.listed.write().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(listed));
    }

    /// The latest listing. Until the first one, a list route answers `503`.
    pub fn get(&self) -> Result<Arc<Listed>, ServiceError> {
        self.listed.read().unwrap_or_else(PoisonError::into_inner).clone().ok_or_else(|| {
            ServiceError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "registryLoading",
                "the service has not listed the registry yet",
            )
        })
    }
}
