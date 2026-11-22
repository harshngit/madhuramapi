# Live location tracking — mobile app guide

The Flutter app shares the user's location while they are **checked in**. Admins see everyone on a live map in the web app (**Live Location** in the sidebar) and can draw a person's route.

The backend and web app are done. This guide is what the mobile app needs to do.

---

## How it works

```
Check-in (existing POST /api/attendance)
   └─ backend starts the session, places the user at the check-in location
App starts the tracker
   └─ every ~20 s / ~25 m: collect a point → queue it locally
   └─ every ~30 s: POST /api/location/track with the queued points
Phone loses permission / GPS → POST /api/location/status
Check-out (existing PUT /api/attendance/checkout/:id)
   └─ backend ends the session; app stops the tracker
```

- Tracking runs **only between check-in and check-out**. The backend rejects points from a user who is not checked in (`409`, `code: "not_checked_in"`), so the app must stop when it sees that.
- The web map marks a person **Live** if their last point is under 2 minutes old, **Delayed** up to 10 minutes, and **Offline** after that. So send at least one point a minute, even when the person is standing still.

---

## API

Base URL: `https://api.madhuram.enterprises`. Every call needs the login token:

```
Authorization: Bearer <token from /api/auth/login>
```

The user always comes from the token. Do not send `user_id`.

### 1. `GET /api/location/session` — should I be tracking?

Call it on app start, on resume, and after a reboot. If `tracking` is `true`, start (or keep) the tracker.

```json
{
  "tracking": true,
  "attendance_id": 456,
  "project_id": 12,
  "checked_in_at": "2026-11-22T04:15:07.963Z",
  "config": { "interval_seconds": 20, "distance_filter_meters": 25, "max_batch_points": 500 }
}
```

Use `config` for the tracker settings, so they can be tuned from the server without an app release.

### 2. `POST /api/location/track` — send points

```json
{
  "attendance_id": 456,
  "points": [
    {
      "lat": 19.0760,
      "lng": 72.8777,
      "accuracy": 12.5,
      "speed": 1.2,
      "heading": 90,
      "altitude": 14.0,
      "battery": 78,
      "is_mocked": false,
      "recorded_at": "2026-11-22T10:15:30Z"
    }
  ]
}
```

| Field | Required | Notes |
|---|---|---|
| `lat`, `lng` | yes | Degrees. `0,0` and out-of-range values are dropped. |
| `recorded_at` | yes | **Device time when the reading was taken**, ISO 8601 UTC. Not the send time. |
| `accuracy` | no | Metres (`Position.accuracy`). Points worse than 100 m are left out of route distance. |
| `speed`, `heading`, `altitude` | no | From `Position`. |
| `battery` | no | 0–100 (`battery_plus`). Shown to admins; ≤ 15% is highlighted. |
| `is_mocked` | no | `Position.isMocked`. Admins see a warning for fake locations. |
| `attendance_id` | no | Recommended. Without it the server uses the user's open check-in. |

- Up to **500 points** per request. Send the oldest first if you have more.
- Re-sending a batch is safe, because points with the same `recorded_at` are skipped. So if a request times out, just send it again.
- Points taken more than 5 minutes before check-in, or more than 2 minutes in the future, are rejected.

Response:

```json
{ "accepted": 12, "duplicates": 0, "rejected": 0, "attendance_id": 456, "server_time": "2026-11-22T10:15:31.002Z" }
```

| Status | What the app should do |
|---|---|
| `200` | Remove the sent points from the local queue. |
| `400` | Bad body. Remove those points (resending won't help) and log it. |
| `401` | Token expired. Keep the queue and send the user to login. |
| `409` `not_checked_in` | Stop the tracker and clear the queue. The user has checked out, possibly from another device or by an admin. |
| `5xx` / no network | Keep the queue and retry with backoff (see below). |

### 3. `POST /api/location/status` — tell admins what's happening

```json
{ "status": "gps_off", "attendance_id": 456 }
```

`status` is one of:

| Status | Send when |
|---|---|
| `started` | The tracker started (after check-in or after a restart). |
| `paused` | Tracking is temporarily paused, if the app ever needs this. |
| `permission_denied` | Location permission was revoked or downgraded. |
| `gps_off` | Location services were turned off (`Geolocator.getServiceStatusStream`). |
| `stopped` | The tracker stopped for any reason other than check-out. |

Admins see `permission_denied` and `gps_off` in red, with the last known location. When points start arriving again the person goes back to normal automatically, so there is no need to send `started` again.

You don't need to send anything at check-in or check-out, because the backend does that itself.

---

## Flutter implementation

The app already has `geolocator` and `permission_handler`. Add:

```yaml
dependencies:
  battery_plus: ^6.0.0       # battery level per point
  sqflite: ^2.3.0            # or hive / drift — a durable offline queue
  connectivity_plus: ^6.0.0  # optional: flush as soon as the network returns
```

### Permissions — keep it to "while in use"

Both platforms let a tracker **started while the app is open** keep running in the background with only *while-in-use* permission:

- **Android:** a foreground service of type `location` with a persistent notification.
- **iOS:** the blue location indicator.

Check-in always happens with the app open, so this covers the main flow. It also avoids the Google Play background-location declaration and the "Always" prompt on iOS.

The trade-off is that if the OS kills the app, or the phone reboots, tracking can only resume once the user opens the app again (`/session` handles that). Ask for "Always" / `ACCESS_BACKGROUND_LOCATION` only if the business needs tracking to survive app kills, and then complete the Play declaration (form and short video).

**Android** — `android/app/src/main/AndroidManifest.xml`:

```xml
<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />
<uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_LOCATION" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
<uses-permission android:name="android.permission.WAKE_LOCK" />
```

Ask for the notification permission on Android 13+, otherwise the foreground notification is hidden. Also ask users to exclude the app from battery optimisation, because some OEMs (Xiaomi, Oppo, Vivo, Samsung) kill foreground services aggressively. Link to the battery settings from a help screen.

**iOS** — `ios/Runner/Info.plist`:

```xml
<key>NSLocationWhenInUseUsageDescription</key>
<string>Madhuram shares your location with your project admins while you are checked in, so they can see where field staff are.</string>
<key>NSLocationAlwaysAndWhenInUseUsageDescription</key>
<string>Madhuram shares your location with your project admins while you are checked in, so they can see where field staff are.</string>
<key>UIBackgroundModes</key>
<array>
  <string>location</string>
</array>
```

### Tracker settings

```dart
LocationSettings trackerSettings(int intervalSeconds, int distanceMeters) {
  if (Platform.isAndroid) {
    return AndroidSettings(
      accuracy: LocationAccuracy.high,
      distanceFilter: 0, // time-based; the sampler below applies the distance rule
      intervalDuration: Duration(seconds: intervalSeconds),
      foregroundNotificationConfig: const ForegroundNotificationConfig(
        notificationTitle: 'Location sharing on',
        notificationText: 'Your location is shared with your admins while you are checked in.',
        enableWakeLock: true,
        setOngoing: true,
      ),
    );
  }
  return AppleSettings(
    accuracy: LocationAccuracy.high,
    activityType: ActivityType.otherNavigation,
    distanceFilter: distanceMeters,
    pauseLocationUpdatesAutomatically: false,
    allowBackgroundLocationUpdates: true,
    showBackgroundLocationIndicator: true,
  );
}
```

### Tracker service (sketch)

```dart
class LocationTracker {
  StreamSubscription<Position>? _positions;
  StreamSubscription<ServiceStatus>? _gps;
  Timer? _flushTimer, _heartbeat;
  Position? _lastKept;
  int? _attendanceId;
  late TrackerConfig config;
  final _battery = Battery();

  Future<void> start({required int attendanceId, required TrackerConfig config}) async {
    if (_positions != null) return; // already running
    _attendanceId = attendanceId;
    this.config = config;

    final permission = await Geolocator.checkPermission();
    if (permission == LocationPermission.denied || permission == LocationPermission.deniedForever) {
      await api.locationStatus('permission_denied', attendanceId);
      return; // show the in-app banner explaining how to enable it
    }

    _positions = Geolocator.getPositionStream(
      locationSettings: trackerSettings(config.intervalSeconds, config.distanceMeters),
    ).listen(_onPosition, onError: (_) => api.locationStatus('gps_off', attendanceId));

    _gps = Geolocator.getServiceStatusStream().listen((status) {
      api.locationStatus(status == ServiceStatus.disabled ? 'gps_off' : 'started', attendanceId);
    });

    // iOS delivers nothing while standing still with a distance filter, so take a reading
    // at least once a minute to keep the person "Live" on the map.
    _heartbeat = Timer.periodic(const Duration(seconds: 60), (_) async {
      if (_lastKept == null || DateTime.now().difference(_lastKept!.timestamp).inSeconds >= 55) {
        try {
          _onPosition(await Geolocator.getCurrentPosition(desiredAccuracy: LocationAccuracy.high));
        } catch (_) {}
      }
    });

    _flushTimer = Timer.periodic(const Duration(seconds: 30), (_) => flush());
    await api.locationStatus('started', attendanceId);
  }

  // Keep a point every `interval` seconds, or sooner if the person moved `distance` metres.
  Future<void> _onPosition(Position p) async {
    final last = _lastKept;
    if (last != null) {
      final seconds = p.timestamp.difference(last.timestamp).inSeconds;
      final metres = Geolocator.distanceBetween(last.latitude, last.longitude, p.latitude, p.longitude);
      if (seconds < config.intervalSeconds && metres < config.distanceMeters) return;
    }
    _lastKept = p;
    await queue.add({
      'lat': p.latitude,
      'lng': p.longitude,
      'accuracy': p.accuracy,
      'speed': p.speed,
      'heading': p.heading,
      'altitude': p.altitude,
      'battery': await _battery.batteryLevel,
      'is_mocked': p.isMocked,
      'recorded_at': p.timestamp.toUtc().toIso8601String(),
    });
  }

  Future<void> flush() async {
    final batch = await queue.peek(limit: 500); // oldest first
    if (batch.isEmpty) return;
    final res = await api.post('/api/location/track', {'attendance_id': _attendanceId, 'points': batch});
    if (res.statusCode == 200 || res.statusCode == 400) {
      await queue.remove(batch);
    } else if (res.statusCode == 409) {
      await stop(clearQueue: true); // checked out elsewhere
    } else if (res.statusCode == 401) {
      // keep the queue; send the user to login
    } // 5xx / network: keep the queue; next tick retries (back off: 30s → 1m → 2m → 5m max)
  }

  Future<void> stop({bool clearQueue = false}) async {
    await _positions?.cancel();
    await _gps?.cancel();
    _flushTimer?.cancel();
    _heartbeat?.cancel();
    _positions = null;
    _lastKept = null;
    if (!clearQueue) await flush(); // send what is left before stopping
    if (clearQueue) await queue.clear();
  }
}
```

### Where to call it

| Moment | Call |
|---|---|
| Check-in succeeds ([attendance_page.dart](lib/pages/attendance_page.dart)) | `tracker.start(attendanceId: response['attendance_id'], config: …)` |
| Check-out succeeds | `tracker.stop()`. It flushes the queue first, and the backend marks the session stopped. |
| App start / resume / after login | `GET /api/location/session`. If `tracking`, call `tracker.start(...)`; if not, call `tracker.stop(clearQueue: true)`. |
| Logout | `tracker.stop(clearQueue: true)` |
| Network comes back (`connectivity_plus`) | `tracker.flush()` |

### UI

- While tracking, show a visible **"Location sharing on"** chip on the attendance and home screens.
- If permission is denied or GPS is off, show a banner with a button that opens settings (`Geolocator.openAppSettings()` / `openLocationSettings()`), and report the status as above.
- Before asking for permission, explain in one line why the app needs it. Both stores want this.

---

## Store review

- **Google Play:** with the while-in-use approach above, fill in the *foreground service* declaration (type `location`) in Play Console. Only if you add `ACCESS_BACKGROUND_LOCATION` do you also need the *background location* declaration and a short video of the feature.
- **App Store:** the purpose strings above must describe the actual use. Mention live location sharing for checked-in staff in the review notes, with a demo login.

---

## Testing checklist

- [ ] Check in, and the person appears on the web map within ~30 s.
- [ ] Walk ~100 m, and the marker moves while the web page is open (no reload).
- [ ] Lock the phone for 5 minutes. Points keep arriving (Android notification visible / iOS blue indicator).
- [ ] Turn on airplane mode, walk, turn it off. The route fills in the gap and nothing is duplicated.
- [ ] Turn GPS off. The web app shows "GPS turned off" in red. Turn it on again and it clears.
- [ ] Revoke location permission. The web app shows "Location permission turned off".
- [ ] Check out. The notification disappears and the person leaves the map.
- [ ] Kill the app while checked in, then open it. `/session` resumes tracking.
- [ ] Stand still for 3 minutes. The person stays "Live" (heartbeat).
- [ ] Battery drain over a full shift is acceptable (target: under ~10%/hour).

---

## For reference: what the backend stores

- `user_location_history`: every point (user, project, attendance, lat/lng, accuracy, speed, heading, altitude, battery, mocked, recorded_at). It's deleted after `LOCATION_RETENTION_DAYS`, which defaults to 90.
- `user_live_location`: each user's latest point and tracking status.
- Admin web endpoints: `GET /api/location/live` and `GET /api/location/history/{userId}`. The real-time feed is the authenticated socket `/ws/location`. Full docs are at `/docs` under **Location**.
