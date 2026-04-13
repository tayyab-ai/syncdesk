/**
 * eventHandlers.js
 * 
 * Contains all Socket.io event handler logic.
 * Each handler is a pure function that receives (socket, io, roomManager)
 * so they're easy to test in isolation.
 * 
 * Event flow overview:
 * 
 *   HOST connects
 *     → server emits "room_created" { code }
 *   
 *   GUEST sends "join_room" { code }
 *     → server emits "permission_request" to HOST
 *     → HOST sends "permission_response" { code, decision: 'accepted'|'rejected' }
 *       → if accepted: both get "room_ready"
 *       → if rejected: both get "room_rejected", room closed
 *   
 *   Either peer sends relay events (screen_data, mouse_event, etc.)
 *     → server forwards to the other peer in the room
 *   
 *   Either peer disconnects
 *     → server emits "peer_disconnected" to remaining peer, room closed
 */

const roomManager = require('./roomManager');

// ---------------------------------------------------------------------------
// Relay event types that are forwarded between peers without modification.
// Any event NOT in this list will be ignored (security: prevents spoofing
// internal server events like "disconnect" or "room_created").
// ---------------------------------------------------------------------------
const RELAYABLE_EVENTS = new Set([
  'screen_data',       // Raw screen frame / encoded video chunk
  'mouse_event',       // Mouse position, clicks, scroll
  'keyboard_event',    // Key press/release
  'clipboard_data',    // Clipboard sync
  'webrtc_offer',      // WebRTC SDP offer (for peer-to-peer upgrade)
  'webrtc_answer',     // WebRTC SDP answer
  'webrtc_ice',        // WebRTC ICE candidate
  'cursor_update',     // Cursor shape/visibility changes
  'display_info',      // Screen resolution / display metadata
  'quality_change',    // Stream quality negotiation
]);

// ---------------------------------------------------------------------------
// Connection Handler
// ---------------------------------------------------------------------------

/**
 * Called once per socket connection (from server.js on("connection")).
 * Registers all event listeners for this specific socket.
 * 
 * @param {import('socket.io').Socket} socket
 * @param {import('socket.io').Server} io
 */
function handleConnection(socket, io) {
  console.log(`[Connection] Socket ${socket.id} connected from ${getClientIP(socket)}`);

  // ─── Host: Create a new room ────────────────────────────────────────────────

  /**
   * A host connects and immediately gets a room code.
   * The room is created automatically on connection — no extra event needed.
   * 
   * Emits back to host: "room_created" { code, expiresIn }
   */
  try {
    const room = roomManager.createRoom(socket.id);

    // Join the Socket.io room (enables broadcasting to all sockets in this room)
    socket.join(room.code);

    socket.emit('room_created', {
      code:      room.code,
      expiresIn: parseInt(process.env.ROOM_CLEANUP_TIMEOUT) || 30_000,
      message:   'Share this code with the device you want to connect with.',
    });

    console.log(`[Room] ${socket.id} created room ${room.code}`);
  } catch (err) {
    // Extremely unlikely, but handle gracefully
    console.error(`[Error] Could not create room for ${socket.id}:`, err.message);
    socket.emit('error', { message: 'Server error: could not create room. Please reconnect.' });
    socket.disconnect(true);
    return;
  }

  // ─── Guest: Join an existing room ───────────────────────────────────────────

  /**
   * Guest sends this event to join a room using the code they received out-of-band.
   * 
   * Payload:  { code: string }
   * Emits to guest: "join_error" if failed
   * Emits to host:  "permission_request" { guestId, socketId } if succeeded
   */
  socket.on('join_room', ({ code } = {}) => {
    // Input validation
    if (!code || typeof code !== 'string') {
      socket.emit('join_error', { message: 'Invalid room code format.' });
      return;
    }

    // Trim and sanitize: only allow 6-digit numeric codes
    const sanitizedCode = code.trim().replace(/\D/g, '');
    if (sanitizedCode.length !== 6) {
      socket.emit('join_error', { message: 'Room code must be exactly 6 digits.' });
      return;
    }

    const result = roomManager.joinRoom(socket.id, sanitizedCode);

    if (!result.success) {
      socket.emit('join_error', { message: result.error });
      return;
    }

    const { room } = result;

    // Join the Socket.io room channel
    socket.join(sanitizedCode);

    console.log(`[Room] Guest ${socket.id} joined room ${sanitizedCode}, awaiting permission`);

    // Notify the guest that we're waiting for the host to respond
    socket.emit('awaiting_permission', {
      message: 'Connection request sent. Waiting for host to accept...',
      timeout: parseInt(process.env.PERMISSION_TIMEOUT) || 60_000,
    });

    // Notify the host: they need to accept or reject this connection request
    // We send minimal guest info (no PII, just the socket ID as an identifier)
    io.to(room.hostId).emit('permission_request', {
      guestId:   socket.id,
      code:      sanitizedCode,
      timestamp: Date.now(),
      message:   'A device is requesting remote access. Do you want to allow it?',
    });
  });

  // ─── Host: Respond to permission request ────────────────────────────────────

  /**
   * Host accepts or rejects the incoming connection.
   * 
   * Payload:  { code: string, decision: 'accepted' | 'rejected' }
   * 
   * If accepted:
   *   → Both clients receive "room_ready"
   *   → Room status becomes 'active'
   * 
   * If rejected:
   *   → Both clients receive "room_rejected"
   *   → Room is destroyed
   */
  socket.on('permission_response', ({ code, decision } = {}) => {
    // Validate inputs
    if (!code || !decision) {
      socket.emit('error', { message: 'permission_response requires { code, decision }' });
      return;
    }

    if (!['accepted', 'rejected'].includes(decision)) {
      socket.emit('error', { message: 'decision must be "accepted" or "rejected"' });
      return;
    }

    const room = roomManager.getRoomByCode(code);

    if (!room) {
      socket.emit('error', { message: 'Room not found.' });
      return;
    }

    // Security: only the host can respond to permission requests
    if (room.hostId !== socket.id) {
      socket.emit('error', { message: 'Only the host can respond to permission requests.' });
      return;
    }

    if (room.status !== 'pending') {
      socket.emit('error', { message: `Room is not awaiting permission (status: ${room.status})` });
      return;
    }

    if (decision === 'accepted') {
      // Activate the room
      roomManager.activateRoom(code);

      // Notify BOTH clients the session is ready to begin
      io.to(code).emit('room_ready', {
        code,
        message:  'Connection established. Session is now active.',
        hostId:   room.hostId,
        guestId:  room.guestId,
        startedAt: Date.now(),
      });

      console.log(`[Permission] Room ${code}: HOST accepted guest ${room.guestId}`);

    } else {
      // Rejected: notify both clients and destroy the room
      io.to(code).emit('room_rejected', {
        code,
        message: 'The host declined the connection request.',
      });

      // Clean up Socket.io room memberships before destroying
      leaveSocketioRoom(io, room, code);

      roomManager.destroyRoom(code, 'host_rejected');

      console.log(`[Permission] Room ${code}: HOST rejected guest ${room.guestId}`);
    }
  });

  // ─── Relay Events ───────────────────────────────────────────────────────────

  /**
   * Generic relay handler for all real-time data events.
   * Forwards the payload from one peer to the other without inspection.
   * 
   * We register one handler per relayable event type.
   * This is more explicit and secure than a single wildcard handler.
   */
  RELAYABLE_EVENTS.forEach((eventName) => {
    socket.on(eventName, (payload) => {
      const room = roomManager.getRoomBySocket(socket.id);

      // Only relay if both parties are connected and session is active
      if (!room || room.status !== 'active') {
        // Silently drop: the client might send frames just before getting room_ready
        return;
      }

      const peerId = roomManager.getPeerId(socket.id);
      if (!peerId) return;

      // Forward to the peer only (not back to sender, not to everyone)
      // We add `from` so the receiver knows who sent it
      io.to(peerId).emit(eventName, {
        ...( typeof payload === 'object' && payload !== null ? payload : { data: payload } ),
        from: socket.id,
      });

      // Log high-frequency events only at trace level to avoid log spam
      if (!['screen_data', 'mouse_event', 'cursor_update'].includes(eventName)) {
        console.log(`[Relay] ${eventName}: ${socket.id} → ${peerId} (room ${room.code})`);
      }
    });
  });

  // ─── Disconnect ─────────────────────────────────────────────────────────────

  /**
   * Fires when either client loses connection (intentional or network drop).
   * 
   * 1. Find which room this socket was in
   * 2. Notify the peer that the session ended
   * 3. Remove the peer from the Socket.io room channel
   * 4. Destroy the room from our state
   */
  socket.on('disconnect', (reason) => {
    console.log(`[Disconnect] Socket ${socket.id} disconnected. Reason: ${reason}`);

    const room = roomManager.getRoomBySocket(socket.id);
    if (!room) {
      // Socket wasn't in a room (e.g., disconnected before room was created)
      return;
    }

    const code   = room.code;
    const peerId = roomManager.getPeerId(socket.id);
    const role   = room.hostId === socket.id ? 'host' : 'guest';

    console.log(`[Room] ${role} ${socket.id} left room ${code}`);

    // Destroy the room first (removes timer refs, updates maps)
    roomManager.destroyRoom(code, `${role}_disconnected`);

    // Notify the peer if they're still connected
    if (peerId) {
      io.to(peerId).emit('peer_disconnected', {
        code,
        role,          // 'host' or 'guest' — lets UI show appropriate message
        reason,        // Socket.io disconnect reason string
        message:       role === 'host'
          ? 'The host has disconnected. Session ended.'
          : 'The remote device has disconnected. Session ended.',
        timestamp:     Date.now(),
      });

      // Remove the peer from the Socket.io channel too
      const peerSocket = io.sockets.sockets.get(peerId);
      if (peerSocket) {
        peerSocket.leave(code);
      }
    }
  });

  // ─── Explicit Leave ─────────────────────────────────────────────────────────

  /**
   * Client can explicitly end the session without disconnecting the socket.
   * Useful for "End Session" button in the UI — the socket stays alive
   * but the room is torn down.
   * 
   * Payload: { code: string }
   */
  socket.on('leave_room', ({ code } = {}) => {
    const room = roomManager.getRoomByCode(code);
    if (!room) return;

    // Verify the requesting socket is actually in this room
    if (room.hostId !== socket.id && room.guestId !== socket.id) {
      socket.emit('error', { message: 'You are not in this room.' });
      return;
    }

    const role   = room.hostId === socket.id ? 'host' : 'guest';
    const peerId = roomManager.getPeerId(socket.id);

    console.log(`[Room] ${role} ${socket.id} explicitly left room ${code}`);

    roomManager.destroyRoom(code, `${role}_left`);

    // Notify peer
    if (peerId) {
      io.to(peerId).emit('peer_disconnected', {
        code,
        role,
        reason:  'explicit_leave',
        message: role === 'host'
          ? 'The host ended the session.'
          : 'The remote device ended the session.',
        timestamp: Date.now(),
      });

      const peerSocket = io.sockets.sockets.get(peerId);
      if (peerSocket) peerSocket.leave(code);
    }

    // Remove the leaving socket from the Socket.io room
    socket.leave(code);

    socket.emit('left_room', { code, message: 'You have left the session.' });
  });

  // ─── Ping / Keepalive ───────────────────────────────────────────────────────

  /**
   * Simple ping-pong for connection health checks.
   * Clients can use this to measure latency.
   */
  socket.on('ping_server', () => {
    socket.emit('pong_server', { timestamp: Date.now() });
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Removes all sockets in a room from the Socket.io channel.
 * Called before destroying a room to keep channel memberships clean.
 * 
 * @param {import('socket.io').Server} io
 * @param {import('./roomManager').Room} room
 * @param {string} code
 */
function leaveSocketioRoom(io, room, code) {
  [room.hostId, room.guestId].forEach((socketId) => {
    if (!socketId) return;
    const sock = io.sockets.sockets.get(socketId);
    if (sock) sock.leave(code);
  });
}

/**
 * Extracts the real client IP, accounting for proxies.
 * @param {import('socket.io').Socket} socket
 * @returns {string}
 */
function getClientIP(socket) {
  return (
    socket.handshake.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
    socket.handshake.address ||
    'unknown'
  );
}

module.exports = { handleConnection };