use laravel::config::Section;
use laravel::schedule::{self, Schedule};

use crate::actions::{ai_operations, polar, storage_lifecycle};
use crate::config::services::PolarConfig;

#[schedule::tasks]
fn schedule(schedule: &mut Schedule) {
    schedule
        .call(run_cleanup_stale_live_strokes)
        .every_thirty_seconds();
    schedule
        .call(run_cleanup_old_webrtc_signals)
        .every_minute();
    schedule
        .call(run_cleanup_old_presence)
        .every_five_minutes();
    schedule
        .call(run_reconcile_pending_purchases)
        .every_fifteen_minutes();
    schedule
        .call(run_cleanup_expired_upload_intents)
        .every_fifteen_minutes();
    schedule
        .call(run_cleanup_stale_ai_operations)
        .every_fifteen_minutes();
    schedule.call(run_expire_unplaced_outputs).hourly();
    schedule
        .call(run_purge_deleted_sessions)
        .every_six_hours();
    schedule.call(run_sweep_orphaned_storage).daily();
}

async fn run_cleanup_stale_live_strokes() -> laravel::Result<()> {
    let _ = storage_lifecycle::cleanup_stale_live_strokes().await?;
    Ok(())
}

async fn run_cleanup_old_webrtc_signals() -> laravel::Result<()> {
    let _ = storage_lifecycle::cleanup_old_webrtc_signals().await?;
    Ok(())
}

async fn run_cleanup_old_presence() -> laravel::Result<()> {
    let _ = storage_lifecycle::cleanup_old_presence().await?;
    Ok(())
}

async fn run_reconcile_pending_purchases(polar_config: Section<PolarConfig>) -> laravel::Result<()> {
    let _ = polar::reconcile_pending_purchases(&polar_config).await?;
    Ok(())
}

async fn run_cleanup_expired_upload_intents() -> laravel::Result<()> {
    let _ = storage_lifecycle::cleanup_expired_upload_intents().await?;
    Ok(())
}

async fn run_cleanup_stale_ai_operations() -> laravel::Result<()> {
    let _ = ai_operations::cleanup_stale_operations().await?;
    Ok(())
}

async fn run_expire_unplaced_outputs() -> laravel::Result<()> {
    let _ = storage_lifecycle::expire_unplaced_outputs().await?;
    Ok(())
}

async fn run_purge_deleted_sessions() -> laravel::Result<()> {
    let _ = storage_lifecycle::purge_deleted_sessions().await?;
    Ok(())
}

async fn run_sweep_orphaned_storage() -> laravel::Result<()> {
    let _ = storage_lifecycle::sweep_orphaned_storage().await?;
    Ok(())
}
