import crypto from 'crypto';
import fs from 'fs';
import express from 'express';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface PlayerCharacterPayload {
  fullName: string;
  gender: 'laki-laki' | 'perempuan';
  skinColor: string;
  shirtColor: string;
  sackColor: string;
  sackMotif: 'polos' | 'batik' | 'bunga' | 'nusantara';
  accessory: 'none' | 'peci' | 'pita' | 'mahkota_bunga' | 'kacamata';
}

interface OpponentSnapshotPayload {
  playerId: string;
  name: string;
  character: PlayerCharacterPayload;
  lane: 0 | 1;
  jumpY: number;
  coins: number;
  questionsDone: number;
  firstTryCount: number;
  distance: number;
  finished: boolean;
  stumbling: boolean;
}

interface RoomPlayer {
  id: string;
  role: 'host' | 'guest';
  slotIndex: number;
  ws: WebSocket | null;
  character: PlayerCharacterPayload;
  preferredLevelId: number;
  maxUnlockedLevel: number;
  ready: boolean;
  coins: number;
  questionsDone: number;
  firstTryCount: number;
  finished: boolean;
  lastSeenAt: number;
  disconnectedAt: number | null;
}

interface Room {
  code: string;
  maxPlayers: 2;
  status: 'waiting' | 'ready' | 'playing' | 'finished';
  alignedLevelId: number;
  codeExpiresAt: number;
  players: RoomPlayer[];
  snapshots: Record<string, OpponentSnapshotPayload>;
}

const CODE_EXPIRY_MS = 15 * 60 * 1000;
const DISCONNECT_GRACE_MS = 10 * 60 * 1000;
const ROOMS_PERSIST_PATH = path.join(os.tmpdir(), 'bksn_rooms_v2.json');
const rooms = new Map<string, Room>();
const socketToRoom = new Map<WebSocket, { code: string; playerId: string }>();

interface PersistedRoomPlayer {
  id: string;
  role: 'host' | 'guest';
  slotIndex: number;
  character: PlayerCharacterPayload;
  preferredLevelId: number;
  maxUnlockedLevel: number;
  ready: boolean;
  coins: number;
  questionsDone: number;
  firstTryCount: number;
  finished: boolean;
  lastSeenAt: number;
}

interface PersistedRoom {
  code: string;
  maxPlayers: 2;
  status: 'waiting' | 'ready' | 'playing' | 'finished';
  alignedLevelId: number;
  codeExpiresAt: number;
  players: PersistedRoomPlayer[];
  snapshots: Record<string, OpponentSnapshotPayload>;
}

function saveRoomsToDisk() {
  try {
    const payload: PersistedRoom[] = [];
    for (const room of rooms.values()) {
      payload.push({
        code: room.code,
        maxPlayers: 2,
        status: room.status,
        alignedLevelId: room.alignedLevelId,
        codeExpiresAt: room.codeExpiresAt,
        players: room.players.map((p) => ({
          id: p.id,
          role: p.role,
          slotIndex: p.slotIndex,
          character: p.character,
          preferredLevelId: p.preferredLevelId,
          maxUnlockedLevel: p.maxUnlockedLevel,
          ready: p.ready,
          coins: p.coins,
          questionsDone: p.questionsDone,
          firstTryCount: p.firstTryCount,
          finished: p.finished,
          lastSeenAt: p.lastSeenAt,
        })),
        snapshots: room.snapshots,
      });
    }
    fs.writeFileSync(ROOMS_PERSIST_PATH, JSON.stringify(payload), 'utf8');
  } catch {
    // Non-fatal if temp storage is read-only
  }
}

function loadRoomsFromDisk() {
  try {
    if (!fs.existsSync(ROOMS_PERSIST_PATH)) return;
    const raw = fs.readFileSync(ROOMS_PERSIST_PATH, 'utf8');
    const parsed = JSON.parse(raw) as PersistedRoom[];
    if (!Array.isArray(parsed)) return;
    const now = Date.now();
    for (const item of parsed) {
      if (!item?.code || !Array.isArray(item.players) || item.players.length === 0) continue;
      if ((item.status === 'waiting' || item.status === 'ready') && now > item.codeExpiresAt) {
        continue;
      }
      rooms.set(item.code, {
        code: item.code,
        maxPlayers: 2,
        status: item.status,
        alignedLevelId: item.alignedLevelId || 1,
        codeExpiresAt: item.codeExpiresAt,
        players: item.players.map((p, idx) => ({
          id: p.id,
          role: p.role === 'host' ? 'host' : 'guest',
          slotIndex: typeof p.slotIndex === 'number' ? p.slotIndex : idx,
          ws: null,
          character: p.character,
          preferredLevelId: p.preferredLevelId || 1,
          maxUnlockedLevel: p.maxUnlockedLevel || 1,
          ready: Boolean(p.ready),
          coins: Number(p.coins) || 0,
          questionsDone: Number(p.questionsDone) || 0,
          firstTryCount: Number(p.firstTryCount) || 0,
          finished: Boolean(p.finished),
          lastSeenAt: Math.max(now, Number(p.lastSeenAt) || now),
          disconnectedAt: null,
        })),
        snapshots: item.snapshots || {},
      });
    }
  } catch {
    // Ignore corrupted cache file
  }
}

function makePlayerId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function extractRoomCode(raw: unknown): string {
  const str = String(raw || '').trim();
  if (!str) return '';

  const urlMatch = str.match(/[?&]room=([A-Za-z0-9]{4,12})/i);
  if (urlMatch && urlMatch[1]) {
    return urlMatch[1].toUpperCase();
  }

  const labelMatch = str.match(
    /kode(?:\s*(?:undangan|ruang|bermain))?\s*[:=\-]?\s*([A-Za-z0-9]{4,12})/i,
  );
  if (labelMatch && labelMatch[1]) {
    return labelMatch[1].toUpperCase();
  }

  const compact = str.replace(/[\s\-_]+/g, '').toUpperCase();
  if (/^[A-Z0-9]{4,8}$/.test(compact)) {
    return compact;
  }

  const tokens = str
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);

  const exactRoomToken = [...tokens].reverse().find((t) => /^[A-HJ-NP-Z2-9]{6}$/.test(t));
  if (exactRoomToken) return exactRoomToken;

  const digitSixToken = [...tokens]
    .reverse()
    .find((t) => /^[A-Z0-9]{6}$/.test(t) && /\d/.test(t));
  if (digitSixToken) return digitSixToken;

  const anySixToken = [...tokens].reverse().find((t) => /^[A-Z0-9]{6}$/.test(t));
  if (anySixToken) return anySixToken;

  return str.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

function serializePlayer(player: RoomPlayer) {
  return {
    id: player.id,
    role: player.role,
    slotIndex: player.slotIndex,
    character: player.character,
    preferredLevelId: player.preferredLevelId,
    maxUnlockedLevel: player.maxUnlockedLevel,
    ready: player.ready,
    coins: player.coins,
    questionsDone: player.questionsDone,
    firstTryCount: player.firstTryCount,
    finished: player.finished,
  };
}

function serializeRoom(room: Room) {
  return {
    code: room.code,
    maxPlayers: room.maxPlayers,
    status: room.status,
    alignedLevelId: room.alignedLevelId,
    codeExpiresAt: room.codeExpiresAt,
    players: room.players.map(serializePlayer),
  };
}

function sendJson(ws: WebSocket | null, payload: unknown) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoomState(room: Room) {
  const state = serializeRoom(room);
  room.players.forEach((p) => {
    sendJson(p.ws, { type: 'room_state', room: state });
  });
}

function attachSocketToPlayer(ws: WebSocket, code: string, player: RoomPlayer) {
  const prevMembership = socketToRoom.get(ws);
  if (prevMembership && (prevMembership.code !== code || prevMembership.playerId !== player.id)) {
    detachSocket(ws, false);
  }
  if (player.ws && player.ws !== ws) {
    socketToRoom.delete(player.ws);
  }
  player.ws = ws;
  player.disconnectedAt = null;
  player.lastSeenAt = Date.now();
  socketToRoom.set(ws, { code, playerId: player.id });
}

function removePlayerFromRoom(code: string, playerId: string) {
  const room = rooms.get(code);
  if (!room) return;

  const leavingPlayer = room.players.find((p) => p.id === playerId);
  if (!leavingPlayer) return;

  if (leavingPlayer.ws) {
    socketToRoom.delete(leavingPlayer.ws);
  }

  if (leavingPlayer.role === 'host') {
    room.players.forEach((p) => {
      if (p.id !== leavingPlayer.id) {
        sendJson(p.ws, {
          type: 'room_closed',
          message: 'Pembuat ruang keluar dari permainan.',
        });
        if (p.ws) {
          socketToRoom.delete(p.ws);
        }
      }
    });
    rooms.delete(room.code);
    saveRoomsToDisk();
  } else {
    room.players = room.players.filter((p) => p.id !== playerId);
    delete room.snapshots[playerId];
    room.players.forEach((p, idx) => {
      p.slotIndex = idx;
    });
    if (room.status !== 'playing' || room.players.length < 2) {
      room.status = room.players.length >= 2 ? 'ready' : 'waiting';
    }
    saveRoomsToDisk();
    broadcastRoomState(room);
  }
}

function expireRoom(room: Room) {
  room.players.forEach((p) => {
    sendJson(p.ws, {
      type: 'room_closed',
      message: 'Masa berlaku kode undangan telah habis. Silakan buat kode baru ya!',
    });
    if (p.ws) {
      socketToRoom.delete(p.ws);
    }
  });
  rooms.delete(room.code);
  saveRoomsToDisk();
}

function detachSocket(ws: WebSocket, markGrace: boolean) {
  const membership = socketToRoom.get(ws);
  if (!membership) return;
  socketToRoom.delete(ws);

  const room = rooms.get(membership.code);
  if (!room) return;

  const player = room.players.find((p) => p.id === membership.playerId);
  if (!player) return;

  if (player.ws === ws) {
    player.ws = null;
  }
  if (markGrace) {
    player.disconnectedAt = Date.now();
  }
}

function createRoomCore(params: {
  playerId?: string;
  maxPlayers?: unknown;
  character: PlayerCharacterPayload;
  preferredLevelId?: unknown;
  maxUnlockedLevel?: unknown;
  ws?: WebSocket | null;
}) {
  const code = generateRoomCode();
  const maxPlayers: 2 = 2;
  const preferredLevelId = Math.min(10, Math.max(1, Number(params.preferredLevelId) || 1));
  const maxUnlockedLevel = Math.min(10, Math.max(1, Number(params.maxUnlockedLevel) || 1));
  const playerId =
    typeof params.playerId === 'string' && params.playerId.trim()
      ? params.playerId.trim()
      : makePlayerId('host');

  const host: RoomPlayer = {
    id: playerId,
    role: 'host',
    slotIndex: 0,
    ws: params.ws || null,
    character: params.character,
    preferredLevelId,
    maxUnlockedLevel,
    ready: true,
    coins: 0,
    questionsDone: 0,
    firstTryCount: 0,
    finished: false,
    lastSeenAt: Date.now(),
    disconnectedAt: null,
  };

  const room: Room = {
    code,
    maxPlayers,
    status: 'waiting',
    alignedLevelId: preferredLevelId,
    codeExpiresAt: Date.now() + CODE_EXPIRY_MS,
    players: [host],
    snapshots: {},
  };

  rooms.set(code, room);
  if (params.ws) {
    attachSocketToPlayer(params.ws, code, host);
  }
  saveRoomsToDisk();
  return { room, player: host };
}

function joinRoomCore(params: {
  code: unknown;
  playerId?: string;
  character: PlayerCharacterPayload;
  preferredLevelId?: unknown;
  maxUnlockedLevel?: unknown;
  ws?: WebSocket | null;
}): { ok: true; room: Room; player: RoomPlayer } | { ok: false; message: string } {
  const code = extractRoomCode(params.code);
  const room = rooms.get(code);
  if (!room) {
    return {
      ok: false,
      message: 'Kode undangan tidak ditemukan atau sudah kedaluwarsa. Periksa kembali kodenya ya!',
    };
  }

  if (Date.now() > room.codeExpiresAt && (room.status === 'waiting' || room.status === 'ready')) {
    expireRoom(room);
    return {
      ok: false,
      message: 'Masa berlaku kode undangan sudah habis. Minta Pemain 1 membuat kode baru ya!',
    };
  }

  const preferredLevelId = Math.min(10, Math.max(1, Number(params.preferredLevelId) || 1));
  const maxUnlockedLevel = Math.min(10, Math.max(1, Number(params.maxUnlockedLevel) || 1));
  const requestedId =
    typeof params.playerId === 'string' && params.playerId.trim()
      ? params.playerId.trim()
      : '';

  // Idempotent rejoin/join if this playerId is already inside the room (unless another active tab shares the same ID)
  const existingById = requestedId
    ? room.players.find((p) => p.id === requestedId)
    : undefined;
  const hasDifferentActiveSocket =
    Boolean(
      existingById &&
        params.ws &&
        existingById.ws &&
        existingById.ws !== params.ws &&
        existingById.ws.readyState === WebSocket.OPEN,
    );
  const existingByWs = params.ws
    ? room.players.find((p) => p.ws === params.ws)
    : undefined;
  const existing = existingByWs || (hasDifferentActiveSocket ? undefined : existingById);

  if (existing) {
    existing.character = params.character;
    existing.preferredLevelId = preferredLevelId;
    existing.maxUnlockedLevel = maxUnlockedLevel;
    existing.lastSeenAt = Date.now();
    existing.disconnectedAt = null;
    if (params.ws) {
      attachSocketToPlayer(params.ws, code, existing);
    }
    broadcastRoomState(room);
    return { ok: true, room, player: existing };
  }

  if (room.status === 'playing') {
    return {
      ok: false,
      message: 'Balapan di ruang ini sedang berlangsung. Tunggu selesai atau buat kode baru ya!',
    };
  }

  if (room.players.length >= room.maxPlayers) {
    return {
      ok: false,
      message: 'Ruang bermain sudah penuh (2/2 pemain). Permainan ini hanya untuk 2 orang.',
    };
  }

  const guestId =
    requestedId && !hasDifferentActiveSocket ? requestedId : makePlayerId('guest');
  const guest: RoomPlayer = {
    id: guestId,
    role: 'guest',
    slotIndex: room.players.length,
    ws: params.ws || null,
    character: params.character,
    preferredLevelId,
    maxUnlockedLevel,
    ready: true,
    coins: 0,
    questionsDone: 0,
    firstTryCount: 0,
    finished: false,
    lastSeenAt: Date.now(),
    disconnectedAt: null,
  };

  room.players.push(guest);
  room.status = room.players.length >= 2 ? 'ready' : 'waiting';
  if (params.ws) {
    attachSocketToPlayer(params.ws, code, guest);
  }
  saveRoomsToDisk();
  broadcastRoomState(room);
  return { ok: true, room, player: guest };
}

function handleRoomActionCore(
  room: Room,
  currentPlayer: RoomPlayer,
  msg: Record<string, unknown>,
): { ok: true } | { ok: false; message: string } {
  const type = String(msg.type || '');
  currentPlayer.lastSeenAt = Date.now();
  currentPlayer.disconnectedAt = null;

  if (type === 'set_max_players') {
    room.maxPlayers = 2;
    room.status = room.players.length >= 2 ? 'ready' : 'waiting';
    broadcastRoomState(room);
    return { ok: true };
  }

  if (type === 'update_profile') {
    if (msg.character) {
      currentPlayer.character = msg.character as PlayerCharacterPayload;
    }
    if (typeof msg.preferredLevelId === 'number') {
      currentPlayer.preferredLevelId = msg.preferredLevelId;
    }
    if (typeof msg.maxUnlockedLevel === 'number') {
      currentPlayer.maxUnlockedLevel = msg.maxUnlockedLevel;
    }
    broadcastRoomState(room);
    saveRoomsToDisk();
    return { ok: true };
  }

  if (type === 'align_level') {
    const levelId = Math.min(10, Math.max(1, Number(msg.levelId) || 1));
    room.alignedLevelId = levelId;
    saveRoomsToDisk();
    broadcastRoomState(room);
    return { ok: true };
  }

  if (type === 'start_game') {
    if (room.players.length < 2) {
      return {
        ok: false,
        message: 'Tunggu minimal 1 teman bergabung sebelum mulai bermain.',
      };
    }
    room.status = 'playing';
    room.snapshots = {};
    room.players.forEach((p) => {
      p.coins = 0;
      p.questionsDone = 0;
      p.firstTryCount = 0;
      p.finished = false;
    });
    saveRoomsToDisk();
    broadcastRoomState(room);
    room.players.forEach((p) => {
      sendJson(p.ws, { type: 'game_started', levelId: room.alignedLevelId });
    });
    return { ok: true };
  }

  if (type === 'player_state') {
    const prevQuestions = currentPlayer.questionsDone;
    const prevFinished = currentPlayer.finished;

    currentPlayer.coins = Number(msg.coins) || 0;
    currentPlayer.questionsDone = Number(msg.questionsDone) || 0;
    if (typeof msg.firstTryCount === 'number') {
      currentPlayer.firstTryCount = msg.firstTryCount;
    }
    currentPlayer.finished = Boolean(msg.finished);

    const snapshot: OpponentSnapshotPayload = {
      playerId: currentPlayer.id,
      name:
        currentPlayer.character.fullName ||
        `Pemain ${currentPlayer.slotIndex + 1}`,
      character: currentPlayer.character,
      lane: msg.lane === 1 ? 1 : 0,
      jumpY: Number(msg.jumpY) || 0,
      coins: currentPlayer.coins,
      questionsDone: currentPlayer.questionsDone,
      firstTryCount: currentPlayer.firstTryCount,
      distance: Number(msg.distance) || 0,
      finished: currentPlayer.finished,
      stumbling: Boolean(msg.stumbling),
    };

    room.snapshots[currentPlayer.id] = snapshot;

    room.players.forEach((other) => {
      if (other.id !== currentPlayer.id) {
        sendJson(other.ws, {
          type: 'opponent_state',
          snapshot,
        });
      }
    });

    if (
      currentPlayer.finished !== prevFinished ||
      currentPlayer.questionsDone !== prevQuestions
    ) {
      if (room.players.every((p) => p.finished)) {
        room.status = 'finished';
      }
      saveRoomsToDisk();
      broadcastRoomState(room);
    }
    return { ok: true };
  }

  if (type === 'rematch') {
    room.status = room.players.length >= 2 ? 'ready' : 'waiting';
    room.codeExpiresAt = Date.now() + CODE_EXPIRY_MS;
    room.snapshots = {};
    room.players.forEach((p) => {
      p.coins = 0;
      p.questionsDone = 0;
      p.firstTryCount = 0;
      p.finished = false;
    });
    saveRoomsToDisk();
    broadcastRoomState(room);
    return { ok: true };
  }

  if (type === 'leave_room') {
    removePlayerFromRoom(room.code, currentPlayer.id);
    return { ok: true };
  }

  return { ok: true };
}

async function startServer() {
  const app = express();
  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, roomsActive: rooms.size });
  });

  // HTTP REST fallback endpoints (shared state with WebSocket rooms)
  app.post('/api/rooms/create', (req, res) => {
    const { playerId, maxPlayers, character, preferredLevelId, maxUnlockedLevel } =
      req.body || {};
    if (!character || typeof character !== 'object') {
      res.status(400).json({ error: 'Data karakter diperlukan.' });
      return;
    }
    const { room, player } = createRoomCore({
      playerId,
      maxPlayers,
      character,
      preferredLevelId,
      maxUnlockedLevel,
    });
    res.json({
      role: player.role,
      playerId: player.id,
      room: serializeRoom(room),
    });
  });

  app.post('/api/rooms/join', (req, res) => {
    const { code, playerId, character, preferredLevelId, maxUnlockedLevel } =
      req.body || {};
    if (!character || typeof character !== 'object') {
      res.status(400).json({ error: 'Data karakter diperlukan.' });
      return;
    }
    const result = joinRoomCore({
      code,
      playerId,
      character,
      preferredLevelId,
      maxUnlockedLevel,
    });
    if (!result.ok) {
      res.status(400).json({ error: result.message });
      return;
    }
    res.json({
      role: result.player.role,
      playerId: result.player.id,
      room: serializeRoom(result.room),
    });
  });

  app.get('/api/rooms/:code', (req, res) => {
    const code = extractRoomCode(req.params.code);
    const playerId = String(req.query.playerId || '').trim();
    const room = rooms.get(code);
    if (!room) {
      res.status(404).json({ error: 'Ruang bermain tidak ditemukan atau sudah ditutup.' });
      return;
    }
    if (Date.now() > room.codeExpiresAt && (room.status === 'waiting' || room.status === 'ready')) {
      expireRoom(room);
      res.status(404).json({ error: 'Masa berlaku kode undangan telah habis.' });
      return;
    }
    if (playerId) {
      const player = room.players.find((p) => p.id === playerId);
      if (player) {
        player.lastSeenAt = Date.now();
        player.disconnectedAt = null;
      }
    }
    res.json({
      room: serializeRoom(room),
      snapshots: room.snapshots,
    });
  });

  app.post('/api/rooms/:code/action', (req, res) => {
    const code = extractRoomCode(req.params.code);
    const body = (req.body || {}) as Record<string, unknown>;
    const playerId = String(body.playerId || '').trim();
    const room = rooms.get(code);
    if (!room) {
      res.status(404).json({ error: 'Ruang bermain tidak ditemukan atau sudah ditutup.' });
      return;
    }
    if (Date.now() > room.codeExpiresAt && (room.status === 'waiting' || room.status === 'ready')) {
      expireRoom(room);
      res.status(404).json({ error: 'Masa berlaku kode undangan telah habis. Silakan buat kode baru ya!' });
      return;
    }
    const player = room.players.find((p) => p.id === playerId);
    if (!player) {
      res.status(403).json({ error: 'Pemain tidak terdaftar di ruang ini.' });
      return;
    }
    const outcome = handleRoomActionCore(room, player, body);
    if (!outcome.ok) {
      res.status(400).json({ error: outcome.message });
      return;
    }
    res.json({
      ok: true,
      room: rooms.has(code) ? serializeRoom(room) : null,
      snapshots: rooms.has(code) ? room.snapshots : {},
    });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  const heartbeatInterval = setInterval(() => {
    const now = Date.now();
    wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.ping();
      }
    });

    // Clean up expired lobby invite codes (5 minutes) and disconnected inactive players
    for (const [code, room] of rooms.entries()) {
      if ((room.status === 'waiting' || room.status === 'ready') && now > room.codeExpiresAt) {
        expireRoom(room);
        continue;
      }
      for (const player of [...room.players]) {
        const hasOpenWs = player.ws && player.ws.readyState === WebSocket.OPEN;
        if (hasOpenWs) {
          player.lastSeenAt = now;
          player.disconnectedAt = null;
        } else if (now - player.lastSeenAt > DISCONNECT_GRACE_MS) {
          removePlayerFromRoom(code, player.id);
        }
      }
    }
  }, 5_000);

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        sendJson(ws, { type: 'error', message: 'Format pesan tidak valid.' });
        return;
      }

      const type = String(msg.type || '');

      if (type === 'ping') {
        const m = socketToRoom.get(ws);
        if (m) {
          const r = rooms.get(m.code);
          const p = r?.players.find((pl) => pl.id === m.playerId);
          if (p) {
            p.lastSeenAt = Date.now();
            p.disconnectedAt = null;
          }
        }
        sendJson(ws, { type: 'pong' });
        return;
      }

      if (type === 'create_room') {
        const prev = socketToRoom.get(ws);
        if (prev) {
          removePlayerFromRoom(prev.code, prev.playerId);
        }
        const { room, player } = createRoomCore({
          playerId: typeof msg.playerId === 'string' ? msg.playerId : undefined,
          maxPlayers: msg.maxPlayers,
          character: msg.character as PlayerCharacterPayload,
          preferredLevelId: msg.preferredLevelId,
          maxUnlockedLevel: msg.maxUnlockedLevel,
          ws,
        });
        sendJson(ws, {
          type: 'room_created',
          role: player.role,
          playerId: player.id,
          room: serializeRoom(room),
        });
        return;
      }

      if (type === 'join_room' || type === 'rejoin_room') {
        const code = extractRoomCode(msg.code);
        const requestedId =
          typeof msg.playerId === 'string' && msg.playerId.trim()
            ? msg.playerId.trim()
            : '';

        if (type === 'rejoin_room') {
          const room = rooms.get(code);
          const player = room?.players.find((p) => p.id === requestedId);
          if (!room || !player) {
            sendJson(ws, {
              type: 'room_closed',
              message: 'Ruang bermain sudah berakhir. Yuk buat atau gabung kode baru!',
            });
            return;
          }
          if (Date.now() > room.codeExpiresAt && (room.status === 'waiting' || room.status === 'ready')) {
            expireRoom(room);
            return;
          }
          if (msg.character) {
            player.character = msg.character as PlayerCharacterPayload;
          }
          attachSocketToPlayer(ws, code, player);
          sendJson(ws, {
            type: player.role === 'host' ? 'room_created' : 'room_joined',
            role: player.role,
            playerId: player.id,
            room: serializeRoom(room),
          });
          broadcastRoomState(room);
          return;
        }

        const result = joinRoomCore({
          code,
          playerId: requestedId,
          character: msg.character as PlayerCharacterPayload,
          preferredLevelId: msg.preferredLevelId,
          maxUnlockedLevel: msg.maxUnlockedLevel,
          ws,
        });

        if (!result.ok) {
          sendJson(ws, { type: 'error', message: result.message });
          return;
        }

        sendJson(ws, {
          type: result.player.role === 'host' ? 'room_created' : 'room_joined',
          role: result.player.role,
          playerId: result.player.id,
          room: serializeRoom(result.room),
        });
        return;
      }

      const membership = socketToRoom.get(ws);
      if (!membership) return;
      const room = rooms.get(membership.code);
      if (!room) return;
      const currentPlayer = room.players.find((p) => p.id === membership.playerId);
      if (!currentPlayer) return;

      const outcome = handleRoomActionCore(room, currentPlayer, msg);
      if (!outcome.ok) {
        sendJson(ws, { type: 'error', message: outcome.message });
      }
    });

    ws.on('close', () => {
      // Keep room and player slot alive during grace window for seamless reconnect/mobile app-switching
      detachSocket(ws, true);
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = 3000;
  loadRoomsFromDisk();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
