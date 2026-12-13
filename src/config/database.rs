use laravel::config::database::{ConnectionConfig, Database};
use laravel::config::{self, Env};

#[config::section]
fn database(env: &Env) -> Database {
    let mut database = Database::from_env(env);

    database
        .add_connection(
            "sqlite",
            ConnectionConfig::new("sqlite://storage/app/database.sqlite?mode=rwc&journal_mode=wal&synchronous=normal"),
        )
        .add_connection(
            "postgres",
            ConnectionConfig::new("postgres://postgres@127.0.0.1/wepaintai"),
        )
        .apply_env(env);

    database
}
