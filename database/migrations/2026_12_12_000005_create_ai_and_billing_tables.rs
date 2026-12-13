use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("ai_generations", |table| {
            table.uuid("id").primary();
            table.uuid("session_id");
            table.big_integer("user_id");
            table.text("prompt").nullable();
            table.string("status");
            table.text("error").nullable();
            table.string("error_type").nullable();
            table.text("result_image_url").nullable();
            table.string("replicate_id").nullable();
            table.string("provider").nullable();
            table.string("canvas_snapshot_path").nullable().index();
            table.string("generated_image_path").nullable().index();
            table.uuid("placed_image_id").nullable();
            table.timestamp("placed_at").nullable();
            table.timestamp("output_expires_at").nullable().index();
            table.timestamp("completed_at").nullable();
            table.timestamp("processing_started_at").nullable();
            table.big_integer("processing_duration_ms").nullable();
            table.json("metadata").nullable();
            table.timestamps();

            table.index(["session_id", "status"]);
            table.index(["status", "created_at"]);
        })
        .await?;

    tx.schema()
        .create("image_merges", |table| {
            table.uuid("id").primary();
            table.uuid("session_id").index();
            table.big_integer("user_id");
            table.string("first_layer_id");
            table.string("second_layer_id");
            table.string("control_layer_id").nullable();
            table.string("merge_mode");
            table.string("status");
            table.text("error").nullable();
            table.text("result_image_url").nullable();
            table.string("merged_image_path").nullable().index();
            table.uuid("placed_image_id").nullable();
            table.timestamp("placed_at").nullable();
            table.timestamp("output_expires_at").nullable().index();
            table.string("replicate_id").nullable();
            table.timestamp("completed_at").nullable();
            table.timestamps();

            table.index(["status", "created_at"]);
        })
        .await?;

    tx.schema()
        .create("background_removals", |table| {
            table.uuid("id").primary();
            table.uuid("session_id").index();
            table.big_integer("user_id");
            table.string("target_layer_id").nullable();
            table.string("status");
            table.text("error").nullable();
            table.text("result_image_url").nullable();
            table.string("result_storage_path").nullable().index();
            table.uuid("placed_image_id").nullable();
            table.timestamp("placed_at").nullable();
            table.timestamp("output_expires_at").nullable().index();
            table.string("replicate_id").nullable();
            table.timestamp("completed_at").nullable();
            table.timestamps();

            table.index(["status", "created_at"]);
        })
        .await?;

    tx.schema()
        .create("token_transactions", |table| {
            table.id();
            table.big_integer("user_id");
            table.string("operation_key").nullable();
            table.string("tx_type");
            table.big_integer("amount");
            table.big_integer("balance");
            table.string("description");
            table.json("metadata").nullable();
            table.timestamps();

            table.index(["user_id", "created_at"]);
            table.unique(["user_id", "operation_key"]);
        })
        .await?;

    tx.schema()
        .create("polar_purchases", |table| {
            table.id();
            table.big_integer("user_id").index();
            table.string("checkout_id").unique();
            table.string("package_key");
            table.string("product_id");
            table.string("product_name");
            table.big_integer("amount");
            table.string("currency");
            table.big_integer("tokens");
            table.string("status");
            table.timestamp("completed_at").nullable();
            table.string("failure_reason").nullable();
            table.timestamp("failed_at").nullable();
            table.timestamps();

            table.index(["status", "created_at"]);
        })
        .await?;

    tx.schema()
        .create("user_prompts", |table| {
            table.id();
            table.big_integer("user_id");
            table.text("prompt");
            table.big_integer("usage_count").default(1);
            table.timestamp("last_used");
            table.timestamps();

            table.index(["user_id", "last_used"]);
        })
        .await
}
