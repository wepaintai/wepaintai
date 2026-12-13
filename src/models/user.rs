use laravel::auth::social::Provider;
use laravel::auth::{Authenticatable, RememberToken};
use laravel::hash::PasswordHash;
use laravel::model::{Faker, IntoCreate, create, factory, model};
use laravel::time::Timestamp;
use serde::Serialize;

#[model]
#[derive(Authenticatable)]
pub struct User {
    pub id: i64,
    pub name: String,
    pub email: String,
    pub email_verified_at: Option<Timestamp>,
    #[serde(skip)]
    pub password: Option<PasswordHash>,
    #[serde(skip)]
    pub remember_token: Option<RememberToken>,
    pub provider: Option<Provider>,
    pub provider_id: Option<String>,
    #[default]
    pub tokens: i64,
    #[default]
    pub lifetime_tokens_used: i64,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserClientDto {
    #[serde(rename = "_id")]
    pub id: String,
    pub name: String,
    pub email: String,
    pub tokens: i64,
    pub lifetime_tokens_used: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

impl User {
    pub fn to_client_dto(&self) -> UserClientDto {
        UserClientDto {
            id: self.id.to_string(),
            name: self.name.clone(),
            email: self.email.clone(),
            tokens: self.tokens,
            lifetime_tokens_used: self.lifetime_tokens_used,
            created_at: self.created_at.as_millisecond(),
            updated_at: self.updated_at.as_millisecond(),
        }
    }
}

#[factory(User)]
pub struct UserFactory;

impl UserFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<User> {
        create!(User {
            name: fake.name(),
            email: fake.unique().email(),
            email_verified_at: laravel::now(),
            tokens: 10_i64,
            lifetime_tokens_used: 0_i64,
        })
    }

    pub fn with_tokens(self, tokens: i64) -> Self {
        self.state(move |user, _| user.tokens(tokens))
    }
}
