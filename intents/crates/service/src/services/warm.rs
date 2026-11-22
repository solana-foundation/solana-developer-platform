//! Reads at start the accounts that most plans read, so that a plan fetches only its own accounts,
//! and lists the registry for the list routes. It runs again every [`REFRESH`].
//!
//! The service follows the registry's organizations and indexes, and the programs and the fixed
//! accounts that the approved implementations name. Anyone can publish an implementation, so an
//! unapproved one adds nothing that the service follows. It pins each version account, which never
//! changes while it exists. The clock is not followed, because a cluster need not notify each change
//! of a sysvar, and a stale clock fails a program that checks time. Each plan's first fetch reads it.
//!
//! Only this module holds the cache's [`Follower`], so no request adds to what the service follows.

use std::collections::HashMap;
use std::time::Duration;

use sdp_intents_chain::{Admitted, CachedRpc, Follower, Freshness, ProgramAccount};
use sdp_intents_lighthouse::LIGHTHOUSE_PROGRAM;
use sdp_intents_registry_client::{IndexView, INDEX_DISCRIMINATOR, ORGANIZATION_DISCRIMINATOR, REGISTRY_PROGRAM};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{Address, Implementation};

use crate::error::ServiceError;
use crate::listing::{Listed, RegistryListing};
use crate::registry::VersionChoice;

/// How often the service lists the registry again: two `getProgramAccounts` calls each time,
/// whatever the traffic.
pub const REFRESH: Duration = Duration::from_secs(30);

/// How soon a failed read runs again.
const RETRY: Duration = Duration::from_secs(5);

/// What one read followed and pinned.
pub struct Warmed {
    pub followed: Admitted,
    pub pinned: Admitted,
}

/// Reads the registry, then again every [`REFRESH`], for as long as the service runs.
pub async fn keep_warm(follower: Follower, chain: CachedRpc, listing: &RegistryListing) {
    loop {
        let wait = match warm(&follower, &chain, listing).await {
            Ok(warm) => {
                let refused = warm.followed.refused.saturating_add(warm.pinned.refused);

                if refused > 0 {
                    eprintln!("the follow sets are full, so {refused} accounts are read within the cache's age");
                }

                REFRESH
            }
            Err(error) => {
                eprintln!("the start-up read failed, so plans read the registry: {}", error.message);
                RETRY
            }
        };

        tokio::time::sleep(wait).await;
    }
}

pub async fn warm(follower: &Follower, chain: &CachedRpc, listing: &RegistryListing) -> Result<Warmed, ServiceError> {
    let organizations = follower.program_accounts(&REGISTRY_PROGRAM, &ORGANIZATION_DISCRIMINATOR).await?;
    let indexes = follower.program_accounts(&REGISTRY_PROGRAM, &INDEX_DISCRIMINATOR).await?;

    let versions = indexes
        .iter()
        .filter_map(|index| IndexView::parse(&index.account.data).ok())
        .flat_map(|view| {
            let published = view.versions().filter(|entry| !entry.removed).collect::<Vec<_>>();

            published.into_iter().map(move |entry| Ok((VersionChoice::of(&view, &entry)?, entry.approved)))
        })
        .collect::<Result<Vec<_>, ServiceError>>()?;
    let version_addresses = versions.iter().map(|(choice, _)| choice.address()).collect::<Result<Vec<_>, _>>()?;
    let pinned = follower.pin(&version_addresses).await?;

    let approved = approved_implementations(&indexes);
    let accounts = chain.accounts(&version_addresses, Freshness::Published).await?;
    let fixed = versions
        .iter()
        .zip(accounts)
        .filter(|((choice, approved_entry), _)| {
            *approved_entry && choice.index_address().is_ok_and(|address| approved.contains(&address))
        })
        .filter_map(|((choice, _), account)| choice.document(account).ok())
        .filter_map(|bytes| Implementation::parse(&bytes).ok()?.addresses().ok().map(<[_]>::to_vec))
        .collect::<Vec<_>>();

    let mut followed: Vec<Address> = organizations
        .iter()
        .chain(&indexes)
        .map(|listed| listed.address)
        .chain(fixed.into_iter().flatten())
        .chain([LIGHTHOUSE_PROGRAM, REGISTRY_PROGRAM])
        .collect();
    followed.sort_unstable_by_key(|address| address.0);
    followed.dedup();
    let followed = follower.follow(&followed).await?;

    listing.set(Listed {
        organizations: organizations.iter().map(|listed| listed.address).collect(),
        indexes: indexes.iter().map(|listed| listed.address).collect(),
    });

    Ok(Warmed { followed, pinned })
}

/// The implementation indexes whose interface approves them.
fn approved_implementations(indexes: &[ProgramAccount]) -> Vec<Address> {
    let views: HashMap<Address, IndexView<'_>> =
        indexes.iter().filter_map(|index| Some((index.address, IndexView::parse(&index.account.data).ok()?))).collect();

    views
        .iter()
        .filter(|(_, view)| view.kind() == Ok(DocumentKind::Implementation))
        .filter(|(address, view)| views.get(view.interface()).is_some_and(|interface| interface.approves(address)))
        .map(|(address, _)| *address)
        .collect()
}
