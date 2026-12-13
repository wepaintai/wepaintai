use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("painting_sessions", |table| {
            table.uuid("id").primary();
            table.string("name").nullable();
            table.big_integer("created_by").nullable().index();
            table.string("guest_owner_key").nullable();
            table.string("edit_key").nullable();
            table.boolean("is_public").default(false);
            table.integer("canvas_width").default(1024);
            table.integer("canvas_height").default(1024);
            table.text("background_image").nullable();
            table.big_integer("stroke_counter").default(0);
            table.integer("paint_layer_order").default(0);
            table.boolean("paint_layer_visible").default(true);
            table.long_text("thumbnail_url").nullable();
            table.big_integer("last_modified").nullable();
            table.integer("deleted_stroke_count").default(0);
            table.big_integer("last_deleted_stroke_order").nullable();
            table.string("last_action").nullable();
            table.string("last_clear_batch_id").nullable();
            table.json("clear_history").nullable();
            table.json("redo_stack").nullable();
            table.json("ai_prompts").nullable();
            table.timestamp("deleted_at").nullable().index();
            table.timestamp("purge_started_at").nullable();
            table.big_integer("purge_turn").nullable().index();
            table.timestamps();

            table.index(["created_by", "deleted_at"]);
            table.index(["is_public", "deleted_at"]);
        })
        .await
}
