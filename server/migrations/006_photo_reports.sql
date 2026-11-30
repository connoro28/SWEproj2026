CREATE TABLE photo_reports (
  id UUID PRIMARY KEY,
  photo_id UUID REFERENCES photos(id) ON DELETE SET NULL,
  reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (
    reason IN (
      'explicit_material',
      'self_harm',
      'offensive',
      'not_contributing_to_goal'
    )
  ),
  status TEXT NOT NULL DEFAULT 'open' CHECK (
    status IN ('open', 'dismissed', 'removed')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (photo_id, reporter_id)
);

CREATE INDEX photo_reports_open_created_idx
  ON photo_reports (created_at)
  WHERE status = 'open';