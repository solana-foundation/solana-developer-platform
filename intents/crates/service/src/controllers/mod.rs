mod intents;
mod labels;
mod planning;
mod private_bunker;
mod registry;
mod wallets;

use crate::http::middleware::Endpoint;

pub(crate) fn routes() -> Vec<Endpoint> {
    registry::routes()
        .into_iter()
        .chain(intents::routes())
        .chain(planning::routes())
        .chain(wallets::routes())
        .chain(labels::routes())
        .chain(private_bunker::routes())
        .collect()
}
