/**
 * Archive the agent-memory copies of Brain digests and weekly reviews (#25754).
 *
 * Both were model summaries, and agents recalled them more often than the user's own notes. The
 * originals stay in `data/brain/digests.jsonl` and `reviews.jsonl`; an archived row keeps its text
 * and embedding, and can be restored.
 */
export async function up(client) {
  const { rowCount } = await client.query(
    `UPDATE memories SET status = 'archived', archive_reason = 'Brain digests and weekly reviews were removed'
      WHERE source_app_id = 'brain' AND category IN ('digest', 'review') AND status <> 'archived'`,
  );
  if (rowCount) console.log(`🧠 Archived ${rowCount} Brain digest and review copies in agent memory`);
}
