#!/usr/bin/env node
"use strict";
/*
 * PICKUP DZ - free room-code signaling server.
 *
 * One small Node.js file. No dependencies (only Node core modules).
 * It keeps a list of rooms with short codes (example DZ-482) and gives each
 * player the address of the Godot ENet game server for that room.
 *
 * Run locally:
 *   node server.js                  (ws://0.0.0.0:8787)
 *   node server.js --port 8787
 *   PORT=8787 node server.js        (hosting services use PORT)
 *
 * WebSocket JSON protocol (client -> server):
 *   {type:"create_room", port:7777, host?:""}   make a room, get a code
 *   {type:"join_room", code:"DZ-482"}           enter a room, get game server ip:port
 *   {type:"leave_room"}                         leave the current room
 *   {type:"room_list"}                          list open rooms
 *   {type:"register_server", port:7777,         Godot dedicated server signs in
 *    host?:"public.host", public_port?:60533}   (public address = playit / port forward)
 *   {type:"signal", to:<id>, data:<any>}        relay a message to a room member
 *   {type:"ping"}
 *
 * Server -> client:
 *   {type:"room_created", code, host, port, players, max}
 *   {type:"room_joined",  code, host, port, players, max}
 *   {type:"room_update",  code, players, max, event:"peer_joined"|"peer_left", peer}
 *   {type:"room_closed",  code, reason}
 *   {type:"room_list",    rooms:[{code, players, max, port}]}
 *   {type:"signal",       from, data}
 *   {type:"server_registered", port, host}
 *   {type:"pong"}
 *   {type:"error", code, message}   codes: bad_request, bad_code, room_not_found, room_full
 *
 * HTTP:
 *   GET /        short text status
 *   GET /rooms   JSON status + room list (health check)
 */

const http = require("http");
const crypto = require("crypto");
const os = require("os");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MEMBERS = 8;
const MAX_FRAME = 64 * 1024;
const DEFAULT_PORT = 8787;
const DEFAULT_ENET_PORT = 7777;
// Bump this when the protocol/behaviour changes. It is printed at startup and in /rooms.
const SERVER_VERSION = "2-public-advertise";

function argValue(name, fallback) {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === name && i + 1 < args.length) return String(args[i + 1]);
    if (a.startsWith(name + "=")) return a.slice(name.length + 1);
  }
  return fallback;
}

const PORT = parseInt(argValue("--port", process.env.PORT || String(DEFAULT_PORT)), 10) || DEFAULT_PORT;
const HOST = argValue("--host", process.env.HOST || "0.0.0.0");
// Public address of the Godot dedicated server (playit tunnel or port forward).
// Format: host or host:port. Example: lotion-deli.tun.ply.gg:60533
// Override: --advertise host:port | ADVERTISE_HOST=host:port (empty = LAN IP).
const DEFAULT_ADVERTISE = "lotion-deli.tun.ply.gg:60533";
const ADVERTISE_RAW = argValue("--advertise", process.env.ADVERTISE_HOST || DEFAULT_ADVERTISE);
const _adv = parseHostPort(ADVERTISE_RAW);
const ADVERTISE = _adv.host;
const ADVERTISE_PORT = _adv.port;

/** @type {Map<string, any>} code -> room */
const rooms = new Map();
/** @type {Array<any>} registered Godot dedicated servers (newest last) */
const gameServers = [];

let nextConnId = 1;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function lanIp() {
  // Prefer a normal home/office LAN address. Skip loopback and 100.64/10 (CGNAT / VPN).
  const nets = os.networkInterfaces();
  let best = "";
  let bestScore = -1;
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family !== "IPv4" || ni.internal || !ni.address) continue;
      const a = String(ni.address);
      let score = 0;
      if (a.startsWith("192.168.")) score = 4;
      else if (a.startsWith("10.")) score = 3;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a)) score = 2;
      else if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a)) score = 0;
      else score = 1;
      if (score > bestScore) {
        bestScore = score;
        best = a;
      }
    }
  }
  return best;
}

// "host", "host:port", "[ipv6]:port" -> {host, port} (port 0 when absent).
function parseHostPort(value) {
  const v = String(value || "").trim();
  if (!v) return { host: "", port: 0 };
  let host = v;
  let port = 0;
  if (v.startsWith("[")) {
    const end = v.indexOf("]");
    if (end > 0) {
      host = v.slice(0, end + 1);
      const rest = v.slice(end + 1);
      if (rest.startsWith(":")) port = clampPort(rest.slice(1));
    }
  } else if (v.split(":").length === 2) {
    const parts = v.split(":");
    host = parts[0];
    port = clampPort(parts[1]);
  }
  if (!/^[A-Za-z0-9.\-:\[\]]+$/.test(host)) return { host: "", port: 0 };
  return { host, port };
}

function cleanAddr(addr) {
  return String(addr || "").replace(/^::ffff:/, "");
}

function clampPort(value) {
  const p = parseInt(value, 10);
  if (!Number.isFinite(p) || p < 1 || p > 65535) return 0;
  return p;
}

function normalizeCode(value) {
  let c = String(value || "").trim().toUpperCase().replace(/\s+/g, "");
  if (!c) return "";
  if (/^\d{3}$/.test(c)) c = "DZ-" + c;
  if (!/^[A-Z0-9]{1,6}-[A-Z0-9]{1,6}$/.test(c)) return "";
  return c;
}

function genCode() {
  for (let i = 0; i < 500; i++) {
    const code = "DZ-" + String(Math.floor(100 + Math.random() * 900));
    if (!rooms.has(code)) return code;
  }
  // Almost full: fall back to 4 digits.
  return "DZ-" + String(Math.floor(1000 + Math.random() * 9000));
}

function latestGameServer() {
  for (let i = gameServers.length - 1; i >= 0; i--) {
    if (gameServers[i].conn && !gameServers[i].conn.closed) return gameServers[i];
  }
  return null;
}

function removeGameServer(conn) {
  for (let i = gameServers.length - 1; i >= 0; i--) {
    if (gameServers[i].conn === conn) gameServers.splice(i, 1);
  }
}

function listRooms() {
  const out = [];
  for (const room of rooms.values()) {
    out.push({ code: room.code, players: room.members.size, max: room.max, port: room.port });
  }
  return out;
}

// ---------------------------------------------------------------------------
// WebSocket framing (RFC 6455), text frames only, no dependencies
// ---------------------------------------------------------------------------

function makeFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

function sendRaw(conn, opcode, payload) {
  if (conn.closed || !conn.socket || conn.socket.destroyed) return;
  try {
    conn.socket.write(makeFrame(opcode, payload));
  } catch (e) {
    // socket is gone; the close handler cleans up
  }
}

function sendJson(conn, obj) {
  sendRaw(conn, 0x1, Buffer.from(JSON.stringify(obj), "utf8"));
}

function broadcastRoom(room, obj, exceptId) {
  for (const member of room.members.values()) {
    if (exceptId !== undefined && member.id === exceptId) continue;
    sendJson(member, obj);
  }
}

// ---------------------------------------------------------------------------
// Room logic
// ---------------------------------------------------------------------------

function errorOut(conn, code, message) {
  sendJson(conn, { type: "error", code, message });
}

function onCreateRoom(conn, msg) {
  if (conn.room) leaveRoom(conn, "left");
  const gs = latestGameServer();
  // A registered Godot dedicated server owns the rooms: use its public address.
  // Order: public host the dedicated server registered > --advertise > LAN IP.
  let enetHost = "";
  let enetPort = 0;
  if (gs) {
    enetHost = gs.host || ADVERTISE || "";
    enetPort = gs.publicPort || gs.port;
  } else {
    enetHost = ADVERTISE || String(msg.host || "").trim() || "";
    enetPort = ADVERTISE_PORT || clampPort(msg.port);
  }
  if (!enetHost) enetHost = lanIp() || (gs ? gs.addr : conn.localAddr) || "127.0.0.1";
  if (!enetPort) enetPort = DEFAULT_ENET_PORT;

  const code = genCode();
  const room = {
    code,
    host: conn,
    port: enetPort,
    enetHost,
    max: MAX_MEMBERS,
    members: new Map(),
  };
  room.members.set(conn.id, conn);
  conn.room = code;
  conn.isHost = true;
  rooms.set(code, room);
  console.log(`[ROOM] ${code} created by #${conn.id} -> game server ${enetHost}:${enetPort}`);
  sendJson(conn, {
    type: "room_created",
    code,
    host: enetHost,
    port: enetPort,
    players: 1,
    max: room.max,
  });
}

function onJoinRoom(conn, msg) {
  const code = normalizeCode(msg.code);
  if (!code) {
    errorOut(conn, "bad_code", "invalid room code (example DZ-482)");
    return;
  }
  const room = rooms.get(code);
  if (!room) {
    errorOut(conn, "room_not_found", `room ${code} was not found`);
    return;
  }
  if (room.members.has(conn.id)) {
    sendJson(conn, {
      type: "room_joined",
      code,
      host: room.enetHost,
      port: room.port,
      players: room.members.size,
      max: room.max,
    });
    return;
  }
  if (room.members.size >= room.max) {
    errorOut(conn, "room_full", `room ${code} is full`);
    return;
  }
  if (conn.room) leaveRoom(conn, "left");
  room.members.set(conn.id, conn);
  conn.room = code;
  conn.isHost = false;
  console.log(`[ROOM] #${conn.id} joined ${code} (${room.members.size}/${room.max})`);
  sendJson(conn, {
    type: "room_joined",
    code,
    host: room.enetHost,
    port: room.port,
    players: room.members.size,
    max: room.max,
  });
  broadcastRoom(
    room,
    {
      type: "room_update",
      code,
      players: room.members.size,
      max: room.max,
      event: "peer_joined",
      peer: conn.id,
    },
    conn.id
  );
}

function leaveRoom(conn, reason) {
  const code = conn.room;
  conn.room = null;
  if (!code) {
    conn.isHost = false;
    return;
  }
  const room = rooms.get(code);
  const wasHost = conn.isHost || (room && room.host === conn);
  conn.isHost = false;
  if (!room) return;
  room.members.delete(conn.id);
  if (wasHost) {
    rooms.delete(code);
    for (const member of room.members.values()) {
      member.room = null;
      sendJson(member, { type: "room_closed", code, reason: "host_left" });
    }
    room.members.clear();
    console.log(`[ROOM] ${code} closed (${reason})`);
  } else {
    console.log(`[ROOM] #${conn.id} left ${code} (${room.members.size}/${room.max})`);
    broadcastRoom(room, {
      type: "room_update",
      code,
      players: room.members.size,
      max: room.max,
      event: "peer_left",
      peer: conn.id,
    });
  }
}

function onSignal(conn, msg) {
  if (!conn.room) return;
  const room = rooms.get(conn.room);
  if (!room) return;
  const target = room.members.get(parseInt(msg.to, 10));
  if (!target || target.id === conn.id) return;
  sendJson(target, { type: "signal", from: conn.id, data: msg.data === undefined ? null : msg.data });
}

function onRegisterServer(conn, msg) {
  const localPort = clampPort(msg.port) || DEFAULT_ENET_PORT;
  // Public address from the dedicated server (playit tunnel / port forward).
  // Accepts host, host:port, public_port (or publicPort), or a "public" string.
  let hostRaw = String(msg.host || msg.public || msg.advertise || "").trim();
  let hp = parseHostPort(hostRaw);
  const host = hp.host;
  const publicPort = clampPort(msg.public_port || msg.publicPort) || hp.port || ADVERTISE_PORT || localPort;
  removeGameServer(conn);
  conn.isGameServer = true;
  gameServers.push({ conn, port: localPort, host, publicPort, addr: conn.localAddr });
  const shownHost = host || ADVERTISE || lanIp() || conn.localAddr || "127.0.0.1";
  console.log(`[GAME] Dedicated server #${conn.id} registered: local UDP ${localPort}, public ${shownHost}:${publicPort}`);
  sendJson(conn, {
    type: "server_registered",
    port: publicPort,
    host: shownHost,
    local_port: localPort,
  });
}

function handleMessage(conn, text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch (e) {
    errorOut(conn, "bad_request", "message is not JSON");
    return;
  }
  if (!msg || typeof msg !== "object") {
    errorOut(conn, "bad_request", "message must be a JSON object");
    return;
  }
  switch (String(msg.type || "")) {
    case "create_room":
      return onCreateRoom(conn, msg);
    case "join_room":
      return onJoinRoom(conn, msg);
    case "leave_room": {
      const code = conn.room || "";
      leaveRoom(conn, "left");
      return sendJson(conn, { type: "room_left", code });
    }
    case "room_list":
      return sendJson(conn, { type: "room_list", rooms: listRooms() });
    case "signal":
      return onSignal(conn, msg);
    case "register_server":
      return onRegisterServer(conn, msg);
    case "ping":
      return sendJson(conn, { type: "pong" });
    default:
      return errorOut(conn, "bad_request", "unknown message type");
  }
}

function handleFrame(conn, fin, opcode, payload) {
  if (opcode === 0x8) { // close
    closeConn(conn, 1000, "");
    return;
  }
  if (opcode === 0x9) { // ping
    sendRaw(conn, 0xa, payload);
    return;
  }
  if (opcode === 0xa) { // pong
    return;
  }
  if (opcode === 0x1 || opcode === 0x2) {
    if (fin) {
      handleMessage(conn, payload.toString("utf8"));
    } else {
      conn.frags = [payload];
      conn.fragOpcode = opcode;
    }
    return;
  }
  if (opcode === 0x0) { // continuation
    conn.frags.push(payload);
    let total = 0;
    for (const f of conn.frags) total += f.length;
    if (total > MAX_FRAME) {
      closeConn(conn, 1009, "message too big");
      return;
    }
    if (fin) {
      const all = Buffer.concat(conn.frags);
      conn.frags = [];
      conn.fragOpcode = 0;
      handleMessage(conn, all.toString("utf8"));
    }
  }
}

function onSocketData(conn, chunk) {
  conn.buf = Buffer.concat([conn.buf, chunk]);
  for (;;) {
    if (conn.closed || conn.buf.length < 2) return;
    const b0 = conn.buf[0];
    const b1 = conn.buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let off = 2;
    if (len === 126) {
      if (conn.buf.length < 4) return;
      len = conn.buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (conn.buf.length < 10) return;
      const big = conn.buf.readBigUInt64BE(2);
      if (big > BigInt(MAX_FRAME)) {
        closeConn(conn, 1009, "message too big");
        return;
      }
      len = Number(big);
      off = 10;
    }
    if (len > MAX_FRAME) {
      closeConn(conn, 1009, "message too big");
      return;
    }
    const maskOff = off;
    if (masked) {
      if (conn.buf.length < off + 4) return;
      off += 4;
    }
    if (conn.buf.length < off + len) return;
    const mask = masked ? conn.buf.subarray(maskOff, maskOff + 4) : null;
    const payload = Buffer.from(conn.buf.subarray(off, off + len));
    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    conn.buf = conn.buf.subarray(off + len);
    handleFrame(conn, fin, opcode, payload);
  }
}

function closeConn(conn, code, reason) {
  if (conn.closed) return;
  conn.closed = true;
  cleanupConn(conn);
  const r = Buffer.from(String(reason || ""), "utf8");
  const body = Buffer.alloc(2 + r.length);
  body.writeUInt16BE(code || 1000, 0);
  r.copy(body, 2);
  sendRaw(conn, 0x8, body);
  if (conn.socket) {
    try {
      conn.socket.end();
    } catch (e) {
      // ignore
    }
  }
}

function cleanupConn(conn) {
  if (conn.cleaned) return;
  conn.cleaned = true;
  leaveRoom(conn, "disconnected");
  removeGameServer(conn);
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket upgrade
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  const url = String(req.url || "/").split("?")[0];
  if (url === "/rooms" || url === "/health") {
    const body = JSON.stringify({
      ok: true,
      service: "pickup-dz-signaling",
      version: SERVER_VERSION,
      advertise: ADVERTISE || "(lan)",
      rooms: listRooms(),
      game_servers: gameServers.filter((g) => g.conn && !g.conn.closed).length,
    });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(body);
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(
    "PICKUP DZ signaling server\n" +
    "WebSocket: this address, same port\n" +
    "Rooms open: " + rooms.size + "\n" +
    "Status JSON: /rooms\n"
  );
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }
  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    "Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
  );
  socket.setNoDelay(true);

  const conn = {
    id: nextConnId++,
    socket,
    localAddr: cleanAddr(socket.localAddress),
    remoteAddr: cleanAddr(socket.remoteAddress),
    buf: Buffer.alloc(0),
    frags: [],
    fragOpcode: 0,
    room: null,
    isHost: false,
    isGameServer: false,
    closed: false,
    cleaned: false,
  };
  console.log(`[WS] #${conn.id} connected from ${conn.remoteAddr}`);

  socket.on("data", (chunk) => onSocketData(conn, chunk));
  socket.on("close", () => {
    conn.closed = true;
    cleanupConn(conn);
    console.log(`[WS] #${conn.id} disconnected`);
  });
  socket.on("error", () => {
    conn.closed = true;
    cleanupConn(conn);
  });
});

server.on("error", (err) => {
  console.error(`[SIGNALING] BIND FAILED on ${HOST}:${PORT}: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[SIGNALING] PICKUP DZ room server listening on ${HOST}:${PORT}`);
  console.log(`[SIGNALING] Version ${SERVER_VERSION}, advertise ${ADVERTISE || "(lan)"}:${ADVERTISE_PORT || "-"}`);
  console.log(`[SIGNALING] WebSocket URL for the game: ws://<this-machine-ip>:${PORT}`);
  console.log(`[SIGNALING] Local check: http://127.0.0.1:${PORT}/rooms`);
});

process.on("SIGINT", () => {
  console.log("\n[SIGNALING] Stopping.");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500);
});
