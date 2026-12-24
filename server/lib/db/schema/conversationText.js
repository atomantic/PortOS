// Full-text index of the imported ChatGPT conversation archives (services/brain/conversationText.js).
//
// Machine-local like the archives, never synced, and derived from them: the database dump keeps no rows
// and the background fill rebuilds it. A long conversation has several rows, because one tsvector holds
// at most 1 MB.
export const conversationTextDdl = [
  `CREATE TABLE IF NOT EXISTS conversation_text (
    archive_name TEXT NOT NULL,
    chunk INTEGER NOT NULL,
    file_stamp TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    tsv TSVECTOR NOT NULL,
    PRIMARY KEY (archive_name, chunk)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_conversation_text_tsv ON conversation_text USING gin (tsv)`,
];
