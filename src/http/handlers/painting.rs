use laravel::inertia::{self, Page, props};
use laravel::prelude::*;

#[laravel::query]
pub struct LoginQuery {
    pub redirect: Option<String>,
    pub error: Option<String>,
}

#[laravel::auth::page(home)]
pub async fn index() -> Page {
    inertia::render("Painting", props! {})
}

#[laravel::auth::page(login)]
pub async fn show_login(Query(query): Query<LoginQuery>) -> Page {
    inertia::render(
        "Login",
        props! {
            redirect => query.redirect,
            error => query.error,
        },
    )
}

pub async fn sign_up_redirect(request: Request) -> Redirect {
    let target = match request.uri().query() {
        Some(q) if !q.is_empty() => format!("/login?{q}"),
        _ => "/login".to_owned(),
    };
    Redirect::to(target)
}
