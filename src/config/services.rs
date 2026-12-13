use laravel::config::Section;

#[derive(Debug, Clone, Section)]
pub struct AiServices {
    #[env("REPLICATE_API_TOKEN")]
    pub replicate_api_token: Option<String>,
    #[env(
        "REPLICATE_MODEL_VERSION",
        default = "15589a1a9e6b240d246752fc688267b847db4858910cc390794703384b6a5443"
    )]
    pub replicate_model_version: String,
    #[env("REPLICATE_TIMEOUT_SECONDS", default = 180)]
    pub replicate_timeout_seconds: u64,
    #[env("REPLICATE_POLL_INTERVAL_MS", default = 1000)]
    pub replicate_poll_interval_ms: u64,
    #[env("GEMINI_API_KEY")]
    pub gemini_api_key: Option<String>,
    #[env("AI_GEN_DEBUG", default = false)]
    pub ai_gen_debug: bool,
}

#[derive(Debug, Clone, Section)]
pub struct PolarConfig {
    #[env("POLAR_API_KEY")]
    pub api_key: Option<String>,
    #[env("POLAR_WEBHOOK_SECRET")]
    pub webhook_secret: Option<String>,
    #[env("POLAR_PRODUCT_ID_50")]
    pub product_id_50: Option<String>,
    #[env("POLAR_PRODUCT_ID_125")]
    pub product_id_125: Option<String>,
    #[env("POLAR_API_BASE_URL", default = "https://sandbox-api.polar.sh")]
    pub api_base_url: String,
}

#[derive(Debug, Clone, Section)]
pub struct AppRuntimeConfig {
    #[env("AUTH_DISABLED", default = false)]
    pub auth_disabled: bool,
    #[env("CANONICAL_APP_HOST", default = "app.wepaint.ai")]
    pub canonical_app_host: String,
    #[env("VITE_REVERB_APP_KEY")]
    pub reverb_app_key: Option<String>,
    #[env("VITE_REVERB_HOST", default = "localhost")]
    pub reverb_host: String,
    #[env("VITE_REVERB_PORT", default = 8080)]
    pub reverb_port: u16,
    #[env("VITE_REVERB_SCHEME", default = "http")]
    pub reverb_scheme: String,
    #[env("VITE_POSTHOG_KEY")]
    pub posthog_key: Option<String>,
    #[env("VITE_POSTHOG_HOST", default = "https://us.i.posthog.com")]
    pub posthog_host: String,
    #[env("VITE_INTERNAL_HIDE_ADMIN_PANEL", default = false)]
    pub hide_admin_panel: bool,
}
