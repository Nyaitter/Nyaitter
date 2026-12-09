CREATE TABLE IF NOT EXISTS group_dm_messages (
  dm_id TEXT NOT NULL REFERENCES group_dms(id) ON DELETE CASCADE,
  seq BIGINT NOT NULL,
  message_id TEXT,
  sender_id INTEGER,
  body JSONB NOT NULL,
  PRIMARY KEY (dm_id, seq)
);

CREATE INDEX IF NOT EXISTS group_dm_messages_message_id_idx
  ON group_dm_messages (dm_id, message_id);

INSERT INTO group_dm_messages (dm_id, seq, message_id, sender_id, body)
SELECT g.id,
       elem.ord - 1,
       elem.value ->> 'id',
       CASE WHEN elem.value ->> 'userid' ~ '^-?[0-9]+$' THEN (elem.value ->> 'userid')::int END,
       elem.value
  FROM group_dms g
 CROSS JOIN LATERAL jsonb_array_elements(
         CASE WHEN jsonb_typeof(g.post) = 'array' THEN g.post ELSE '[]'::jsonb END
       ) WITH ORDINALITY AS elem(value, ord)
ON CONFLICT (dm_id, seq) DO NOTHING;
