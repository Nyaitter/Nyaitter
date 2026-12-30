CREATE TABLE note_rating_requests (
  note_id INTEGER NOT NULL REFERENCES community_notes(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  requested_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  delivered_at TIMESTAMPTZ,
  notification_id INTEGER REFERENCES notifications(id) ON DELETE SET NULL,
  PRIMARY KEY(note_id,user_id)
);
CREATE INDEX idx_note_rating_requests_user_time ON note_rating_requests(user_id,requested_at DESC);
CREATE INDEX idx_note_rating_requests_user_pending ON note_rating_requests(user_id,expires_at) WHERE delivered_at IS NOT NULL AND notification_id IS NOT NULL;
CREATE INDEX idx_note_request_active_users ON users(last_active_at DESC,id) WHERE last_active_at IS NOT NULL AND id>0;
