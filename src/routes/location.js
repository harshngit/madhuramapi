const express = require("express");
const cron = require("node-cron");
const { pool } = require("../db");
const { requireAuth, verifyToken } = require("../middleware/auth");

const router = express.Router();

/**
 * @swagger
 * tags:
 *   name: Location
 *   description: |
 *     Live location tracking for field staff.
 *
 *     The mobile app sends GPS points while the user is checked in
 *     (`POST /api/location/track`); tracking starts at attendance check-in and
 *     stops at check-out. Admins — and users granted the "/live-location" page
 *     in access control — see everyone on a live map (`GET /api/location/live`),
 *     can draw a user's route (`GET /api/location/history/{userId}`), and get
 *     updates in real time over the WebSocket at `/ws/location`.
 *
 *     All endpoints need `Authorization: Bearer <token>`; the user always comes
 *     from the token, never from the body.
 *
 *     WebSocket `/ws/location`: send `{"type":"auth","token":"<jwt>"}` first
 *     (within 10s). The server answers `auth_ok` or `auth_error` and then pushes
 *     `location_update` and `tracking_status` events for the projects the viewer
 *     may see. `{"type":"ping"}` is answered with `{"type":"pong"}`.
 */

// ─── Settings ────────────────────────────────────────────────────────────────
const MAX_POINTS_PER_REQUEST = 500;
const ONLINE_WINDOW_SECONDS = 120; // no update for 2 min → "stale"
const OFFLINE_WINDOW_SECONDS = 600; // no update for 10 min → "offline"
const OPEN_ATTENDANCE_HOURS = 24; // a check-in older than this is not treated as an active session
const FUTURE_TOLERANCE_MS = 2 * 60 * 1000;
const DEFAULT_HISTORY_POINTS = 1500;
const MAX_HISTORY_POINTS = 5000;
const RETENTION_DAYS = Math.max(1, Number(process.env.LOCATION_RETENTION_DAYS) || 90);
const LIVE_PAGE_PATH = "/live-location";
const CLIENT_STATUSES = ["started", "stopped", "paused", "permission_denied", "gps_off"];

// Suggested tracker settings, returned to the app so they can be tuned without an app release.
const TRACKING_CONFIG = {
  interval_seconds: 20,
  distance_filter_meters: 25,
  max_batch_points: MAX_POINTS_PER_REQUEST,
};

class LocationError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendError(res, err, label) {
  if (err instanceof LocationError) {
    return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  console.error(`${label} error:`, err);
  res.status(500).json({ error: "Something went wrong. Please try again." });
}

const optionalNumber = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const optionalInt = (value) => {
  const n = optionalNumber(value);
  return n === null ? null : Math.trunc(n);
};

// ─── Access ──────────────────────────────────────────────────────────────────
// Who may watch other people's locations, and for which projects.
// Returns { allowed, allProjects, projectIds: Set<string> }.
async function getViewerScope(tokenUser) {
  const userRes = await pool.query("SELECT role, project_list FROM auth_users WHERE user_id = $1", [tokenUser.user_id]);
  const user = userRes.rows[0];
  if (!user) return { allowed: false, allProjects: false, projectIds: new Set() };

  if (user.role === "admin") return { allowed: true, allProjects: true, projectIds: new Set() };

  let allowed = false;
  try {
    const access = await pool.query(
      `SELECT upa.has_access
         FROM user_page_access upa
         JOIN access_pages p ON p.page_id = upa.page_id
        WHERE upa.user_id = $1 AND p.page_path = $2 AND p.is_active = TRUE
        LIMIT 1`,
      [tokenUser.user_id, LIVE_PAGE_PATH]
    );
    allowed = Boolean(access.rows[0]?.has_access);
  } catch (err) {
    // Access tables missing → only admins can view.
    allowed = false;
  }

  return {
    allowed,
    allProjects: false,
    projectIds: new Set((user.project_list || []).map((value) => String(value))),
  };
}

async function requireViewer(req) {
  const scope = await getViewerScope(req.user);
  if (!scope.allowed) throw new LocationError(403, "You don't have access to live locations");
  return scope;
}

const canSeeProject = (scope, projectId) =>
  scope.allProjects || (projectId !== null && projectId !== undefined && scope.projectIds.has(String(projectId)));

// ─── WebSocket viewers ───────────────────────────────────────────────────────
const viewers = new Map(); // ws → scope

function sendToViewers(event, projectId) {
  const message = JSON.stringify(event);
  for (const [ws, scope] of viewers) {
    if (ws.readyState !== 1 || !canSeeProject(scope, projectId)) continue;
    try {
      ws.send(message);
    } catch (_) {}
  }
}

function locationWsHandler(ws) {
  let authenticated = false;
  const authTimer = setTimeout(() => {
    if (!authenticated) ws.close(4401, "Authentication required");
  }, 10000);

  ws.on("message", async (raw) => {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }

    if (message.type === "ping") {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "pong" }));
      return;
    }

    if (message.type === "auth" && !authenticated) {
      const tokenUser = verifyToken(message.token);
      if (!tokenUser) {
        ws.send(JSON.stringify({ type: "auth_error", error: "Invalid or expired token" }));
        ws.close(4401, "Invalid token");
        return;
      }
      try {
        const scope = await getViewerScope(tokenUser);
        if (!scope.allowed) {
          ws.send(JSON.stringify({ type: "auth_error", error: "You don't have access to live locations" }));
          ws.close(4403, "Forbidden");
          return;
        }
        authenticated = true;
        clearTimeout(authTimer);
        viewers.set(ws, scope);
        ws.send(
          JSON.stringify({
            type: "auth_ok",
            projects: scope.allProjects ? "all" : [...scope.projectIds],
            online_window_seconds: ONLINE_WINDOW_SECONDS,
            offline_window_seconds: OFFLINE_WINDOW_SECONDS,
          })
        );
      } catch (err) {
        console.error("[WS location] auth error:", err.message);
        ws.close(1011, "Server error");
      }
    }
  });

  const cleanup = () => {
    clearTimeout(authTimer);
    viewers.delete(ws);
  };
  ws.on("close", cleanup);
  ws.on("error", cleanup);
}

// ─── Shared helpers ──────────────────────────────────────────────────────────
async function findOpenAttendance(userId, attendanceId) {
  const params = [userId];
  let condition = `a.check_out_time IS NULL AND a.created_at > NOW() - INTERVAL '${OPEN_ATTENDANCE_HOURS} hours'`;
  if (attendanceId !== null && attendanceId !== undefined) {
    params.push(attendanceId);
    condition = `a.attendance_id = $2`;
  }
  const result = await pool.query(
    `SELECT a.attendance_id, a.project_id, a.check_out_time, a.created_at, a.user_name, u.name
       FROM attendance a
       LEFT JOIN auth_users u ON u.user_id = a.user_id
      WHERE a.user_id = $1 AND ${condition}
      ORDER BY a.created_at DESC
      LIMIT 1`,
    params
  );
  return result.rows[0] || null;
}

function toLiveEvent(row, name) {
  return {
    type: "location_update",
    user_id: row.user_id,
    name: name || null,
    project_id: row.project_id,
    attendance_id: row.attendance_id,
    lat: row.lat,
    lng: row.lng,
    accuracy: row.accuracy,
    speed: row.speed,
    heading: row.heading,
    battery: row.battery,
    is_mocked: row.is_mocked,
    status: row.status,
    recorded_at: row.recorded_at,
  };
}

function toStatusEvent(row, name) {
  return {
    type: "tracking_status",
    user_id: row.user_id,
    name: name || null,
    project_id: row.project_id,
    attendance_id: row.attendance_id,
    status: row.status,
    at: row.status_at,
  };
}

// Moves the user's live row to the given point if it is newer than what is stored.
// Returns the updated row, or null when the point was older.
async function upsertLivePoint(client, { userId, projectId, attendanceId, point, status, source = "gps" }) {
  const result = await client.query(
    `INSERT INTO user_live_location
       (user_id, project_id, attendance_id, lat, lng, accuracy, speed, heading, battery, is_mocked, recorded_at, status, point_source, status_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       project_id    = EXCLUDED.project_id,
       attendance_id = EXCLUDED.attendance_id,
       lat           = EXCLUDED.lat,
       lng           = EXCLUDED.lng,
       accuracy      = EXCLUDED.accuracy,
       speed         = EXCLUDED.speed,
       heading       = EXCLUDED.heading,
       battery       = EXCLUDED.battery,
       is_mocked     = EXCLUDED.is_mocked,
       recorded_at   = EXCLUDED.recorded_at,
       point_source  = EXCLUDED.point_source,
       status        = CASE WHEN user_live_location.status IN ('stopped') AND user_live_location.attendance_id = EXCLUDED.attendance_id
                            THEN user_live_location.status ELSE EXCLUDED.status END,
       status_at     = CASE WHEN user_live_location.status = EXCLUDED.status THEN user_live_location.status_at ELSE NOW() END,
       updated_at    = NOW()
     WHERE user_live_location.recorded_at IS NULL
        OR user_live_location.attendance_id IS DISTINCT FROM EXCLUDED.attendance_id
        OR (user_live_location.point_source <> 'gps' AND EXCLUDED.point_source = 'gps')
        OR EXCLUDED.recorded_at > user_live_location.recorded_at
     RETURNING *`,
    [
      userId,
      projectId,
      attendanceId,
      point.lat,
      point.lng,
      point.accuracy,
      point.speed,
      point.heading,
      point.battery,
      point.is_mocked,
      point.recorded_at,
      status,
      source,
    ]
  );
  return result.rows[0] || null;
}

async function setStatus(client, { userId, projectId, attendanceId, status }) {
  const result = await client.query(
    `INSERT INTO user_live_location (user_id, project_id, attendance_id, status, status_at, updated_at)
     VALUES ($1, $2, $3, $4, NOW(), NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       project_id    = EXCLUDED.project_id,
       attendance_id = EXCLUDED.attendance_id,
       status        = EXCLUDED.status,
       status_at     = NOW(),
       updated_at    = NOW()
     RETURNING *`,
    [userId, projectId, attendanceId, status]
  );
  return result.rows[0];
}

function normalizePoint(raw, { notBefore }) {
  if (!raw || typeof raw !== "object") return null;
  const lat = optionalNumber(raw.lat ?? raw.latitude);
  const lng = optionalNumber(raw.lng ?? raw.longitude);
  if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (lat === 0 && lng === 0) return null;

  const recordedAt = new Date(raw.recorded_at ?? raw.timestamp);
  if (Number.isNaN(recordedAt.getTime())) return null;
  if (recordedAt.getTime() > Date.now() + FUTURE_TOLERANCE_MS) return null;
  if (notBefore && recordedAt.getTime() < notBefore.getTime()) return null;

  const battery = optionalInt(raw.battery);
  return {
    lat,
    lng,
    accuracy: optionalNumber(raw.accuracy),
    speed: optionalNumber(raw.speed),
    heading: optionalNumber(raw.heading),
    altitude: optionalNumber(raw.altitude),
    battery: battery === null ? null : Math.min(100, Math.max(0, battery)),
    is_mocked: raw.is_mocked === true || raw.is_mock === true,
    recorded_at: recordedAt.toISOString(),
  };
}

// ─── Hooks for the attendance routes ─────────────────────────────────────────
// Never throw: attendance must keep working even if tracking fails.
async function onAttendanceCheckIn(attendance) {
  try {
    if (!attendance?.user_id) return;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const point = normalizePoint(
        { lat: attendance.latitude, lng: attendance.longitude, recorded_at: new Date().toISOString() },
        {}
      );
      let row;
      if (point) {
        await client.query(
          `INSERT INTO user_location_history (user_id, project_id, attendance_id, lat, lng, source, recorded_at)
           VALUES ($1, $2, $3, $4, $5, 'check_in', $6)
           ON CONFLICT (user_id, recorded_at) DO NOTHING`,
          [attendance.user_id, attendance.project_id, attendance.attendance_id, point.lat, point.lng, point.recorded_at]
        );
        row = await upsertLivePoint(client, {
          userId: attendance.user_id,
          projectId: attendance.project_id,
          attendanceId: attendance.attendance_id,
          point,
          status: "started",
          source: "check_in",
        });
      }
      if (!row) {
        row = await setStatus(client, {
          userId: attendance.user_id,
          projectId: attendance.project_id,
          attendanceId: attendance.attendance_id,
          status: "started",
        });
      }
      await client.query("COMMIT");
      sendToViewers(toStatusEvent(row, attendance.user_name), row.project_id);
      if (row.lat !== null && row.lat !== undefined) sendToViewers(toLiveEvent(row, attendance.user_name), row.project_id);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("[location] check-in hook error:", err.message);
  }
}

async function onAttendanceCheckOut(attendance) {
  try {
    if (!attendance?.user_id) return;
    const point = normalizePoint(
      { lat: attendance.check_out_latitude, lng: attendance.check_out_longitude, recorded_at: new Date().toISOString() },
      {}
    );
    if (point) {
      await pool.query(
        `INSERT INTO user_location_history (user_id, project_id, attendance_id, lat, lng, source, recorded_at)
         VALUES ($1, $2, $3, $4, $5, 'check_out', $6)
         ON CONFLICT (user_id, recorded_at) DO NOTHING`,
        [attendance.user_id, attendance.project_id, attendance.attendance_id, point.lat, point.lng, point.recorded_at]
      );
    }
    const row = await setStatus(pool, {
      userId: attendance.user_id,
      projectId: attendance.project_id,
      attendanceId: attendance.attendance_id,
      status: "stopped",
    });
    sendToViewers(toStatusEvent(row, attendance.user_name), row.project_id);
  } catch (err) {
    console.error("[location] check-out hook error:", err.message);
  }
}

// ─── Retention ───────────────────────────────────────────────────────────────
let cronStarted = false;
function startLocationCrons() {
  if (cronStarted) return;
  cronStarted = true;
  // Every night at 3:30 AM delete history older than LOCATION_RETENTION_DAYS (default 90).
  cron.schedule(
    "30 3 * * *",
    async () => {
      try {
        let total = 0;
        for (;;) {
          const result = await pool.query(
            `DELETE FROM user_location_history
              WHERE location_id IN (
                SELECT location_id FROM user_location_history
                 WHERE recorded_at < NOW() - make_interval(days => $1)
                 LIMIT 10000)`,
            [RETENTION_DAYS]
          );
          total += result.rowCount;
          if (result.rowCount < 10000) break;
        }
        if (total) console.log(`[CRON] Deleted ${total} location points older than ${RETENTION_DAYS} days`);
      } catch (err) {
        console.error("[CRON] Location retention error:", err.message);
      }
    },
    { timezone: "Asia/Kolkata" }
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// Mobile app endpoints
// ═════════════════════════════════════════════════════════════════════════════

/**
 * @swagger
 * /api/location/session:
 *   get:
 *     summary: Should the app be tracking right now? (call on app start / resume)
 *     tags: [Location]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: |
 *           `tracking: true` with the open attendance when the user is checked in,
 *           plus the suggested tracker settings.
 *       401: { description: Missing or invalid token }
 */
router.get("/session", requireAuth, async (req, res) => {
  try {
    const attendance = await findOpenAttendance(req.user.user_id, null);
    res.json({
      tracking: Boolean(attendance),
      attendance_id: attendance?.attendance_id ?? null,
      project_id: attendance?.project_id ?? null,
      checked_in_at: attendance?.created_at ?? null,
      config: TRACKING_CONFIG,
    });
  } catch (err) {
    sendError(res, err, "Location session");
  }
});

/**
 * @swagger
 * /api/location/track:
 *   post:
 *     summary: Send GPS points (mobile app)
 *     description: |
 *       Accepts a batch of points so the app can send what it stored while
 *       offline. Points are only accepted while the user is checked in; the
 *       project comes from the attendance record. Re-sending the same points is
 *       harmless (duplicates by recorded_at are skipped).
 *     tags: [Location]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [points]
 *             properties:
 *               attendance_id: { type: integer, example: 456 }
 *               points:
 *                 type: array
 *                 maxItems: 500
 *                 items:
 *                   type: object
 *                   required: [lat, lng, recorded_at]
 *                   properties:
 *                     lat: { type: number, example: 19.076 }
 *                     lng: { type: number, example: 72.8777 }
 *                     accuracy: { type: number, example: 12.5 }
 *                     speed: { type: number, example: 1.2 }
 *                     heading: { type: number, example: 90 }
 *                     altitude: { type: number }
 *                     battery: { type: integer, example: 78 }
 *                     is_mocked: { type: boolean }
 *                     recorded_at: { type: string, format: date-time }
 *     responses:
 *       200: { description: "{ accepted, duplicates, rejected, attendance_id, server_time }" }
 *       400: { description: Invalid body }
 *       401: { description: Missing or invalid token }
 *       409: { description: "Not checked in (code: not_checked_in) — the app should stop tracking" }
 */
router.post("/track", requireAuth, async (req, res) => {
  try {
    const { points } = req.body || {};
    if (!Array.isArray(points) || points.length === 0) throw new LocationError(400, "points must be a non-empty array");
    if (points.length > MAX_POINTS_PER_REQUEST) {
      throw new LocationError(400, `Send at most ${MAX_POINTS_PER_REQUEST} points per request`);
    }

    const attendanceId = optionalInt(req.body.attendance_id);
    const attendance = await findOpenAttendance(req.user.user_id, attendanceId);
    if (!attendance || attendance.check_out_time) {
      throw new LocationError(409, "You are not checked in, so location is not being recorded", "not_checked_in");
    }

    // Allow a little clock drift before the check-in time.
    const notBefore = new Date(new Date(attendance.created_at).getTime() - 5 * 60 * 1000);
    const valid = [];
    for (const raw of points) {
      const point = normalizePoint(raw, { notBefore });
      if (point) valid.push(point);
    }
    const rejected = points.length - valid.length;
    if (!valid.length) {
      return res.json({ accepted: 0, duplicates: 0, rejected, attendance_id: attendance.attendance_id, server_time: new Date().toISOString() });
    }
    valid.sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));

    const userId = req.user.user_id;
    const projectId = attendance.project_id;
    const client = await pool.connect();
    let inserted = 0;
    let liveRow = null;
    try {
      await client.query("BEGIN");
      const column = (key) => valid.map((p) => p[key]);
      const insert = await client.query(
        `INSERT INTO user_location_history
           (user_id, project_id, attendance_id, lat, lng, accuracy, speed, heading, altitude, battery, is_mocked, recorded_at)
         SELECT $1, $2, $3, t.lat, t.lng, t.accuracy, t.speed, t.heading, t.altitude, t.battery, t.is_mocked, t.recorded_at
           FROM UNNEST($4::float8[], $5::float8[], $6::real[], $7::real[], $8::real[], $9::real[], $10::smallint[], $11::boolean[], $12::timestamptz[])
             AS t(lat, lng, accuracy, speed, heading, altitude, battery, is_mocked, recorded_at)
         ON CONFLICT (user_id, recorded_at) DO NOTHING`,
        [
          userId,
          projectId,
          attendance.attendance_id,
          column("lat"),
          column("lng"),
          column("accuracy"),
          column("speed"),
          column("heading"),
          column("altitude"),
          column("battery"),
          column("is_mocked"),
          column("recorded_at"),
        ]
      );
      inserted = insert.rowCount;
      liveRow = await upsertLivePoint(client, {
        userId,
        projectId,
        attendanceId: attendance.attendance_id,
        point: valid[valid.length - 1],
        status: "active",
      });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    if (liveRow) sendToViewers(toLiveEvent(liveRow, attendance.name || attendance.user_name), projectId);

    res.json({
      accepted: inserted,
      duplicates: valid.length - inserted,
      rejected,
      attendance_id: attendance.attendance_id,
      server_time: new Date().toISOString(),
    });
  } catch (err) {
    sendError(res, err, "Track location");
  }
});

/**
 * @swagger
 * /api/location/status:
 *   post:
 *     summary: Report the tracker's state (mobile app)
 *     description: |
 *       Tell the dashboard when tracking starts/stops or location becomes
 *       unavailable. `started` is only accepted while checked in.
 *     tags: [Location]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status: { type: string, enum: [started, stopped, paused, permission_denied, gps_off] }
 *               attendance_id: { type: integer }
 *     responses:
 *       200: { description: The stored status }
 *       400: { description: Invalid status }
 *       401: { description: Missing or invalid token }
 *       409: { description: Not checked in }
 */
router.post("/status", requireAuth, async (req, res) => {
  try {
    const status = String(req.body?.status || "").trim().toLowerCase();
    if (!CLIENT_STATUSES.includes(status)) {
      throw new LocationError(400, `status must be one of: ${CLIENT_STATUSES.join(", ")}`);
    }
    const attendance = await findOpenAttendance(req.user.user_id, optionalInt(req.body?.attendance_id));
    if (!attendance || (attendance.check_out_time && status !== "stopped")) {
      throw new LocationError(409, "You are not checked in", "not_checked_in");
    }
    const row = await setStatus(pool, {
      userId: req.user.user_id,
      projectId: attendance.project_id,
      attendanceId: attendance.attendance_id,
      status,
    });
    sendToViewers(toStatusEvent(row, attendance.name || attendance.user_name), row.project_id);
    res.json({ status: row.status, status_at: row.status_at, attendance_id: row.attendance_id });
  } catch (err) {
    sendError(res, err, "Location status");
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// Admin endpoints
// ═════════════════════════════════════════════════════════════════════════════

/**
 * @swagger
 * /api/location/live:
 *   get:
 *     summary: Everyone currently checked in, with their latest location
 *     description: |
 *       Admins see every project; other viewers need the "/live-location" page
 *       permission and see only their own projects. `connection` is `online`
 *       (updated in the last 2 min), `stale` (2–10 min) or `offline`.
 *     tags: [Location]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: project_id
 *         schema: { type: integer }
 *     responses:
 *       200: { description: "{ users: [...], server_time }" }
 *       401: { description: Missing or invalid token }
 *       403: { description: No access to live locations }
 */
router.get("/live", requireAuth, async (req, res) => {
  try {
    const scope = await requireViewer(req);
    const projectId = optionalInt(req.query.project_id);
    if (projectId !== null && !canSeeProject(scope, projectId)) throw new LocationError(403, "You don't have access to this project");

    const result = await pool.query(
      `SELECT DISTINCT ON (a.user_id)
              a.user_id, a.attendance_id, a.project_id, a.created_at AS checked_in_at,
              a.latitude AS check_in_lat, a.longitude AS check_in_lng,
              COALESCE(u.name, a.user_name) AS name, u.role, u.phone_number,
              p.project_name,
              l.lat, l.lng, l.accuracy, l.speed, l.heading, l.battery, l.is_mocked,
              l.recorded_at, l.status, l.status_at, l.attendance_id AS live_attendance_id
         FROM attendance a
         JOIN auth_users u ON u.user_id = a.user_id
         LEFT JOIN projects p ON p.project_id = a.project_id
         LEFT JOIN user_live_location l ON l.user_id = a.user_id
        WHERE a.check_out_time IS NULL
          AND a.created_at > NOW() - INTERVAL '${OPEN_ATTENDANCE_HOURS} hours'
          AND ($1::int IS NULL OR a.project_id = $1)
          AND ($2::boolean OR a.project_id::text = ANY($3::text[]))
        ORDER BY a.user_id, a.created_at DESC`,
      [projectId, scope.allProjects, [...scope.projectIds]]
    );

    const now = Date.now();
    const users = result.rows.map((row) => {
      // A live row left over from an earlier session is not this session's location.
      const current = row.live_attendance_id === row.attendance_id;
      const recordedAt = current && row.recorded_at ? new Date(row.recorded_at) : null;
      const ageSeconds = recordedAt ? Math.max(0, Math.round((now - recordedAt.getTime()) / 1000)) : null;
      const connection =
        ageSeconds === null ? "no_signal" : ageSeconds <= ONLINE_WINDOW_SECONDS ? "online" : ageSeconds <= OFFLINE_WINDOW_SECONDS ? "stale" : "offline";
      return {
        user_id: row.user_id,
        name: row.name,
        role: row.role,
        phone_number: row.phone_number,
        project_id: row.project_id,
        project_name: row.project_name,
        attendance_id: row.attendance_id,
        checked_in_at: row.checked_in_at,
        lat: current ? row.lat : null,
        lng: current ? row.lng : null,
        accuracy: current ? row.accuracy : null,
        speed: current ? row.speed : null,
        heading: current ? row.heading : null,
        battery: current ? row.battery : null,
        is_mocked: current ? row.is_mocked : false,
        recorded_at: recordedAt ? recordedAt.toISOString() : null,
        last_seen_seconds: ageSeconds,
        status: current ? row.status : "started",
        status_at: current ? row.status_at : row.checked_in_at,
        connection,
        check_in_lat: optionalNumber(row.check_in_lat),
        check_in_lng: optionalNumber(row.check_in_lng),
      };
    });

    res.json({ users, server_time: new Date(now).toISOString(), online_window_seconds: ONLINE_WINDOW_SECONDS, offline_window_seconds: OFFLINE_WINDOW_SECONDS });
  } catch (err) {
    sendError(res, err, "Live locations");
  }
});

function distanceMeters(a, b) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * @swagger
 * /api/location/history/{userId}:
 *   get:
 *     summary: A user's route for a time range
 *     description: |
 *       Defaults to the last 24 hours, or the whole session when
 *       `attendance_id` is given. Long ranges are thinned to `max_points`
 *       (first and last points are always kept). `distance_m` is measured on
 *       all points, ignoring readings less accurate than 100 m.
 *     tags: [Location]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: attendance_id
 *         schema: { type: integer }
 *       - in: query
 *         name: max_points
 *         schema: { type: integer, default: 1500, maximum: 5000 }
 *     responses:
 *       200: { description: "{ user, from, to, total_points, returned_points, distance_m, points: [...] }" }
 *       400: { description: Invalid range }
 *       401: { description: Missing or invalid token }
 *       403: { description: No access }
 */
router.get("/history/:userId", requireAuth, async (req, res) => {
  try {
    const scope = await requireViewer(req);
    const userId = String(req.params.userId || "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new LocationError(400, "userId must be a UUID");

    const attendanceId = optionalInt(req.query.attendance_id);
    const to = req.query.to ? new Date(req.query.to) : new Date();
    const from = req.query.from ? new Date(req.query.from) : new Date(to.getTime() - 24 * 60 * 60 * 1000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
      throw new LocationError(400, "from and to must be valid date-times with from before to");
    }
    if (to - from > 31 * 24 * 60 * 60 * 1000) throw new LocationError(400, "The range can be at most 31 days");
    const maxPoints = Math.min(MAX_HISTORY_POINTS, Math.max(2, optionalInt(req.query.max_points) || DEFAULT_HISTORY_POINTS));

    const userRes = await pool.query("SELECT user_id, name, role FROM auth_users WHERE user_id = $1", [userId]);
    if (!userRes.rows[0]) throw new LocationError(404, "User not found");

    const params = [userId, scope.allProjects, [...scope.projectIds]];
    let rangeCondition;
    if (attendanceId !== null) {
      params.push(attendanceId);
      rangeCondition = `h.attendance_id = $${params.length}`;
    } else {
      params.push(from.toISOString(), to.toISOString());
      rangeCondition = `h.recorded_at BETWEEN $${params.length - 1} AND $${params.length}`;
    }
    const result = await pool.query(
      `SELECT h.lat, h.lng, h.accuracy, h.speed, h.heading, h.battery, h.is_mocked, h.source, h.recorded_at, h.project_id, h.attendance_id
         FROM user_location_history h
        WHERE h.user_id = $1 AND ${rangeCondition}
          AND ($2::boolean OR h.project_id::text = ANY($3::text[]))
        ORDER BY h.recorded_at ASC
        LIMIT 200000`,
      params
    );

    const all = result.rows;
    let distance = 0;
    let previous = null;
    for (const point of all) {
      if (point.accuracy !== null && point.accuracy > 100) continue;
      if (previous) distance += distanceMeters(previous, point);
      previous = point;
    }

    let points = all;
    if (all.length > maxPoints) {
      const step = (all.length - 1) / (maxPoints - 1);
      points = Array.from({ length: maxPoints }, (_, i) => all[Math.round(i * step)]);
    }

    res.json({
      user: userRes.rows[0],
      from: attendanceId !== null ? all[0]?.recorded_at ?? null : from.toISOString(),
      to: attendanceId !== null ? all[all.length - 1]?.recorded_at ?? null : to.toISOString(),
      attendance_id: attendanceId,
      total_points: all.length,
      returned_points: points.length,
      distance_m: Math.round(distance),
      points,
    });
  } catch (err) {
    sendError(res, err, "Location history");
  }
});

module.exports = {
  router,
  locationWsHandler,
  onAttendanceCheckIn,
  onAttendanceCheckOut,
  startLocationCrons,
};
