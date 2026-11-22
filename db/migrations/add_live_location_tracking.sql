-- ─────────────────────────────────────────────────────────────────────────────
-- Live location tracking for field staff.
--
-- 1. user_location_history: every GPS point the mobile app sends while the
--    user is checked in (used to draw the route for a time range).
-- 2. user_live_location: one row per user with only their latest point and
--    tracking status, so the admin map loads fast.
-- 3. Registers the "/live-location" page in access control so admins can
--    grant non-admin roles permission to view the live map.
--
-- Safe to run more than once.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

-- ─── 1. Location history ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS user_location_history (
  location_id   BIGSERIAL PRIMARY KEY,
  user_id       UUID NOT NULL REFERENCES auth_users(user_id) ON DELETE CASCADE,
  project_id    INTEGER REFERENCES projects(project_id) ON DELETE SET NULL,
  attendance_id INTEGER REFERENCES attendance(attendance_id) ON DELETE SET NULL,
  lat           DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng           DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  accuracy      REAL,
  speed         REAL,
  heading       REAL,
  altitude      REAL,
  battery       SMALLINT CHECK (battery IS NULL OR battery BETWEEN 0 AND 100),
  is_mocked     BOOLEAN NOT NULL DEFAULT FALSE,
  -- 'gps' for points from the tracker, 'check_in' / 'check_out' for the attendance location
  source        TEXT NOT NULL DEFAULT 'gps',
  -- when the device took the reading (points sent later after being offline keep their own time)
  recorded_at   TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- a batch re-sent after a dropped response must not create duplicates
  CONSTRAINT user_location_history_user_time_unique UNIQUE (user_id, recorded_at)
);

CREATE INDEX IF NOT EXISTS idx_user_location_history_user_time ON user_location_history(user_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_user_location_history_attendance ON user_location_history(attendance_id);
CREATE INDEX IF NOT EXISTS idx_user_location_history_created ON user_location_history(created_at);

-- ─── 2. Latest location per user ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS user_live_location (
  user_id       UUID PRIMARY KEY REFERENCES auth_users(user_id) ON DELETE CASCADE,
  project_id    INTEGER REFERENCES projects(project_id) ON DELETE SET NULL,
  attendance_id INTEGER REFERENCES attendance(attendance_id) ON DELETE SET NULL,
  lat           DOUBLE PRECISION,
  lng           DOUBLE PRECISION,
  accuracy      REAL,
  speed         REAL,
  heading       REAL,
  battery       SMALLINT,
  is_mocked     BOOLEAN NOT NULL DEFAULT FALSE,
  recorded_at   TIMESTAMPTZ,
  -- started | active | stopped | permission_denied | gps_off | paused
  status        TEXT NOT NULL DEFAULT 'started',
  status_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_live_location_project ON user_live_location(project_id);

-- Where the live position came from: 'gps' (device clock) or 'check_in' (server clock).
-- A GPS point always replaces a check-in position, even if the phone's clock is behind.
ALTER TABLE user_live_location ADD COLUMN IF NOT EXISTS point_source TEXT NOT NULL DEFAULT 'gps';

COMMIT;

-- ─── 3. Access-control page ─────────────────────────────────────────────────
-- access_pages is managed outside these migrations; add the page only when the
-- table exists, and never fail the migration over it.
DO $$
BEGIN
  IF to_regclass('public.access_pages') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM access_pages WHERE page_path = '/live-location') THEN
    INSERT INTO access_pages (page_path, page_title, category, description, sort_order, is_active)
    VALUES (
      '/live-location',
      'Live Location',
      'Global',
      'See checked-in staff on a live map and view their route history',
      COALESCE((SELECT MAX(sort_order) + 1 FROM access_pages), 999),
      TRUE
    );
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'Could not register the /live-location access page: %', SQLERRM;
END $$;
