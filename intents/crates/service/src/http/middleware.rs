use std::sync::Arc;
use std::time::Instant;

use axum::{
    extract::{Request, State},
    middleware::{self, Next},
    response::Response,
    routing::MethodRouter,
    Router,
};
use sdp_intents_chain::RpcBudget;

use crate::Service;

#[derive(Clone, Copy)]
pub(crate) struct ErrorCode(pub &'static str);

pub(crate) struct Endpoint {
    path: &'static str,
    method: MethodRouter<Arc<Service>>,
    policy: Option<Policy>,
}

#[derive(Clone, Copy)]
struct Policy {
    name: &'static str,
    budget: RpcBudget,
}

#[derive(Clone)]
struct Observation {
    service: Arc<Service>,
    policy: Policy,
}

impl Endpoint {
    pub fn lookup(path: &'static str, name: &'static str, method: MethodRouter<Arc<Service>>) -> Self {
        Self::new(path, method, Policy { name, budget: RpcBudget::calls(20) })
    }

    pub fn plan(path: &'static str, name: &'static str, method: MethodRouter<Arc<Service>>) -> Self {
        Self::new(path, method, Policy { name, budget: RpcBudget::calls(200) })
    }

    pub fn read(path: &'static str, name: &'static str, method: MethodRouter<Arc<Service>>) -> Self {
        Self::new(path, method, Policy { name, budget: RpcBudget::calls(60) })
    }

    pub fn local(path: &'static str, name: &'static str, method: MethodRouter<Arc<Service>>) -> Self {
        Self::new(path, method, Policy { name, budget: RpcBudget::calls(0) })
    }

    pub fn file(path: &'static str, method: MethodRouter<Arc<Service>>) -> Self {
        Self { path, method, policy: None }
    }

    fn new(path: &'static str, method: MethodRouter<Arc<Service>>, policy: Policy) -> Self {
        Self { path, method, policy: Some(policy) }
    }

    pub fn install(self, router: Router<Arc<Service>>, service: &Arc<Service>) -> Router<Arc<Service>> {
        let method = match self.policy {
            Some(policy) => self
                .method
                .layer(middleware::from_fn_with_state(Observation { service: Arc::clone(service), policy }, observe)),
            None => self.method,
        };

        router.route(self.path, method)
    }
}

async fn observe(State(observation): State<Observation>, request: Request, next: Next) -> Response {
    let started = Instant::now();
    let counted = sdp_intents_chain::counted(observation.policy.budget, next.run(request)).await;
    let response = counted.output;
    let outcome = response
        .extensions()
        .get::<ErrorCode>()
        .map_or_else(|| if response.status().is_success() { "ok" } else { "invalidRequest" }, |code| code.0);
    observation.service.metrics.observe(observation.policy.name, outcome, started.elapsed());

    response
}
