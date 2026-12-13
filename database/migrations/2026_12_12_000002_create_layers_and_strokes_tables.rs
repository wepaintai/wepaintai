use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("paint_layers", |table| {
            table.uuid("id").primary();
            table.uuid("session_id");
            table.string("name");
            table.integer("layer_order").default(0);
            table.boolean("visible").default(true);
            table.double("opacity").default(1.0);
            table.double("x").nullable();
            table.double("y").nullable();
            table.double("scale").nullable();
            table.double("scale_x").nullable();
            table.double("scale_y").nullable();
            table.double("rotation").nullable();
            table.big_integer("created_by").nullable();
            table.timestamps();

            table.index(["session_id", "layer_order"]);
        })
        .await?;

    tx.schema()
        .create("strokes", |table| {
            table.uuid("id").primary();
            table.uuid("session_id");
            table.uuid("layer_id").nullable();
            table.big_integer("user_id").nullable().index();
            table.string("user_color");
            table.json("points");
            table.string("brush_color");
            table.double("brush_size");
            table.double("opacity");
            table.big_integer("stroke_order");
            table.boolean("is_eraser").default(false);
            table.string("color_mode").default("solid");
            table.timestamps();

            table.index(["session_id", "stroke_order"]);
            table.index(["session_id", "layer_id", "stroke_order"]);
        })
        .await?;

    tx.schema()
        .create("deleted_strokes", |table| {
            table.uuid("id").primary();
            table.uuid("session_id");
            table.uuid("layer_id").nullable();
            table.big_integer("user_id").nullable();
            table.string("user_color");
            table.json("points");
            table.string("brush_color");
            table.double("brush_size");
            table.double("opacity");
            table.big_integer("stroke_order");
            table.boolean("is_eraser").default(false);
            table.string("color_mode").default("solid");
            table.timestamp("deleted_at");
            table.string("clear_batch_id").nullable();
            table.timestamps();

            table.index(["session_id", "stroke_order"]);
            table.index(["session_id", "clear_batch_id"]);
            table.index(["session_id", "layer_id"]);
        })
        .await
}
