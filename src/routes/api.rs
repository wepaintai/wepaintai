use laravel::http::middleware::LimitBody;
use laravel::prelude::*;

use crate::http::handlers::{billing, images, presence};

pub fn routes(route: &mut Router) {
    route.get("/health", async || "OK");

    // Token-authenticated raw image upload (single-use upload intent)
    route
        .post("/uploads/image", images::upload_bytes)
        .middleware(LimitBody::megabytes(6));

    // Best-effort sendBeacon presence cleanup authenticated via leaveToken
    route.post("/presence/leave", presence::beacon_leave);

    // Polar payment webhook verified via Standard Webhooks HMAC-SHA256
    route.post("/webhooks/polar", billing::polar_webhook);
}
