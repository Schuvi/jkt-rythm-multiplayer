import { randomBytes, randomInt } from 'node:crypto';
import { LoadGuard } from './load-guard.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PLAYERS_LIMIT = 8;
const LOAD_TIMEOUT_MS = 18_000;
const START_LEAD_MS = 4_200;
const SCOREBOARD_TICK_MS = 500;
const TELEMETRY_MIN_GAP_MS = 350;
const STATUS_CODE = { playing: 0, loading: 0, lobby: 0, finished: 1, failed: 2, forfeited: 3 };
const IDLE_ROOM_TTL_MS = 30 * 60 * 1000;
const AFK_TIMEOUT_MS = (() => {
  const raw = process.env.AFK_TIMEOUT_MS;
  if (raw === undefined || raw === '') return 15 * 60 * 1000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 200 ? Math.min(n, 24 * 60 * 60 * 1000) : 15 * 60 * 1000;
})();
const RECONNECT_GRACE_LOBBY_MS = 5 * 60 * 1000; // 5 minutes for mobile multitasking / browser reopen
const RECONNECT_GRACE_MATCH_MS = 90 * 1000;     // 90 seconds during loading/playing
const MAX_NAME_LEN = 12;
const MAX_ROOM_NAME_LEN = 24;
const PUBLIC_ROOMS_CACHE_MS = 2_000;
const LIST_ROOMS_MIN_GAP_MS = 1_200;

function sanitizeRoomName(raw) {
  return String(raw || '')
    .trim()
    .replace(/[^\p{L}\p{N}_\- !.?&]/gu, '')
    .slice(0, MAX_ROOM_NAME_LEN)
    .trim();
}

function generateRoomCode(existing) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const bytes = randomBytes(5);
    let code = '';
    for (let i = 0; i < 5; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    if (!existing.has(code)) return code;
  }
  return randomBytes(4).toString('hex').toUpperCase();
}

function sanitizeCode(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

function sanitizeToken(raw) {
  const s = String(raw || '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  return s || randomBytes(12).toString('hex');
}

function sanitizeName(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^\p{L}\p{N}_\- ]/gu, '')
    .slice(0, MAX_NAME_LEN)
    .trim();
  return cleaned || 'Player';
}

function clampNum(v, min, max, fallback = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export class RoomManager {
  constructor(loadGuard = null) {
    this.rooms = new Map();
    this.clients = new Set();
    this.clientSeq = 1;
    this.ownsLoadGuard = !loadGuard;
    this.loadGuard = loadGuard || new LoadGuard();
    this.publicRoomsCache = { json: null, expiresAt: 0 };
    const sweepMs = Math.min(30_000, Math.max(150, Math.floor(AFK_TIMEOUT_MS / 2)));
    this.cleanupTimer = setInterval(() => this.sweepIdleAndAfk(), sweepMs);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  getActivePlayerCount() {
    let count = 0;
    for (const room of this.rooms.values()) count += room.players.size;
    return count;
  }

  getPublicServerStatus() {
    return this.loadGuard.getPublicStatus(this.getActivePlayerCount(), this.rooms.size);
  }

  destroy() {
    clearInterval(this.cleanupTimer);
    if (this.ownsLoadGuard) this.loadGuard.destroy();
    for (const room of this.rooms.values()) {
      this.clearRoomTimers(room);
      for (const p of room.players.values()) {
        if (p.disconnectTimer) clearTimeout(p.disconnectTimer);
      }
    }
    this.rooms.clear();
    this.clients.clear();
  }

  attachSocket(ws) {
    const conn = {
      ws,
      client: null,
    };

    const initialClient = this.createClientObject(ws);
    conn.client = initialClient;
    this.clients.add(initialClient);

    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    this.send(initialClient, {
      type: 'welcome',
      clientId: initialClient.id,
      playerToken: initialClient.token,
      serverTime: Date.now(),
      serverStatus: this.getPublicServerStatus(),
    });

    ws.on('message', (raw) => {
      if (raw.length > 8192) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      this.handleMessage(conn, msg);
    });

    ws.on('close', () => {
      this.handleSocketDisconnect(conn);
    });

    ws.on('error', () => {
      this.handleSocketDisconnect(conn);
    });

    return initialClient;
  }

  createClientObject(ws, token = null) {
    return {
      id: 'p' + (this.clientSeq++),
      token: sanitizeToken(token),
      ws,
      connected: true,
      disconnectTimer: null,
      name: 'Player',
      roomCode: null,
      ready: false,
      votedSongId: null,
      loaded: false,
      status: 'lobby', // lobby | loading | playing | finished | failed | forfeited
      score: 0,
      combo: 0,
      maxCombo: 0,
      acc: 100,
      miss: 0,
      lifePct: 100,
      grade: '-',
      fc: false,
      ap: false,
      stats: null,
      finishedAt: null,
      lastScoreUpdate: 0,
      lastListRoomsAt: 0,
      lastActivityAt: Date.now(),
    };
  }

  handleSocketDisconnect(conn) {
    const client = conn.client;
    if (!client) return;
    // Ignore stale socket close if client has already reattached to a newer socket
    if (client.ws !== conn.ws) return;
    client.ws = null;
    client.connected = false;

    const room = this.getRoomOf(client);
    if (!room) {
      this.clients.delete(client);
      return;
    }

    const graceMs = (room.state === 'playing' || room.state === 'loading')
      ? RECONNECT_GRACE_MATCH_MS
      : RECONNECT_GRACE_LOBBY_MS;

    if (client.disconnectTimer) clearTimeout(client.disconnectTimer);
    client.disconnectTimer = setTimeout(() => {
      client.disconnectTimer = null;
      if (!client.connected) {
        this.removePlayerFromRoom(client, true);
      }
    }, graceMs);
    if (client.disconnectTimer.unref) client.disconnectTimer.unref();

    room.updatedAt = Date.now();
    this.invalidatePublicRoomsCache();
    this.broadcastRoomState(room);
  }

  send(client, payload) {
    if (!client || !client.ws || client.ws.readyState !== 1) return;
    try {
      client.ws.send(JSON.stringify(payload));
    } catch {
      // ignore closed socket race
    }
  }

  broadcast(room, payload, excludeId = null) {
    const encoded = JSON.stringify(payload);
    for (const p of room.players.values()) {
      if (excludeId && p.id === excludeId) continue;
      if (p.ws && p.ws.readyState === 1) {
        try { p.ws.send(encoded); } catch {}
      }
    }
  }

  handleMessage(conn, msg) {
    const client = conn.client;
    // Track genuine user activity (automatic background 'ping' must NOT keep an AFK user alive)
    if (msg.type !== 'ping') {
      client.lastActivityAt = Date.now();
    }
    switch (msg.type) {
      case 'ping': {
        this.send(client, {
          type: 'pong',
          t0: msg.t0,
          serverTime: Date.now(),
          serverStatus: this.getPublicServerStatus(),
        });
        break;
      }
      case 'list_rooms': {
        this.handleListRooms(client);
        break;
      }
      case 'create_room': {
        if (msg.playerToken) client.token = sanitizeToken(msg.playerToken);
        this.createRoom(client, msg);
        break;
      }
      case 'join_room': {
        if (msg.playerToken) client.token = sanitizeToken(msg.playerToken);
        this.joinRoom(client, msg);
        break;
      }
      case 'resume_session': {
        this.resumeSession(conn, msg);
        break;
      }
      case 'leave_room': {
        this.removePlayerFromRoom(client, false);
        break;
      }
      case 'set_ready': {
        this.setReady(client, !!msg.ready);
        break;
      }
      case 'vote_song': {
        this.voteSong(client, msg.songId);
        break;
      }
      case 'update_settings': {
        this.updateSettings(client, msg);
        break;
      }
      case 'kick_player': {
        this.kickPlayer(client, String(msg.targetId || ''));
        break;
      }
      case 'chat': {
        this.handleChat(client, msg.text);
        break;
      }
      case 'start_match': {
        this.startMatch(client);
        break;
      }
      case 'match_loaded': {
        this.onMatchLoaded(client, String(msg.matchId || ''), !!msg.ok);
        break;
      }
      case 'telemetry': {
        this.onTelemetry(client, msg);
        break;
      }
      case 'match_finish': {
        this.onMatchFinish(client, msg);
        break;
      }
      case 'match_forfeit': {
        this.onMatchForfeit(client, String(msg.matchId || ''));
        break;
      }
      case 'return_lobby': {
        this.onReturnLobby(client);
        break;
      }
      default:
        break;
    }
  }

  createRoom(client, msg, forcedCode = null) {
    const activePlayers = Math.max(0, this.getActivePlayerCount() - (client.roomCode ? 1 : 0));
    const admission = this.loadGuard.checkCreateRoom(activePlayers, this.rooms.size);
    if (!admission.allowed) {
      this.send(client, {
        type: 'error',
        code: admission.code,
        message: admission.message,
        serverStatus: this.getPublicServerStatus(),
      });
      return null;
    }

    this.removePlayerFromRoom(client, false);
    client.name = sanitizeName(msg.name);
    const desiredCode = forcedCode ? sanitizeCode(forcedCode) : '';
    const code = (desiredCode && desiredCode.length >= 4 && !this.rooms.has(desiredCode))
      ? desiredCode
      : generateRoomCode(this.rooms);
    const songId = typeof msg.songId === 'string' && msg.songId.trim() ? msg.songId.trim().slice(0, 80) : 'ayo_senyumlah';

    const room = {
      code,
      hostId: client.id,
      state: 'lobby', // lobby | loading | playing | results
      matchId: null,
      startAt: null,
      settings: {
        songId,
        roomName: sanitizeRoomName(msg.roomName),
        isPublic: !!msg.isPublic,
        fairMode: msg.fairMode !== undefined ? !!msg.fairMode : true,
        noFail: msg.noFail !== undefined ? !!msg.noFail : true,
        maxPlayers: clampNum(msg.maxPlayers, 2, MAX_PLAYERS_LIMIT, MAX_PLAYERS_LIMIT),
      },
      players: new Map(),
      scoreDirty: false,
      scoreboardTimer: null,
      loadTimer: null,
      lastVoteResult: null,
      lastResults: null,
      updatedAt: Date.now(),
    };

    this.resetPlayerMatchState(client, 'lobby');
    client.ready = true;
    client.votedSongId = null;
    client.roomCode = code;
    room.players.set(client.id, client);
    this.rooms.set(code, room);
    this.invalidatePublicRoomsCache();

    this.broadcastRoomState(room);
    return room;
  }

  joinRoom(client, msg) {
    const code = sanitizeCode(msg.code);
    const room = this.rooms.get(code);
    if (!room) {
      this.send(client, { type: 'error', code: 'ROOM_NOT_FOUND', message: 'Room tidak ditemukan.' });
      return false;
    }
    if (room.players.size >= room.settings.maxPlayers) {
      this.send(client, { type: 'error', code: 'ROOM_FULL', message: 'Room sudah penuh.' });
      return false;
    }
    if (room.state !== 'lobby' && room.state !== 'results') {
      this.send(client, { type: 'error', code: 'MATCH_IN_PROGRESS', message: 'Match sedang berlangsung, tunggu sebentar.' });
      return false;
    }

    const activePlayers = Math.max(0, this.getActivePlayerCount() - (client.roomCode ? 1 : 0));
    const admission = this.loadGuard.checkJoinRoom(activePlayers, this.rooms.size);
    if (!admission.allowed) {
      this.send(client, {
        type: 'error',
        code: admission.code,
        message: admission.message,
        serverStatus: this.getPublicServerStatus(),
      });
      return false;
    }

    this.removePlayerFromRoom(client, false);
    client.name = sanitizeName(msg.name);
    this.resetPlayerMatchState(client, 'lobby');
    client.ready = false;
    client.votedSongId = null;
    client.roomCode = code;
    room.players.set(client.id, client);
    room.updatedAt = Date.now();
    this.invalidatePublicRoomsCache();

    this.broadcast(room, {
      type: 'system_notice',
      text: `${client.name} bergabung ke room.`,
    });
    this.broadcastRoomState(room);
    return true;
  }

  resumeSession(conn, msg) {
    const code = sanitizeCode(msg.code);
    const token = sanitizeToken(msg.playerToken);
    const name = sanitizeName(msg.name);

    if (!code) {
      this.send(conn.client, { type: 'session_expired', reason: 'INVALID_CODE' });
      return;
    }

    const room = this.rooms.get(code);
    if (room) {
      // 1. Find existing player slot by token (even if temporarily disconnected or replacing stale tab)
      let existing = null;
      for (const p of room.players.values()) {
        if (p.token === token) {
          existing = p;
          break;
        }
      }

      if (existing) {
        if (existing.disconnectTimer) {
          clearTimeout(existing.disconnectTimer);
          existing.disconnectTimer = null;
        }
        // Close previous superseded socket silently if still open
        const prevWs = existing.ws;
        const staleClient = conn.client;
        existing.ws = conn.ws;
        existing.connected = true;
        existing.lastActivityAt = Date.now();
        if (name) existing.name = name;
        conn.client = existing;
        if (staleClient && staleClient !== existing) this.clients.delete(staleClient);
        this.clients.add(existing);

        if (prevWs && prevWs !== conn.ws && prevWs.readyState <= 1) {
          try { prevWs.close(4001, 'Session resumed on new connection'); } catch {}
        }

        room.updatedAt = Date.now();
        this.invalidatePublicRoomsCache();
        this.send(existing, {
          type: 'session_resumed',
          clientId: existing.id,
          playerToken: existing.token,
          myVotedSongId: existing.votedSongId,
          recreated: false,
        });
        this.broadcastRoomState(room);
        if (room.state === 'playing') {
          this.send(existing, {
            type: 'sb',
            m: room.matchId,
            r: this.buildCompactScoreboardRows(room),
          });
        }
        return;
      }

      // 2. Room still exists in lobby/results and has space -> rejoin cleanly
      if ((room.state === 'lobby' || room.state === 'results') && room.players.size < room.settings.maxPlayers) {
        conn.client.token = token;
        const ok = this.joinRoom(conn.client, { code, name });
        if (ok) {
          this.send(conn.client, {
            type: 'session_resumed',
            clientId: conn.client.id,
            playerToken: conn.client.token,
            recreated: false,
          });
        }
        return;
      }

      this.send(conn.client, {
        type: 'session_expired',
        reason: room.state === 'playing' ? 'MATCH_IN_PROGRESS' : 'ROOM_FULL',
      });
      return;
    }

    // 3. Room expired or server restarted while user closed browser:
    // If user was Host, recreate the exact same room code & settings so invited friends can still join!
    if (msg.wasHost) {
      conn.client.token = token;
      const fallback = msg.settings && typeof msg.settings === 'object' ? msg.settings : {};
      const recreatedRoom = this.createRoom(conn.client, {
        name,
        songId: fallback.songId,
        roomName: fallback.roomName,
        isPublic: fallback.isPublic,
        fairMode: fallback.fairMode,
        noFail: fallback.noFail,
        maxPlayers: fallback.maxPlayers,
      }, code);
      if (recreatedRoom) {
        this.send(conn.client, {
          type: 'session_resumed',
          clientId: conn.client.id,
          playerToken: conn.client.token,
          recreated: true,
        });
      }
      return;
    }

    this.send(conn.client, { type: 'session_expired', reason: 'ROOM_CLOSED' });
  }

  removePlayerFromRoom(client, timedOut, customReason = null) {
    if (client.disconnectTimer) {
      clearTimeout(client.disconnectTimer);
      client.disconnectTimer = null;
    }
    if (!client.roomCode) return;
    const room = this.rooms.get(client.roomCode);
    client.roomCode = null;
    if (!client.connected) this.clients.delete(client);
    if (!room) return;

    const wasName = client.name;
    room.players.delete(client.id);
    room.updatedAt = Date.now();
    this.invalidatePublicRoomsCache();

    if (room.players.size === 0) {
      this.clearRoomTimers(room);
      this.rooms.delete(room.code);
      return;
    }

    const reasonText = customReason || (timedOut ? 'terputus' : 'keluar');
    if (room.hostId === client.id) {
      // Prefer a currently connected player as the new host
      let nextHost = null;
      for (const p of room.players.values()) {
        if (p.connected) { nextHost = p; break; }
      }
      if (!nextHost) nextHost = room.players.values().next().value;
      if (nextHost) {
        room.hostId = nextHost.id;
        nextHost.ready = true;
        this.broadcast(room, {
          type: 'system_notice',
          text: `${wasName} ${reasonText}. ${nextHost.name} sekarang menjadi Host.`,
        });
      }
    } else {
      this.broadcast(room, {
        type: 'system_notice',
        text: `${wasName} ${reasonText} dari room.`,
      });
    }

    if (room.state === 'loading') {
      this.checkAllLoaded(room);
    } else if (room.state === 'playing') {
      room.scoreDirty = true;
      this.checkAllFinished(room);
    }

    this.broadcastRoomState(room);
  }

  setReady(client, ready) {
    const room = this.getRoomOf(client);
    if (!room || (room.state !== 'lobby' && room.state !== 'results')) return;
    if (ready && !client.votedSongId) {
      this.send(client, {
        type: 'error',
        code: 'SONG_NOT_VOTED',
        message: 'Pilih lagu terlebih dahulu sebelum klik SIAP (READY).',
      });
      return;
    }
    if (room.state === 'results') {
      room.state = 'lobby';
      room.lastResults = null;
    }
    client.ready = ready;
    room.updatedAt = Date.now();
    this.broadcastRoomState(room);
  }

  voteSong(client, rawSongId) {
    const room = this.getRoomOf(client);
    if (!room || room.state !== 'lobby') return;
    const songId = typeof rawSongId === 'string' ? rawSongId.trim().slice(0, 80) : '';
    if (!songId) return;
    client.votedSongId = songId;
    room.updatedAt = Date.now();
    this.send(client, { type: 'my_vote', songId });
    this.broadcastRoomState(room);
  }

  resolveVotedSong(room) {
    const counts = new Map();
    let totalVotes = 0;
    for (const p of room.players.values()) {
      if (!p.votedSongId) continue;
      counts.set(p.votedSongId, (counts.get(p.votedSongId) || 0) + 1);
      totalVotes++;
    }
    const pool = Array.from(counts.keys());
    if (totalVotes === 0) {
      return {
        songId: room.settings.songId || 'ayo_senyumlah',
        reason: 'fallback',
        topCount: 0,
        totalVotes: 0,
        pool: [],
      };
    }

    let maxCount = 0;
    for (const c of counts.values()) {
      if (c > maxCount) maxCount = c;
    }
    const topSongs = [];
    for (const [sid, c] of counts.entries()) {
      if (c === maxCount) topSongs.push(sid);
    }

    if (totalVotes === 1) {
      return { songId: topSongs[0], reason: 'solo', topCount: 1, totalVotes: 1, pool };
    }
    if (maxCount > 1 && topSongs.length === 1) {
      const reason = pool.length === 1 ? 'unanimous' : 'majority';
      return { songId: topSongs[0], reason, topCount: maxCount, totalVotes, pool };
    }
    if (maxCount > 1 && topSongs.length > 1) {
      const picked = topSongs[randomInt(topSongs.length)];
      return { songId: picked, reason: 'tie_breaker', topCount: maxCount, totalVotes, pool };
    }
    // Every player picked a different song (maxCount === 1, totalVotes >= 2) -> system chooses randomly
    const picked = topSongs[randomInt(topSongs.length)];
    return { songId: picked, reason: 'all_different', topCount: 1, totalVotes, pool };
  }

  updateSettings(client, msg) {
    const room = this.getRoomOf(client);
    if (!room || room.hostId !== client.id) return;
    if (room.state !== 'lobby' && room.state !== 'results') return;

    if (typeof msg.songId === 'string' && msg.songId.trim()) {
      room.settings.songId = msg.songId.trim().slice(0, 80);
    }
    if (typeof msg.isPublic === 'boolean') {
      room.settings.isPublic = msg.isPublic;
    }
    if (typeof msg.roomName === 'string') {
      room.settings.roomName = sanitizeRoomName(msg.roomName);
    }
    if (typeof msg.fairMode === 'boolean') {
      room.settings.fairMode = msg.fairMode;
    }
    if (typeof msg.noFail === 'boolean') {
      room.settings.noFail = msg.noFail;
    }
    if (msg.maxPlayers !== undefined) {
      room.settings.maxPlayers = clampNum(msg.maxPlayers, Math.max(2, room.players.size), MAX_PLAYERS_LIMIT, room.settings.maxPlayers);
    }
    if (room.state === 'results') {
      room.state = 'lobby';
      room.lastResults = null;
    }
    room.updatedAt = Date.now();
    this.invalidatePublicRoomsCache();
    this.broadcastRoomState(room);
  }

  kickPlayer(client, targetId) {
    const room = this.getRoomOf(client);
    if (!room || room.hostId !== client.id || targetId === client.id) return;
    const target = room.players.get(targetId);
    if (!target) return;
    this.send(target, { type: 'kicked', message: 'Kamu dikeluarkan dari room oleh Host.' });
    this.removePlayerFromRoom(target, false);
  }

  handleChat(client, rawText) {
    const room = this.getRoomOf(client);
    if (!room) return;
    const text = String(rawText || '').trim().slice(0, 120);
    if (!text) return;
    room.updatedAt = Date.now();
    this.broadcast(room, {
      type: 'chat',
      fromId: client.id,
      fromName: client.name,
      text,
      ts: Date.now(),
    });
  }

  startMatch(client) {
    const room = this.getRoomOf(client);
    if (!room || room.hostId !== client.id) return;
    if (room.state !== 'lobby' && room.state !== 'results') return;

    const notReady = [];
    const notVoted = [];
    const offline = [];
    for (const p of room.players.values()) {
      if (!p.connected) offline.push(p.name);
      else {
        if (!p.votedSongId) notVoted.push(p.name);
        if (p.id !== room.hostId && !p.ready) notReady.push(p.name);
      }
    }
    if (offline.length > 0) {
      this.send(client, {
        type: 'error',
        code: 'PLAYERS_OFFLINE',
        message: `Menunggu kembali online: ${offline.join(', ')}`,
      });
      return;
    }
    if (notVoted.length > 0) {
      this.send(client, {
        type: 'error',
        code: 'PLAYERS_NOT_VOTED',
        message: `Belum memilih lagu: ${notVoted.join(', ')}`,
      });
      return;
    }
    if (notReady.length > 0) {
      this.send(client, {
        type: 'error',
        code: 'PLAYERS_NOT_READY',
        message: `Menunggu READY: ${notReady.join(', ')}`,
      });
      return;
    }

    const voteResult = this.resolveVotedSong(room);
    room.settings.songId = voteResult.songId;
    room.lastVoteResult = voteResult;

    this.clearRoomTimers(room);
    room.state = 'loading';
    room.matchId = 'm_' + Date.now().toString(36) + '_' + randomBytes(2).toString('hex');
    room.startAt = null;
    room.lastResults = null;
    room.scoreDirty = false;
    room.updatedAt = Date.now();

    for (const p of room.players.values()) {
      this.resetPlayerMatchState(p, 'loading');
      p.loaded = false;
    }

    this.broadcastRoomState(room);
    this.invalidatePublicRoomsCache();
    this.broadcast(room, {
      type: 'match_prepare',
      matchId: room.matchId,
      songId: room.settings.songId,
      settings: room.settings,
      voteResult,
    });

    room.loadTimer = setTimeout(() => {
      if (room.state === 'loading') {
        this.launchMatchNow(room, true);
      }
    }, LOAD_TIMEOUT_MS);
  }

  onMatchLoaded(client, matchId, ok) {
    const room = this.getRoomOf(client);
    if (!room || room.state !== 'loading' || room.matchId !== matchId) return;
    client.loaded = true;
    if (!ok) client.status = 'failed';
    this.broadcastRoomState(room);
    this.checkAllLoaded(room);
  }

  checkAllLoaded(room) {
    if (room.state !== 'loading') return;
    for (const p of room.players.values()) {
      if (!p.loaded) return;
    }
    this.launchMatchNow(room, false);
  }

  launchMatchNow(room, timedOut) {
    if (room.state !== 'loading') return;
    if (room.loadTimer) {
      clearTimeout(room.loadTimer);
      room.loadTimer = null;
    }

    room.state = 'playing';
    room.startAt = Date.now() + START_LEAD_MS;
    room.updatedAt = Date.now();

    for (const p of room.players.values()) {
      if (p.status !== 'failed') p.status = 'playing';
    }

    this.broadcastRoomState(room);
    this.broadcast(room, {
      type: 'match_start',
      matchId: room.matchId,
      songId: room.settings.songId,
      startAt: room.startAt,
      serverTime: Date.now(),
      timedOut,
      settings: room.settings,
    });

    room.scoreDirty = true;
    this.startScoreboardLoop(room);
  }

  startScoreboardLoop(room) {
    if (room.scoreboardTimer) clearInterval(room.scoreboardTimer);
    room.scoreboardTimer = setInterval(() => {
      if (room.state !== 'playing') {
        clearInterval(room.scoreboardTimer);
        room.scoreboardTimer = null;
        return;
      }
      if (!room.scoreDirty) return;
      room.scoreDirty = false;
      this.broadcast(room, {
        type: 'sb',
        m: room.matchId,
        r: this.buildCompactScoreboardRows(room),
      });
    }, SCOREBOARD_TICK_MS);
  }

  onTelemetry(client, msg) {
    const room = this.getRoomOf(client);
    const matchId = msg.m !== undefined ? msg.m : msg.matchId;
    if (!room || room.state !== 'playing' || room.matchId !== matchId) return;
    if (client.status === 'finished' || client.status === 'forfeited') return;

    const now = Date.now();
    if (now - client.lastScoreUpdate < TELEMETRY_MIN_GAP_MS) return;
    client.lastScoreUpdate = now;

    const rawScore = msg.s !== undefined ? msg.s : msg.score;
    const rawCombo = msg.c !== undefined ? msg.c : msg.combo;
    const rawMaxCombo = msg.mc !== undefined ? msg.mc : msg.maxCombo;
    const rawAcc = msg.a !== undefined ? msg.a : msg.acc;
    const rawMiss = msg.x !== undefined ? msg.x : msg.miss;
    const rawLife = msg.l !== undefined ? msg.l : msg.lifePct;
    const rawFailed = msg.f !== undefined ? msg.f : msg.failed;

    client.score = Math.round(clampNum(rawScore, 0, 5_000_000, client.score));
    client.combo = Math.round(clampNum(rawCombo, 0, 100_000, client.combo));
    client.maxCombo = Math.max(client.maxCombo, Math.round(clampNum(rawMaxCombo, 0, 100_000, client.combo)));
    client.acc = Math.round(clampNum(rawAcc, 0, 100, client.acc) * 10) / 10;
    client.miss = Math.round(clampNum(rawMiss, 0, 100_000, client.miss));
    client.lifePct = Math.round(clampNum(rawLife, 0, 100, client.lifePct));
    if (rawFailed && !room.settings.noFail) {
      client.status = 'failed';
      this.checkAllFinished(room);
    }
    room.scoreDirty = true;
  }

  onMatchFinish(client, msg) {
    const room = this.getRoomOf(client);
    if (!room || room.state !== 'playing' || room.matchId !== msg.matchId) return;

    client.score = Math.round(clampNum(msg.score, 0, 5_000_000, client.score));
    client.combo = Math.round(clampNum(msg.combo, 0, 100_000, client.combo));
    client.maxCombo = Math.max(client.maxCombo, Math.round(clampNum(msg.maxCombo, 0, 100_000, client.maxCombo)));
    client.acc = Math.round(clampNum(msg.acc, 0, 100, client.acc) * 10) / 10;
    client.miss = Math.round(clampNum(msg.miss, 0, 100_000, client.miss));
    client.grade = typeof msg.grade === 'string' ? msg.grade.slice(0, 4) : '-';
    client.fc = !!msg.fc;
    client.ap = !!msg.ap;
    client.stats = msg.stats && typeof msg.stats === 'object' ? {
      PERFECT: clampNum(msg.stats.PERFECT, 0, 100_000, 0),
      GREAT: clampNum(msg.stats.GREAT, 0, 100_000, 0),
      GOOD: clampNum(msg.stats.GOOD, 0, 100_000, 0),
      BAD: clampNum(msg.stats.BAD, 0, 100_000, 0),
      MISS: clampNum(msg.stats.MISS, 0, 100_000, 0),
    } : null;
    client.status = msg.failed ? 'failed' : 'finished';
    client.finishedAt = Date.now();
    room.scoreDirty = true;

    this.broadcast(room, {
      type: 'sb',
      m: room.matchId,
      r: this.buildCompactScoreboardRows(room),
    });

    this.checkAllFinished(room);
  }

  onMatchForfeit(client, matchId) {
    const room = this.getRoomOf(client);
    if (!room || (room.state !== 'playing' && room.state !== 'loading')) return;
    if (matchId && room.matchId !== matchId) return;
    client.status = 'forfeited';
    client.loaded = true;
    client.finishedAt = Date.now();
    room.scoreDirty = true;

    if (room.state === 'loading') {
      this.checkAllLoaded(room);
    } else {
      this.broadcast(room, {
        type: 'sb',
        m: room.matchId,
        r: this.buildCompactScoreboardRows(room),
      });
      this.checkAllFinished(room);
    }
    this.broadcastRoomState(room);
  }

  onReturnLobby(client) {
    const room = this.getRoomOf(client);
    if (!room) return;
    if (room.state === 'results' && room.hostId === client.id) {
      room.state = 'lobby';
      room.lastResults = null;
      room.lastVoteResult = null;
      for (const p of room.players.values()) {
        this.resetPlayerMatchState(p, 'lobby');
        p.ready = p.id === room.hostId;
        p.votedSongId = null;
      }
      this.broadcastRoomState(room);
    }
  }

  checkAllFinished(room) {
    if (room.state !== 'playing') return;
    for (const p of room.players.values()) {
      if (p.status === 'playing' || p.status === 'loading') return;
    }

    this.clearRoomTimers(room);
    room.updatedAt = Date.now();

    const rankings = this.buildRankedRows(room, true);
    room.lastResults = {
      matchId: room.matchId,
      songId: room.settings.songId,
      settings: room.settings,
      rankings,
    };

    // Transition room back to lobby immediately while keeping lastResults intact;
    // each client decides independently when to dismiss the leaderboard and return to lobby.
    room.state = 'lobby';
    room.lastVoteResult = null;
    for (const p of room.players.values()) {
      this.resetPlayerMatchState(p, 'lobby');
      p.ready = p.id === room.hostId;
      p.votedSongId = null;
    }

    this.broadcast(room, {
      type: 'match_complete',
      ...room.lastResults,
    });
    this.invalidatePublicRoomsCache();
    this.broadcastRoomState(room);
  }

  buildCompactScoreboardRows(room) {
    // Ultra-compact tuple per player: [id, score, combo, acc, statusCode]
    // ~22 bytes vs ~145 bytes verbose JSON; names & ranks are derived on the client.
    const sorted = Array.from(room.players.values()).sort((a, b) => {
      const aForfeit = a.status === 'forfeited' ? 1 : 0;
      const bForfeit = b.status === 'forfeited' ? 1 : 0;
      if (aForfeit !== bForfeit) return aForfeit - bForfeit;
      if (b.score !== a.score) return b.score - a.score;
      if (b.acc !== a.acc) return b.acc - a.acc;
      return b.maxCombo - a.maxCombo;
    });
    return sorted.map((p) => [
      p.id,
      p.score,
      p.combo,
      p.acc,
      STATUS_CODE[p.status] ?? 0,
    ]);
  }

  buildRankedRows(room, includeStats = false) {
    const rows = [];
    for (const p of room.players.values()) {
      const row = {
        id: p.id,
        name: p.name,
        score: p.score,
        combo: p.combo,
        maxCombo: p.maxCombo,
        acc: p.acc,
        miss: p.miss,
        lifePct: p.lifePct,
        status: p.status,
        grade: p.grade,
        fc: p.fc,
        ap: p.ap,
      };
      if (includeStats) row.stats = p.stats;
      rows.push(row);
    }
    rows.sort((a, b) => {
      const aForfeit = a.status === 'forfeited' ? 1 : 0;
      const bForfeit = b.status === 'forfeited' ? 1 : 0;
      if (aForfeit !== bForfeit) return aForfeit - bForfeit;
      if (b.score !== a.score) return b.score - a.score;
      if (b.acc !== a.acc) return b.acc - a.acc;
      return b.maxCombo - a.maxCombo;
    });
    rows.forEach((r, idx) => { r.rank = idx + 1; });
    return rows;
  }

  broadcastRoomState(room) {
    const players = [];
    let votedCount = 0;
    for (const p of room.players.values()) {
      const hasVoted = !!p.votedSongId;
      if (hasVoted) votedCount++;
      // Secret ballot: never leak other players' chosen songId in room_state
      players.push({
        id: p.id,
        name: p.name,
        isHost: p.id === room.hostId,
        ready: p.ready,
        hasVoted,
        loaded: p.loaded,
        connected: p.connected,
        status: p.status,
      });
    }

    this.broadcast(room, {
      type: 'room_state',
      serverStatus: this.getPublicServerStatus(),
      room: {
        code: room.code,
        hostId: room.hostId,
        state: room.state,
        matchId: room.matchId,
        startAt: room.startAt,
        settings: room.settings,
        players,
        votedCount,
        lastVoteResult: room.lastVoteResult,
        lastResults: room.lastResults,
      },
    });
  }

  resetPlayerMatchState(client, status) {
    client.status = status;
    client.loaded = false;
    client.score = 0;
    client.combo = 0;
    client.maxCombo = 0;
    client.acc = 100;
    client.miss = 0;
    client.lifePct = 100;
    client.grade = '-';
    client.fc = false;
    client.ap = false;
    client.stats = null;
    client.finishedAt = null;
    client.lastScoreUpdate = 0;
  }

  invalidatePublicRoomsCache() {
    this.publicRoomsCache.json = null;
    this.publicRoomsCache.expiresAt = 0;
  }

  getPublicRoomsJson() {
    const now = Date.now();
    if (this.publicRoomsCache.json && now < this.publicRoomsCache.expiresAt) {
      return this.publicRoomsCache.json;
    }

    const list = [];
    for (const room of this.rooms.values()) {
      if (!room.settings.isPublic) continue;
      const host = room.players.get(room.hostId);
      // Hide rooms whose host is currently offline/multitasking so public joiners don't hit AFK rooms
      if (!host || !host.connected) continue;
      list.push({
        c: room.code,
        n: room.settings.roomName || '',
        h: host.name,
        p: room.players.size,
        m: room.settings.maxPlayers,
        s: room.state === 'lobby' ? 0 : 1, // 0=lobby, 1=loading/playing
        f: room.settings.fairMode ? 1 : 0,
        nf: room.settings.noFail ? 1 : 0,
      });
    }

    // Sort: joinable lobby rooms first -> higher player count first -> full/playing rooms last
    list.sort((a, b) => {
      const aOpen = (a.s === 0 && a.p < a.m) ? 0 : 1;
      const bOpen = (b.s === 0 && b.p < b.m) ? 0 : 1;
      if (aOpen !== bOpen) return aOpen - bOpen;
      if (a.s !== b.s) return a.s - b.s;
      return b.p - a.p;
    });

    const json = JSON.stringify({
      type: 'public_rooms',
      rooms: list,
    });
    this.publicRoomsCache.json = json;
    this.publicRoomsCache.expiresAt = now + PUBLIC_ROOMS_CACHE_MS;
    return json;
  }

  handleListRooms(client) {
    if (!client || !client.ws || client.ws.readyState !== 1) return;
    const now = Date.now();
    if (now - client.lastListRoomsAt < LIST_ROOMS_MIN_GAP_MS) return;
    client.lastListRoomsAt = now;
    try {
      client.ws.send(this.getPublicRoomsJson());
    } catch {}
  }

  getRoomOf(client) {
    return client.roomCode ? this.rooms.get(client.roomCode) : null;
  }

  clearRoomTimers(room) {
    if (room.scoreboardTimer) {
      clearInterval(room.scoreboardTimer);
      room.scoreboardTimer = null;
    }
    if (room.loadTimer) {
      clearTimeout(room.loadTimer);
      room.loadTimer = null;
    }
  }

  sweepIdleAndAfk() {
    const now = Date.now();
    const afkCutoff = now - AFK_TIMEOUT_MS;
    const mins = Math.max(1, Math.round(AFK_TIMEOUT_MS / 60_000));

    // 1. Auto-kick AFK connected clients (never during active playing/loading matches)
    for (const client of Array.from(this.clients)) {
      if (!client.connected) {
        if (!client.roomCode) this.clients.delete(client);
        continue;
      }
      if (client.lastActivityAt >= afkCutoff) continue;

      const room = this.getRoomOf(client);
      if (room && (room.state === 'playing' || room.state === 'loading')) {
        // Never kick players who are actively playing or loading a song
        continue;
      }

      const inRoom = !!room;
      const ws = client.ws;
      this.send(client, {
        type: 'afk_disconnected',
        inRoom,
        message: inRoom
          ? `Kamu dikeluarkan dari room karena tidak aktif (AFK) selama ${mins} menit.`
          : `Koneksi multiplayer diputus otomatis karena tidak aktif (AFK) selama ${mins} menit.`,
      });

      client.ws = null;
      client.connected = false;
      this.clients.delete(client);
      if (inRoom) {
        this.removePlayerFromRoom(client, false, 'dikeluarkan (AFK)');
      }
      if (ws && ws.readyState <= 1) {
        try { ws.close(4002, 'AFK timeout'); } catch {}
      }
    }

    // 2. Prune stale rooms that somehow outlived IDLE_ROOM_TTL_MS
    const roomCutoff = now - IDLE_ROOM_TTL_MS;
    for (const [code, room] of this.rooms.entries()) {
      if (room.updatedAt < roomCutoff && room.state !== 'playing') {
        this.clearRoomTimers(room);
        for (const p of room.players.values()) {
          if (p.disconnectTimer) clearTimeout(p.disconnectTimer);
          const ws = p.ws;
          this.send(p, {
            type: 'afk_disconnected',
            inRoom: true,
            message: 'Room ditutup otomatis karena tidak ada aktivitas.',
          });
          p.roomCode = null;
          p.ws = null;
          p.connected = false;
          this.clients.delete(p);
          if (ws && ws.readyState <= 1) {
            try { ws.close(4002, 'Room idle timeout'); } catch {}
          }
        }
        this.rooms.delete(code);
        this.invalidatePublicRoomsCache();
      }
    }
  }
}
