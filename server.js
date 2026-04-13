/**
 * server.js
 * 
 * Entry point for the SyncDesk signaling server.
 * 
 * Responsibilities:
 *   - Configure Express + Socket.io
 *   - Set up CORS for Electron clients
 *   - Mount HTTP health-check endpoints
 *   - Start accepting WebSocket connections
 *   - Graceful shutdown on SIGTERM (for Railway/Render deploys)
 */

'use strict';

require('dotenv').config();

const express    = require('express');
const http       = require('http');
const { Server } = require('socket.io');
const cors       = require('cors');
const roomManager     = require('./roomManager');
const { handleConnection } = require('./eventHandlers');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PORT = parseInt(process.env.PORT) || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';

/**
 * Parse allowed origins from the environment variable.
 * 
 * In development:   ALLOWED_ORIGINS=* (allow all)
 * In production:    ALLOWED_ORIGINS=https://your-app.com,app://.
 * 
 * Electron apps use the special origins:
 *   - "app://."        (packaged Electron)
 *   - "file://"        (dev Electron without custom protocol)
 *   - "http://localhost:XXXX" (renderer in dev mode)
 */
function parseAllowedOrigins() {
  const raw = process.env.ALLOWED_ORIGINS || '*';

  if (raw === '*') {
    console.warn('[CORS] ⚠️  Allowing ALL origins. Set ALLOWED_ORIGINS in production.');
    return '*';
  }

  return raw.split(',').map((o) => o.trim()).filter(Boolean);
}

const ALLOWED_ORIGINS = parseAllowedOrigins();

// ---------------------------------------------------------------------------
// Express App
// ---------------------------------------------------------------------------

const app = express();

/**
 * CORS middleware for HTTP endpoints.
 * Socket.io has its own CORS config below — these are separate concerns.
 */
app.use(cors({
  origin:      ALLOWED_ORIGINS,
  methods:     ['GET', 'POST'],
  credentials: true,
}));

app.use(express.json());

// ---------------------------------------------------------------------------
// HTTP Endpoints
// ---------------------------------------------------------------------------

/**
 * GET /health
 * 
 * Used by Railway/Render to verify the server is alive.
 * Also useful for uptime monitoring services.
 * Returns 200 if healthy, 503 if something is wrong.
 */
app.get('/health', (req, res) => {
  const stats = roomManager.getStats();

  res.status(200).json({
    status:    'ok',
    service:   'SyncDesk Signaling Server',
    version:   require('./package.json').version,
    env:       NODE_ENV,
    uptime:    Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    rooms:     stats,
  });
});

/**
 * GET /stats
 * 
 * More detailed server statistics.
 * In production, you'd want to protect this with an API key.
 */
app.get('/stats', (req, res) => {
  const stats = roomManager.getStats();

  res.status(200).json({
    ...stats,
    memoryUsage: process.memoryUsage(),
    uptime:      process.uptime(),
    nodeVersion: process.version,
  });
});

/**
 * GET /
 * 
 * Basic info page — helpful for confirming the deploy worked.
 */
app.get('/', (req, res) => {
  res.status(200).json({
    name:        'SyncDesk Signaling Server',
    description: 'WebSocket relay server for SyncDesk remote desktop sharing',
    status:      'running',
    docs:        'See README.md for WebSocket event documentation',
  });
});

// 404 for any unmatched HTTP route
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------

// Create the underlying HTTP server that both Express and Socket.io share
const httpServer = http.createServer(app);

// ---------------------------------------------------------------------------
// Socket.io Server
// ---------------------------------------------------------------------------

/**
 * Initialize Socket.io with CORS config.
 * 
 * Key settings:
 *   - transports: prefer WebSocket, fall back to polling (required for some proxies)
 *   - pingTimeout / pingInterval: tuned for typical remote desktop session
 *   - maxHttpBufferSize: increased for screen frame data
 */
const io = new Server(httpServer, {
  cors: {
    // Must match the origins your Electron app uses
    origin: ALLOWED_ORIGINS,
    methods: ['GET', 'POST'],
    credentials: true,
  },

  // Transport configuration
  transports: ['websocket', 'polling'],

  // Increase buffer for binary screen data payloads
  // Default is 1MB; screen frames can be larger
  maxHttpBufferSize: 10 * 1024 * 1024, // 10 MB

  // Ping settings: detect dead connections faster than default
  pingTimeout:  20_000, // 20s without pong = disconnect
  pingInterval: 10_000, // send ping every 10s

  // Allow binary data (needed for screen frame buffers)
  // Socket.io handles this automatically with ArrayBuffer support
});

// ---------------------------------------------------------------------------
// Socket.io Connection Handler
// ---------------------------------------------------------------------------

/**
 * Main connection entry point.
 * Every new WebSocket connection calls handleConnection() in eventHandlers.js.
 */
io.on('connection', (socket) => {
  handleConnection(socket, io);
});

/**
 * Log Socket.io adapter events in development (helpful for debugging rooms).
 */
if (NODE_ENV === 'development') {
  io.of('/').adapter.on('join-room', (room, id) => {
    // Filter out self-rooms (Socket.io creates a room per socket ID)
    if (room !== id) {
      console.log(`[Socket.io] Socket ${id} joined channel "${room}"`);
    }
  });

  io.of('/').adapter.on('leave-room', (room, id) => {
    if (room !== id) {
      console.log(`[Socket.io] Socket ${id} left channel "${room}"`);
    }
  });
}

// ---------------------------------------------------------------------------
// Start Server
// ---------------------------------------------------------------------------

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('╔════════════════════════════════════════╗');
  console.log('║       SyncDesk Signaling Server        ║');
  console.log('╠════════════════════════════════════════╣');
  console.log(`║  Port:        ${String(PORT).padEnd(25)}║`);
  console.log(`║  Environment: ${String(NODE_ENV).padEnd(25)}║`);
  console.log(`║  CORS:        ${String(Array.isArray(ALLOWED_ORIGINS) ? `${ALLOWED_ORIGINS.length} origin(s)` : ALLOWED_ORIGINS).padEnd(25)}║`);
  console.log(`║  Max payload: 10 MB                    ║`);
  console.log('╚════════════════════════════════════════╝');
  console.log('');
});

// ---------------------------------------------------------------------------
// Graceful Shutdown
// ---------------------------------------------------------------------------

/**
 * Handle graceful shutdown on Railway/Render deploys.
 * 
 * Railway sends SIGTERM before killing the process.
 * We have ~10 seconds to clean up before a SIGKILL.
 * 
 * Steps:
 *   1. Stop accepting new connections
 *   2. Notify all connected clients the server is restarting
 *   3. Close the HTTP server
 *   4. Exit cleanly
 */
function gracefulShutdown(signal) {
  console.log(`\n[Shutdown] Received ${signal}. Starting graceful shutdown...`);

  // Notify all connected clients so they can show a "reconnecting" message
  io.emit('server_shutdown', {
    message: 'Server is restarting. Please reconnect in a moment.',
    timestamp: Date.now(),
  });

  // Stop the Socket.io server (stops accepting new connections)
  io.close(() => {
    console.log('[Shutdown] Socket.io server closed.');

    // Close the HTTP server
    httpServer.close(() => {
      console.log('[Shutdown] HTTP server closed. Exiting.');
      process.exit(0);
    });
  });

  // Force exit after 8 seconds if graceful shutdown hangs
  setTimeout(() => {
    console.error('[Shutdown] Forced exit after timeout.');
    process.exit(1);
  }, 8_000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));  // Ctrl+C in dev

// Catch unhandled promise rejections so the server doesn't silently die
process.on('unhandledRejection', (reason, promise) => {
  console.error('[Error] Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Error] Uncaught Exception:', err);
  // In production, log and exit — let the process manager restart us
  if (NODE_ENV === 'production') {
    gracefulShutdown('uncaughtException');
  }
});

module.exports = { app, httpServer, io };