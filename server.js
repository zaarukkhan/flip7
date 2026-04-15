// server.js — Flip7 Real-Time Game Server (PostgreSQL via Neon)
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const path = require("path");
const crypto = require("crypto");

// ─── Config ───
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString("hex");
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error("❌ DATABASE_URL environment variable is required!");
  console.error("   Get one free at https://neon.tech");
  process.exit(1);
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ─── Database Setup (PostgreSQL) ───
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
});

async function initDB() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        display_name TEXT NOT NULL,
        games_played INTEGER DEFAULT 0,
        games_won INTEGER DEFAULT 0,
        total_score INTEGER DEFAULT 0,
        highest_round_score INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    console.log("✅ Database tables ready");
  } finally {
    client.release();
  }
}

// ─── Auth Routes ───
app.post("/api/register", async (req, res) => {
  const { username, password, displayName } = req.body;
  if (!username || !password || !displayName) {
    return res.status(400).json({ error: "All fields required" });
  }
  if (username.length < 3 || password.length < 4) {
    return res.status(400).json({ error: "Username min 3 chars, password min 4 chars" });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      "INSERT INTO users (username, password, display_name) VALUES ($1, $2, $3) RETURNING id",
      [username.toLowerCase(), hash, displayName]
    );
    const userId = result.rows[0].id;
    const token = jwt.sign({ id: userId, username: username.toLowerCase(), displayName }, JWT_SECRET, { expiresIn: "30d" });
    res.json({ token, user: { id: userId, username: username.toLowerCase(), displayName } });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "Username taken" });
    console.error("Register error:", e);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/api/login", async (req, res) => {
  const { username, password } = req.body;
  try {
    const result = await pool.query("SELECT * FROM users WHERE username = $1", [username.toLowerCase()]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({ error: "Invalid credentials" });
    }
    const token = jwt.sign({ id: user.id, username: user.username, displayName: user.display_name }, JWT_SECRET, { expiresIn: "30d" });
    res.json({
      token,
      user: { id: user.id, username: user.username, displayName: user.display_name }
    });
  } catch (e) {
    console.error("Login error:", e);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/api/leaderboard", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT display_name, games_played, games_won, total_score, highest_round_score
      FROM users ORDER BY games_won DESC, total_score DESC LIMIT 20
    `);
    res.json(result.rows);
  } catch (e) {
    console.error("Leaderboard error:", e);
    res.status(500).json({ error: "Server error" });
  }
});

// Health check (keeps Render awake if pinged)
app.get("/api/health", (req, res) => res.json({ status: "ok" }));

// ─── Game Logic ───
function buildDeck() {
  const deck = [];
  for (let v = 1; v <= 12; v++) {
    for (let i = 0; i < 3; i++) deck.push({ type: "number", value: v });
  }
  for (let i = 0; i < 5; i++) deck.push({ type: "flip", value: 0 });
  for (let i = 0; i < 3; i++) deck.push({ type: "x2", value: 0 });
  return shuffle(deck);
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function calcHandScore(cards) {
  let sum = 0, multiplier = 1;
  for (const c of cards) {
    if (c.type === "number") sum += c.value;
    else if (c.type === "x2") multiplier *= 2;
  }
  if (cards.length === 7) multiplier *= 2;
  return sum * multiplier;
}

function wouldBust(cards, newCard) {
  if (newCard.type !== "number") return false;
  return cards.some(c => c.type === "number" && c.value === newCard.value);
}

// ─── Room Management ───
const rooms = new Map();

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? generateRoomCode() : code;
}

function createRoom(hostUser) {
  const code = generateRoomCode();
  rooms.set(code, {
    code,
    host: hostUser.id,
    players: new Map(),
    state: "lobby",
    deck: [],
    roundNum: 0,
    scores: new Map(),
    targetScore: 200,
    turnOrder: [],
    currentTurnIdx: 0,
  });
  return code;
}

function getRoomPublic(room) {
  const players = [];
  for (const [uid, p] of room.players) {
    players.push({
      id: uid,
      displayName: p.user.displayName,
      cardCount: p.cards ? p.cards.length : 0,
      cards: (p.stopped || p.busted) ? p.cards : p.cards?.map(() => ({ type: "hidden" })),
      roundScore: (p.stopped || p.busted) ? calcHandScore(p.stopped ? p.cards : []) : null,
      totalScore: room.scores.get(uid) || 0,
      stopped: p.stopped,
      busted: p.busted,
      isHost: uid === room.host,
    });
  }
  return {
    code: room.code,
    state: room.state,
    roundNum: room.roundNum,
    players,
    currentTurnId: room.turnOrder[room.currentTurnIdx],
    cardsLeft: room.deck?.length || 0,
    targetScore: room.targetScore,
  };
}

function getPersonalView(room, userId) {
  const pub = getRoomPublic(room);
  const me = room.players.get(userId);
  const myIdx = pub.players.findIndex(p => p.id === userId);
  if (myIdx !== -1 && me?.cards) {
    pub.players[myIdx].cards = me.cards;
    pub.players[myIdx].roundScore = calcHandScore(me.cards);
  }
  pub.myId = userId;
  return pub;
}

function startRound(room) {
  room.deck = buildDeck();
  room.roundNum++;
  room.state = "playing";
  room.turnOrder = [...room.players.keys()];
  for (let i = 1; i < room.roundNum; i++) room.turnOrder.push(room.turnOrder.shift());
  room.currentTurnIdx = 0;
  for (const [uid, p] of room.players) {
    p.cards = [];
    p.stopped = false;
    p.busted = false;
  }
}

function advanceTurn(room) {
  const n = room.turnOrder.length;
  let checked = 0;
  do {
    room.currentTurnIdx = (room.currentTurnIdx + 1) % n;
    checked++;
    const uid = room.turnOrder[room.currentTurnIdx];
    const p = room.players.get(uid);
    if (p && !p.stopped && !p.busted) return true;
  } while (checked < n);
  return false;
}

async function endRound(room) {
  room.state = "roundEnd";
  let winner = null;
  for (const [uid, p] of room.players) {
    const roundScore = p.busted ? 0 : calcHandScore(p.cards);
    const prev = room.scores.get(uid) || 0;
    room.scores.set(uid, prev + roundScore);

    // Update DB stats
    try {
      await pool.query(
        "UPDATE users SET highest_round_score = GREATEST(highest_round_score, $1) WHERE id = $2",
        [roundScore, p.user.id]
      );
    } catch (e) { console.error("DB update error:", e); }

    if (room.scores.get(uid) >= room.targetScore) winner = uid;
  }
  if (winner) {
    room.state = "gameOver";
    room.winner = winner;
    for (const [uid, p] of room.players) {
      const won = uid === winner ? 1 : 0;
      try {
        await pool.query(
          "UPDATE users SET games_played = games_played + 1, games_won = games_won + $1, total_score = total_score + $2 WHERE id = $3",
          [won, room.scores.get(uid), p.user.id]
        );
      } catch (e) { console.error("DB update error:", e); }
    }
  }
}

// ─── Socket.io Auth Middleware ───
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error("Authentication required"));
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    socket.user = payload;
    next();
  } catch {
    next(new Error("Invalid token"));
  }
});

// ─── Socket Events ───
io.on("connection", (socket) => {
  console.log(`${socket.user.displayName} connected`);

  socket.on("create_room", (cb) => {
    const code = createRoom(socket.user);
    const room = rooms.get(code);
    room.players.set(socket.user.id, { user: socket.user, socketId: socket.id, cards: [], score: 0, stopped: false, busted: false });
    room.scores.set(socket.user.id, 0);
    socket.join(code);
    cb({ success: true, code });
    io.to(code).emit("room_update", getPersonalView(room, socket.user.id));
  });

  socket.on("join_room", (code, cb) => {
    code = code?.toUpperCase();
    const room = rooms.get(code);
    if (!room) return cb({ success: false, error: "Room not found" });
    if (room.state !== "lobby") return cb({ success: false, error: "Game already in progress" });
    if (room.players.size >= 10) return cb({ success: false, error: "Room is full" });
    if (room.players.has(socket.user.id)) {
      room.players.get(socket.user.id).socketId = socket.id;
    } else {
      room.players.set(socket.user.id, { user: socket.user, socketId: socket.id, cards: [], score: 0, stopped: false, busted: false });
      room.scores.set(socket.user.id, 0);
    }
    socket.join(code);
    cb({ success: true, code });
    for (const [uid, p] of room.players) {
      io.to(p.socketId).emit("room_update", getPersonalView(room, uid));
    }
  });

  socket.on("start_game", (code) => {
    const room = rooms.get(code);
    if (!room || room.host !== socket.user.id) return;
    if (room.players.size < 2) return socket.emit("error_msg", "Need at least 2 players");
    startRound(room);
    broadcastPersonalViews(room);
  });

  socket.on("flip_card", (code) => {
    const room = rooms.get(code);
    if (!room || room.state !== "playing") return;
    if (room.turnOrder[room.currentTurnIdx] !== socket.user.id) return;
    const player = room.players.get(socket.user.id);
    if (player.stopped || player.busted) return;

    if (room.deck.length === 0) {
      player.stopped = true;
    } else {
      const card = room.deck.pop();
      if (wouldBust(player.cards, card)) {
        player.cards.push(card);
        player.busted = true;
      } else {
        player.cards.push(card);
        if (player.cards.length >= 7) player.stopped = true;
      }
    }

    const hasActive = advanceTurn(room);
    if (!hasActive) {
      endRound(room).then(() => broadcastPersonalViews(room));
    } else {
      broadcastPersonalViews(room);
    }
  });

  socket.on("stop", (code) => {
    const room = rooms.get(code);
    if (!room || room.state !== "playing") return;
    if (room.turnOrder[room.currentTurnIdx] !== socket.user.id) return;
    const player = room.players.get(socket.user.id);
    if (player.stopped || player.busted) return;

    player.stopped = true;
    const hasActive = advanceTurn(room);
    if (!hasActive) {
      endRound(room).then(() => broadcastPersonalViews(room));
    } else {
      broadcastPersonalViews(room);
    }
  });

  socket.on("next_round", (code) => {
    const room = rooms.get(code);
    if (!room || room.host !== socket.user.id) return;
    if (room.state !== "roundEnd") return;
    startRound(room);
    broadcastPersonalViews(room);
  });

  socket.on("new_game", (code) => {
    const room = rooms.get(code);
    if (!room || room.host !== socket.user.id) return;
    room.roundNum = 0;
    room.state = "lobby";
    for (const uid of room.players.keys()) room.scores.set(uid, 0);
    broadcastPersonalViews(room);
  });

  socket.on("disconnect", () => {
    console.log(`${socket.user.displayName} disconnected`);
  });
});

function broadcastPersonalViews(room) {
  for (const [uid, p] of room.players) {
    io.to(p.socketId).emit("room_update", getPersonalView(room, uid));
  }
}

// ─── Start ───
initDB().then(() => {
  server.listen(PORT, () => {
    console.log(`🃏 Flip7 server running on http://localhost:${PORT}`);
  });
}).catch(err => {
  console.error("❌ Failed to initialize database:", err);
  process.exit(1);
});