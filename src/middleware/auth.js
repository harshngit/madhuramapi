const jwt = require("jsonwebtoken");

// Reads the signed-in user from a JWT issued by /api/auth (payload: user_id, email, role).
// Returns null when the token is missing, malformed or expired.
function verifyToken(rawToken) {
  if (!rawToken || !process.env.JWT_SECRET) return null;
  const token = String(rawToken).startsWith("Bearer ") ? String(rawToken).slice(7) : String(rawToken);
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    return payload && payload.user_id ? payload : null;
  } catch {
    return null;
  }
}

// Express middleware: rejects the request with 401 unless it carries a valid token,
// and exposes the token's user as req.user.
function requireAuth(req, res, next) {
  const user = verifyToken(req.headers.authorization);
  if (!user) return res.status(401).json({ error: "Authentication required" });
  req.user = user;
  next();
}

module.exports = { verifyToken, requireAuth };
