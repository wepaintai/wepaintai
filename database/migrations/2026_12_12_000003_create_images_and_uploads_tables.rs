use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("uploaded_images", |table| {
            table.uuid("id").primary();
            table.uuid("session_id");
            table.big_integer("user_id").nullable().index();
            table.string("storage_path").index();
            table.string("filename");
            table.string("mime_type");
            table.integer("width");
            table.integer("height");
            table.double("x");
            table.double("y");
            table.double("scale").default(1.0);
            table.double("scale_x").nullable();
            table.double("scale_y").nullable();
            table.double("rotation").default(0.0);
            table.double("opacity").default(1.0);
            table.integer("layer_order").default(0);
            table.timestamps();

            table.index(["session_id", "layer_order"]);
        })
        .await?;

    tx.schema()
        .create("ai_generated_images", |table| {
            table.uuid("id").primary();
            table.uuid("session_id");
            table.text("image_url");
            table.string("storage_path").nullable().index();
            table.integer("width");
            table.integer("height");
            table.double("x");
            table.double("y");
            table.double("scale").default(1.0);
            table.double("scale_x").nullable();
            table.double("scale_y").nullable();
            table.double("rotation").default(0.0);
            table.double("opacity").default(1.0);
            table.integer("layer_order").default(0);
            table.timestamps();

            table.index(["session_id", "layer_order"]);
        })
        .await?;

    tx.schema()
        .create("image_upload_intents", |table| {
            table.uuid("id").primary();
            table.uuid("session_id").index();
            table.big_integer("user_id").nullable();
            table.timestamp("expires_at").index();
            table.timestamp("consumed_at").nullable();
            table.string("storage_path").nullable().index();
            table.string("upload_token_hash");
            table.string("rate_key");
            table.timestamp("uploaded_at").nullable();
            table.string("mime_type").nullable();
            table.integer("width").nullable();
            table.integer("height").nullable();
            table.timestamp("abandoned_at").nullable();
            table.timestamps();

            table.index(["rate_key", "created_at"]);
        })
        .await
}
