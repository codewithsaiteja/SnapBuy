const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const dotenv = require('dotenv');
const rateLimit = require('express-rate-limit');

dotenv.config();

// Force Node.js DNS to prefer IPv4 — fixes mongodb+srv SRV lookup on Windows
require('dns').setDefaultResultOrder('ipv4first');

// ─── Environment Variable Validation ───────────────────────────────────────────
const requiredEnvVars = ['MONGO_URI', 'JWT_SECRET', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'GROQ_API_KEY'];
const missingVars = requiredEnvVars.filter((envVar) => !process.env[envVar]);

if (missingVars.length > 0) {
  console.error(`[FATAL] Missing required environment variables: ${missingVars.join(', ')}`);
  process.exit(1);
}

const app = express();

// Trust reverse proxy (Render / Vercel / Nginx) so express-rate-limit reads client IP safely
app.set('trust proxy', 1);

// ─── Security Headers ──────────────────────────────────────────────────────────
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// ─── Rate Limiting ─────────────────────────────────────────────────────────────
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  message: { success: false, error: 'Too many requests. Please wait a moment before trying again.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === '/health',
});

// ─── CORS — allow localhost (dev) + deployed Vercel frontend (prod) ────────────
const envOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map((o) => o.trim().replace(/\/$/, ''))
  .filter(Boolean);

const ALLOWED_ORIGINS = new Set([
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
  'https://snap-buy-woad.vercel.app',
  ...envOrigins,
]);

const PREVIEW_ORIGIN_REGEX = /^https:\/\/snap-buy-[a-z0-9-]+\.vercel\.app$/i;

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    const normalized = origin.replace(/\/$/, '');
    if (ALLOWED_ORIGINS.has(normalized) || PREVIEW_ORIGIN_REGEX.test(normalized)) {
      return callback(null, true);
    }
    console.warn(`[CORS] Rejected disallowed origin: ${origin}`);
    return callback(null, false);
  },
  credentials: true,
}));

// ─── Body parser — store raw body for Razorpay webhook verification ────────────
app.use(express.json({
  limit: '1mb',
  verify: (req, _res, buf) => { req.rawBody = buf.toString(); },
}));

// ─── MongoDB Connection with Resilient Retry ──────────────────────────────────
let dbLastError = null;
let reconnectTimer = null;
let retryDelayMs = 5000;

async function connectDB() {
  if (mongoose.connection.readyState === 1 || mongoose.connection.readyState === 2) {
    return;
  }

  try {
    await mongoose.connect(process.env.MONGO_URI, {
      serverSelectionTimeoutMS: 10000,
    });
    dbLastError = null;
    retryDelayMs = 5000;
    console.log('MongoDB Connected (Primary URI)');
  } catch (err) {
    dbLastError = err.message;
    console.warn('Primary MongoDB Connection Failed:', err.message);

    // Localhost fallback only in non-production environments
    if (process.env.NODE_ENV !== 'production') {
      try {
        await mongoose.connect('mongodb://127.0.0.1:27017/agentic_checkout', {
          serverSelectionTimeoutMS: 4000,
        });
        dbLastError = null;
        retryDelayMs = 5000;
        console.log('MongoDB Connected (Local Fallback)');
        return;
      } catch (fallbackErr) {
        dbLastError = fallbackErr.message;
        console.error('MongoDB Local Fallback Error:', fallbackErr.message);
      }
    }

    // Schedule exponential-backoff retry so recovery is automatic once cluster/network returns
    if (!reconnectTimer) {
      const waitMs = retryDelayMs;
      retryDelayMs = Math.min(retryDelayMs * 2, 30000);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectDB();
      }, waitMs);
    }
  }
}

mongoose.connection.on('disconnected', () => {
  if (!reconnectTimer) {
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectDB();
    }, 5000);
  }
});

connectDB();

// ─── Health endpoints (available even if DB is temporarily disconnected) ───────
function buildHealthPayload() {
  const readyState = mongoose.connection.readyState;
  const dbConnected = readyState === 1;
  return {
    message: 'SnapBuy API is running',
    status: dbConnected ? 'ok' : 'degraded',
    version: '2.1.0',
    database: dbConnected ? 'connected' : 'disconnected',
    aiConfigured: Boolean(process.env.GROQ_API_KEY),
    paymentsConfigured: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
    uptimeSeconds: Math.round(process.uptime()),
  };
}

app.get('/', (_req, res) => {
  res.json(buildHealthPayload());
});

app.get('/api/health', (_req, res) => {
  const payload = buildHealthPayload();
  res.status(payload.database === 'connected' ? 200 : 503).json(payload);
});

// Apply rate limiting to all /api routes
app.use('/api', apiLimiter);

// Fail fast with clean 503 instead of hanging 10s on Mongoose bufferTimeoutMS when DB is offline
app.use('/api', (req, res, next) => {
  if (req.path === '/health') return next();
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      success: false,
      code: 'DB_UNAVAILABLE',
      error: 'Database connection is temporarily unavailable. Please try again in a moment.',
    });
  }
  return next();
});

// ─── Routes ────────────────────────────────────────────────────────────────────
app.use('/api/auth', require('./routes/authRoutes'));
app.use('/api',      require('./routes/orderRoutes'));

// ─── Global Error Handler ──────────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error('[SERVER ERROR]', err.message);
  res.status(err.status || 500).json({
    success: false,
    error: 'An unexpected server error occurred. Please try again.',
  });
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
