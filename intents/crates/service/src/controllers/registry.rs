use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json,
};
use sdp_intents_compiler::{parse_version, Id};
use sdp_intents_spec::wire::{DocumentKind, SemverV1};
use serde::Deserialize;
use serde_json::Value;

use crate::http::{middleware::Endpoint, Body};
use crate::requests::planning::MatchesRequest;
use crate::{implementations, registry::IndexKey, resources, ServiceError, Shared};

type Answer = Result<Json<Value>, ServiceError>;

#[derive(Deserialize)]
struct IndexPath {
    organization: String,
    name: String,
}

#[derive(Deserialize)]
struct VersionPath {
    organization: String,
    name: String,
    version: String,
}

impl IndexPath {
    fn id(&self) -> Result<Id, ServiceError> {
        Id::parse(&format!("{}/{}", self.organization, self.name)).map_err(ServiceError::invalid_request)
    }
}

impl VersionPath {
    fn id(&self) -> Result<Id, ServiceError> {
        Id::parse(&format!("{}/{}", self.organization, self.name)).map_err(ServiceError::invalid_request)
    }

    fn version(&self) -> Result<SemverV1, ServiceError> {
        parse_version(&self.version).map_err(ServiceError::invalid_request)
    }
}

pub(super) fn routes() -> Vec<Endpoint> {
    vec![
        Endpoint::lookup("/v1/registry", "registry", get(registry)),
        Endpoint::lookup("/v1/organizations", "organizations", get(organizations)),
        Endpoint::lookup("/v1/interfaces", "interfaces", get(interfaces)),
        Endpoint::lookup("/v1/implementations", "implementations", get(implementations)),
        Endpoint::lookup("/v1/circuits", "circuits", get(circuits)),
        Endpoint::lookup("/v1/interfaces/{organization}/{name}", "interface", get(interface)),
        Endpoint::lookup("/v1/implementations/{organization}/{name}", "implementation", get(implementation)),
        Endpoint::lookup("/v1/circuits/{organization}/{name}", "circuit", get(circuit)),
        Endpoint::lookup(
            "/v1/interfaces/{organization}/{name}/versions/{version}",
            "interfaceVersion",
            get(interface_version),
        ),
        Endpoint::lookup(
            "/v1/implementations/{organization}/{name}/versions/{version}",
            "implementationVersion",
            get(implementation_version),
        ),
        Endpoint::lookup(
            "/v1/circuits/{organization}/{name}/versions/{version}",
            "circuitVersion",
            get(circuit_version),
        ),
        Endpoint::lookup(
            "/v1/interfaces/{organization}/{name}/implementations",
            "implementationsOf",
            get(implementations_of),
        ),
        Endpoint::plan("/v1/interfaces/{organization}/{name}/versions/{version}/matches", "matches", post(matches)),
    ]
}

async fn registry(State(service): Shared) -> Answer {
    resources::registry(&service.chain, &service.registry).await.map(Json)
}

async fn organizations(State(service): Shared) -> Answer {
    resources::organizations(&service.chain, &service.registry).await.map(Json)
}

async fn interfaces(State(service): Shared) -> Answer {
    resources::kind_list(&service.chain, &service.registry, DocumentKind::Interface).await.map(Json)
}

async fn implementations(State(service): Shared) -> Answer {
    resources::kind_list(&service.chain, &service.registry, DocumentKind::Implementation).await.map(Json)
}

async fn circuits(State(service): Shared) -> Answer {
    resources::kind_list(&service.chain, &service.registry, DocumentKind::Circuit).await.map(Json)
}

async fn interface(State(service): Shared, Path(path): Path<IndexPath>) -> Answer {
    resources::index(&service.chain, IndexKey::interface(&path.id()?)).await.map(Json)
}

async fn implementation(State(service): Shared, Path(path): Path<IndexPath>) -> Answer {
    resources::index(&service.chain, IndexKey::implementation(&path.id()?)).await.map(Json)
}

async fn circuit(State(service): Shared, Path(path): Path<IndexPath>) -> Answer {
    resources::index(&service.chain, IndexKey::circuit(&path.id()?)).await.map(Json)
}

async fn interface_version(State(service): Shared, Path(path): Path<VersionPath>) -> Answer {
    resources::version(&service.chain, IndexKey::interface(&path.id()?), path.version()?).await.map(Json)
}

async fn implementation_version(State(service): Shared, Path(path): Path<VersionPath>) -> Answer {
    resources::version(&service.chain, IndexKey::implementation(&path.id()?), path.version()?).await.map(Json)
}

async fn circuit_version(State(service): Shared, Path(path): Path<VersionPath>) -> Answer {
    resources::version(&service.chain, IndexKey::circuit(&path.id()?), path.version()?).await.map(Json)
}

async fn implementations_of(State(service): Shared, Path(path): Path<IndexPath>) -> Answer {
    resources::implementations_of(&service.chain, &service.registry, &path.id()?).await.map(Json)
}

async fn matches(State(service): Shared, Path(path): Path<VersionPath>, Body(body): Body<MatchesRequest>) -> Answer {
    let interface = format!("{}@{}", path.id()?, path.version);
    let search = implementations::ImplementationSearch { chain: &service.chain, listing: &service.registry };

    search.matching(&interface, &body).await.map(Json)
}
