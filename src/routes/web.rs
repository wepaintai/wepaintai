use laravel::auth::RedirectIfAuthenticated;
use laravel::http::middleware::{LimitBody, Timeout};
use laravel::prelude::*;

use crate::http::handlers::{
    ai, billing, images, live_strokes, paint_layers, painting, presence, sessions, social, strokes,
    viewer_acks, webrtc,
};

pub fn routes(route: &mut Router) {
    // Inertia Pages
    route.get("/", painting::index);
    route.get("/sign-up", painting::sign_up_redirect);

    route.middleware(RedirectIfAuthenticated).group(|route| {
        route.get("/login", painting::show_login);
        route.get("/auth/{provider}/redirect", social::redirect);
        route.get("/auth/{provider}/callback", social::callback);
    });

    route.post("/logout", social::logout);

    // Session-backed JSON API for the interactive canvas editor & modals
    route.prefix("/app").group(|route| {
        route.get("/auth/me", social::me);

        // Sessions & Library
        route.get("/sessions", sessions::index);
        route.get("/sessions/recent", sessions::recent);
        route.post("/sessions", sessions::store);
        route.get("/sessions/{id}", sessions::show);
        route.patch("/sessions/{id}/name", sessions::update_name);
        route.delete("/sessions/{id}", sessions::destroy);
        route.post("/sessions/{id}/restore", sessions::restore);
        route
            .post("/sessions/{id}/thumbnail", sessions::update_thumbnail)
            .middleware(LimitBody::megabytes(1));
        route.get("/sessions/{id}/prompts", sessions::get_ai_prompts);
        route.post("/sessions/{id}/prompts", sessions::add_ai_prompt);
        route.post("/sessions/{id}/claim", sessions::claim_guest_session);
        route.patch("/sessions/{id}/visibility", sessions::set_visibility);
        route.get("/sessions/{id}/edit-link", sessions::get_edit_key);
        route.post("/sessions/{id}/edit-link/enable", sessions::enable_edit_link);
        route.post("/sessions/{id}/edit-link/rotate", sessions::rotate_edit_link);
        route.post("/sessions/{id}/edit-link/revoke", sessions::revoke_edit_link);

        // Strokes & Undo/Redo/Clear
        route.get("/sessions/{id}/strokes", strokes::index);
        route
            .post("/sessions/{id}/strokes", strokes::store)
            .middleware(LimitBody::megabytes(4));
        route.post("/sessions/{id}/strokes/undo", strokes::undo);
        route.post("/sessions/{id}/strokes/redo", strokes::redo);
        route.post("/sessions/{id}/strokes/clear", strokes::clear);
        route.get("/sessions/{id}/strokes/availability", strokes::availability);
        route.delete("/strokes/{id}", strokes::destroy);

        // Paint Layers & Unified Reordering
        route.get("/sessions/{id}/paint-layers", paint_layers::index);
        route.post("/sessions/{id}/paint-layers", paint_layers::store);
        route.post(
            "/sessions/{id}/paint-layers/ensure-default",
            paint_layers::ensure_default,
        );
        route.post("/sessions/{id}/paint-layers/merge", paint_layers::merge);
        route.patch("/paint-layers/{id}", paint_layers::update_layer);
        route.delete("/paint-layers/{id}", paint_layers::destroy);
        route.post("/sessions/{id}/layers/reorder", paint_layers::reorder);

        // Images & Upload Intents
        route.get("/sessions/{id}/images", images::index);
        route.post("/sessions/{id}/upload-intents", images::create_upload_intent);
        route.post("/sessions/{id}/images/commit", images::commit_upload);
        route.post("/sessions/{id}/ai-images", images::store_ai_image);
        route.patch("/images/{id}", images::update_uploaded);
        route.delete("/images/{id}", images::destroy_uploaded);
        route.patch("/ai-images/{id}", images::update_ai);
        route.delete("/ai-images/{id}", images::destroy_ai);

        // Presence, Live Strokes, WebRTC Signaling & Viewer Acks
        route.get("/sessions/{id}/presence", presence::index);
        route.post("/sessions/{id}/presence", presence::upsert);
        route.post("/sessions/{id}/presence/leave", presence::leave);

        route.get("/sessions/{id}/live-strokes", live_strokes::index);
        route.post("/sessions/{id}/live-strokes", live_strokes::upsert);
        route.post("/sessions/{id}/live-strokes/clear", live_strokes::clear_self);
        route.delete("/sessions/{id}/live-strokes", live_strokes::clear_all);

        route.post("/sessions/{id}/webrtc/join", webrtc::join);
        route.get("/sessions/{id}/webrtc/signals", webrtc::signals);
        route.post("/sessions/{id}/webrtc/signals", webrtc::send_signal);
        route.post("/sessions/{id}/webrtc/signals/delete", webrtc::delete_signals);
        route.post("/sessions/{id}/webrtc/leave", webrtc::leave);

        route.get("/sessions/{id}/viewer-state", viewer_acks::show);
        route.post("/sessions/{id}/viewer-state", viewer_acks::upsert);
        route.post("/sessions/{id}/viewer-state/remove", viewer_acks::destroy);

        // AI Operations & Prompts
        route
            .post("/sessions/{id}/ai/generate/replicate", ai::generate_replicate)
            .middleware(LimitBody::megabytes(16))
            .middleware(Timeout::after(4.minutes()));
        route
            .post("/sessions/{id}/ai/generate/gemini", ai::generate_gemini)
            .middleware(LimitBody::megabytes(16))
            .middleware(Timeout::after(4.minutes()));
        route
            .post("/sessions/{id}/ai/merge", ai::merge_images)
            .middleware(Timeout::after(4.minutes()));
        route
            .post("/sessions/{id}/ai/remove-background", ai::remove_background)
            .middleware(LimitBody::megabytes(16))
            .middleware(Timeout::after(4.minutes()));
        route.get("/sessions/{id}/ai/generations", ai::session_generations);
        route.get("/sessions/{id}/ai/merges", ai::session_merges);

        route.get("/user-prompts", ai::list_user_prompts);
        route.post("/user-prompts", ai::add_user_prompt);
        route.delete("/user-prompts", ai::clear_user_prompts);

        // Tokens & Polar Billing
        route.get("/tokens/balance", billing::balance);
        route.get("/tokens/history", billing::history);
        route.get("/billing/packages", billing::packages);
        route.post("/billing/checkout", billing::create_checkout);
    });
}
