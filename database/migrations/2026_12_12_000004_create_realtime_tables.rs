use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("user_presence", |table| {
            table.uuid("id").primary();
            table.uuid("session_id");
            table.big_integer("user_id").nullable();
            table.string("guest_id").nullable();
            table.string("user_color");
            table.string("user_name");
            table.double("cursor_x").default(0.0);
            table.double("cursor_y").default(0.0);
            table.boolean("is_drawing").default(false);
            table.string("current_tool").default("brush");
            table.timestamp("last_seen").index();
            table.string("leave_token");
            table.timestamps();

            table.index(["session_id", "last_seen"]);
            table.index(["user_id", "session_id"]);
            table.index(["guest_id", "session_id"]);
        })
        .await?;

    tx.schema()
        .create("live_strokes", |table| {
            table.uuid("id").primary();
            table.uuid("session_id");
            table.big_integer("user_id").nullable();
            table.string("guest_id").nullable();
            table.string("user_color");
            table.string("user_name");
            table.json("points");
            table.string("brush_color");
            table.double("brush_size");
            table.double("opacity");
            table.string("color_mode").default("solid");
            table.timestamp("last_updated").index();
            table.timestamps();

            table.index(["session_id", "last_updated"]);
            table.index(["user_id", "session_id"]);
            table.index(["guest_id", "session_id"]);
        })
        .await?;

    tx.schema()
        .create("webrtc_signals", |table| {
            table.uuid("id").primary();
            table.uuid("session_id");
            table.string("from_peer_id");
            table.string("to_peer_id");
            table.string("signal_type");
            table.json("data");
            table.timestamp("timestamp").index();
            table.timestamps();

            table.index(["session_id", "to_peer_id"]);
            table.index(["session_id", "from_peer_id"]);
        })
        .await?;

    tx.schema()
        .create("viewer_states", |table| {
            table.uuid("id").primary();
            table.uuid("session_id");
            table.string("viewer_id");
            table.big_integer("last_acked_stroke_order").default(0);
            table.timestamps();

            table.unique(["session_id", "viewer_id"]);
        })
        .await
}
