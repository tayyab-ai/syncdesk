/**
 * roomManager.js
 * 
 * Manages all active rooms, their state, and client associations.
 * Acts as the single source of truth for room data.
 * 
 * Room lifecycle:
 *   1. Created when first client connects (gets a unique room code)
 *   2. "waiting"    → host is connected, waiting for guest
 *   3. "pending"    → guest joined, awaiting permission grant from host
 *   4. "active"     → both clients connected and permission granted
 *   5. Destroyed    when either client disconnects or room is rejected
 */

/**
 * @typedef {Object} Room
 * @property {string}   code          - The 6-digit numeric room code
 * @property {string}   hostId        - Socket ID of the host (device sharing screen)
 * @property {string|null} guestId    - Socket ID of the guest (device viewing screen)
 * @property {'waiting'|'pending'|'active'|'closing'} status - Current room state
 * @property {number}   createdAt     - Unix timestamp of room creation
 * @property {number}   connectedAt   - Unix timestamp when both clients connected
 * @property {NodeJS.Timeout|null} cleanupTimer  - Ref to pending cleanup timer
 * @property {NodeJS.Timeout|null} permissionTimer - Ref to permission timeout
 */

class RoomManager {
  constructor() {
    /**
     * Primary room store: roomCode → Room object
     * @type {Map<string, Room>}
     */
    this.rooms = new Map();

    /**
     * Reverse lookup: socketId → roomCode
     * Allows O(1) room lookup when a socket event fires
     * @type {Map<string, string>}
     */
    this.socketToRoom = new Map();

    // Configuration pulled from env (with sensible defaults)
    this.ROOM_CLEANUP_TIMEOUT = parseInt(process.env.ROOM_CLEANUP_TIMEOUT) || 30_000;
    this.PERMISSION_TIMEOUT   = parseInt(process.env.PERMISSION_TIMEOUT)   || 60_000;
  }

  // ---------------------------------------------------------------------------
  // Code Generation
  // ---------------------------------------------------------------------------

  /**
   * Generates a unique 6-digit numeric room code.
   * Keeps regenerating until we find one not currently in use.
   * 
   * Range: 100000–999999 (always 6 digits, no leading zeros)
   * 
   * @returns {string} A unique 6-digit code as a string
   */
  generateUniqueCode() {
    let code;
    let attempts = 0;
    const MAX_ATTEMPTS = 1000; // Prevent infinite loop if somehow all codes taken

    do {
      // Math.random() * 900000 gives 0–899999, +100000 gives 100000–999999
      code = String(Math.floor(100000 + Math.random() * 900000));
      attempts++;

      if (attempts >= MAX_ATTEMPTS) {
        throw new Error('Unable to generate unique room code: server may be at capacity');
      }
    } while (this.rooms.has(code));

    return code;
  }

  // ---------------------------------------------------------------------------
  // Room CRUD
  // ---------------------------------------------------------------------------

  /**
   * Creates a new room and associates it with the host socket.
   * Starts a cleanup timer so orphaned rooms don't accumulate.
   * 
   * @param {string} hostSocketId - The socket ID of the connecting host
   * @returns {Room} The newly created room object
   */
  createRoom(hostSocketId) {
    const code = this.generateUniqueCode();

    /** @type {Room} */
    const room = {
      code,
      hostId:          hostSocketId,
      guestId:         null,
      status:          'waiting',
      createdAt:       Date.now(),
      connectedAt:     null,
      cleanupTimer:    null,
      permissionTimer: null,
    };

    // Start a timer: if no guest joins within ROOM_CLEANUP_TIMEOUT, destroy the room
    room.cleanupTimer = setTimeout(() => {
      if (this.rooms.has(code) && room.status === 'waiting') {
        console.log(`[RoomManager] Cleanup timer fired for idle room ${code}`);
        this.destroyRoom(code, 'timeout');
      }
    }, this.ROOM_CLEANUP_TIMEOUT);

    this.rooms.set(code, room);
    this.socketToRoom.set(hostSocketId, code);

    console.log(`[RoomManager] Room ${code} created by host ${hostSocketId}`);
    return room;
  }

  /**
   * Attempts to add a guest socket to an existing room.
   * Validates the room exists, is in 'waiting' state, and isn't full.
   * 
   * @param {string} guestSocketId  - The socket ID of the joining guest
   * @param {string} code           - The room code the guest wants to join
   * @returns {{ success: boolean, room?: Room, error?: string }}
   */
  joinRoom(guestSocketId, code) {
    const room = this.rooms.get(code);

    if (!room) {
      return { success: false, error: 'Room not found. Check your code and try again.' };
    }

    if (room.status !== 'waiting') {
      // Distinguish between full rooms and rooms in other states
      if (room.status === 'active' || room.status === 'pending') {
        return { success: false, error: 'Room is already full.' };
      }
      return { success: false, error: `Room is not accepting connections (status: ${room.status}).` };
    }

    // Don't let the same socket join as both host and guest
    if (room.hostId === guestSocketId) {
      return { success: false, error: 'You cannot join your own room.' };
    }

    // Cancel the "waiting for guest" cleanup timer
    if (room.cleanupTimer) {
      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = null;
    }

    // Update room state
    room.guestId  = guestSocketId;
    room.status   = 'pending'; // Waiting for host to grant permission
    room.connectedAt = Date.now();

    // Map the guest socket back to this room code
    this.socketToRoom.set(guestSocketId, code);

    // Start a permission timeout: host must respond within PERMISSION_TIMEOUT
    room.permissionTimer = setTimeout(() => {
      if (room.status === 'pending') {
        console.log(`[RoomManager] Permission timeout for room ${code}`);
        this.destroyRoom(code, 'permission_timeout');
      }
    }, this.PERMISSION_TIMEOUT);

    console.log(`[RoomManager] Guest ${guestSocketId} joined room ${code} (awaiting permission)`);
    return { success: true, room };
  }

  /**
   * Marks a room as active once the host grants permission.
   * Cancels the permission timeout timer.
   * 
   * @param {string} code - Room code
   * @returns {Room|null}
   */
  activateRoom(code) {
    const room = this.rooms.get(code);
    if (!room || room.status !== 'pending') return null;

    // Cancel permission timeout since host responded
    if (room.permissionTimer) {
      clearTimeout(room.permissionTimer);
      room.permissionTimer = null;
    }

    room.status = 'active';
    console.log(`[RoomManager] Room ${code} is now ACTIVE`);
    return room;
  }

  /**
   * Fully removes a room and cleans up all associated state.
   * Clears any pending timers to prevent memory leaks.
   * 
   * @param {string} code    - Room code to destroy
   * @param {string} reason  - Why the room is being destroyed (for logging)
   * @returns {Room|null}    - The destroyed room (for notifying sockets), or null
   */
  destroyRoom(code, reason = 'unknown') {
    const room = this.rooms.get(code);
    if (!room) return null;

    // Prevent double-destroy race conditions
    if (room.status === 'closing') return null;
    room.status = 'closing';

    // Clear all pending timers
    if (room.cleanupTimer)    clearTimeout(room.cleanupTimer);
    if (room.permissionTimer) clearTimeout(room.permissionTimer);

    // Remove from both maps
    this.rooms.delete(code);
    this.socketToRoom.delete(room.hostId);
    if (room.guestId) this.socketToRoom.delete(room.guestId);

    console.log(`[RoomManager] Room ${code} destroyed. Reason: ${reason}`);
    return room;
  }

  // ---------------------------------------------------------------------------
  // Lookups
  // ---------------------------------------------------------------------------

  /**
   * Gets the room code associated with a given socket ID.
   * @param {string} socketId
   * @returns {string|undefined}
   */
  getRoomCodeBySocket(socketId) {
    return this.socketToRoom.get(socketId);
  }

  /**
   * Gets the full room object by room code.
   * @param {string} code
   * @returns {Room|undefined}
   */
  getRoomByCode(code) {
    return this.rooms.get(code);
  }

  /**
   * Gets the full room object by any socket ID in the room.
   * @param {string} socketId
   * @returns {Room|undefined}
   */
  getRoomBySocket(socketId) {
    const code = this.socketToRoom.get(socketId);
    return code ? this.rooms.get(code) : undefined;
  }

  /**
   * Determines whether a given socket is the host of its room.
   * @param {string} socketId
   * @returns {boolean}
   */
  isHost(socketId) {
    const room = this.getRoomBySocket(socketId);
    return room ? room.hostId === socketId : false;
  }

  /**
   * Returns the "other" socket ID in a room (peer of the given socket).
   * @param {string} socketId
   * @returns {string|null}
   */
  getPeerId(socketId) {
    const room = this.getRoomBySocket(socketId);
    if (!room) return null;
    return room.hostId === socketId ? room.guestId : room.hostId;
  }

  // ---------------------------------------------------------------------------
  // Stats / Debug
  // ---------------------------------------------------------------------------

  /**
   * Returns a snapshot of server stats for health checks.
   * @returns {{ totalRooms: number, activeRooms: number, waitingRooms: number }}
   */
  getStats() {
    let activeRooms  = 0;
    let waitingRooms = 0;
    let pendingRooms = 0;

    for (const room of this.rooms.values()) {
      if (room.status === 'active')  activeRooms++;
      if (room.status === 'waiting') waitingRooms++;
      if (room.status === 'pending') pendingRooms++;
    }

    return {
      totalRooms:   this.rooms.size,
      activeRooms,
      waitingRooms,
      pendingRooms,
      totalSockets: this.socketToRoom.size,
    };
  }
}

// Export a singleton instance so all modules share the same state
module.exports = new RoomManager();