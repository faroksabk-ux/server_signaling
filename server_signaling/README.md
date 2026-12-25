# PICKUP DZ - room-code signaling server

Small Node.js WebSocket server. No dependencies (only Node core modules).

It keeps rooms with short codes (example `DZ-482`) and tells each player the
address of the Godot ENet game server for that room.

## Run locally

```bash
cd server_signaling
node server.js
```

Or with a different port:

```bash
node server.js --port 8787
```

Check it in a browser: `http://127.0.0.1:8787/rooms`

## Game setup (local test)

1. Start the signaling server (above).
2. Start the Godot dedicated server and register it:
   `godot --headless --path . -- --server --port 7777 --signaling ws://127.0.0.1:8787`
3. In the game open Online:
   - Room server: `ws://127.0.0.1:8787` (PC) or `ws://<PC-IP>:8787` (phone).
   - Press `Create Room` to get a code, or type a code and press `Join`.
4. For the phone, the PC firewall must allow TCP 8787 (signaling) and UDP 7777 (game).

## Options

| Argument | Env | Default | Meaning |
|---|---|---|---|
| `--port N` | `PORT` | `8787` | Listen port |
| `--host H` | `HOST` | `0.0.0.0` | Listen address |
| `--advertise IP` | `ADVERTISE_HOST` | (auto) | Public IP of the Godot game server machine |

## Protocol

Client to server (JSON):

- `{"type":"create_room","port":7777}` -> `room_created` with `code`, `host`, `port`
- `{"type":"join_room","code":"DZ-482"}` -> `room_joined` with `code`, `host`, `port`, `players`
- `{"type":"leave_room"}` -> `room_left`
- `{"type":"room_list"}` -> `room_list` with open rooms
- `{"type":"register_server","port":7777}` (Godot dedicated server)
- `{"type":"signal","to":<id>,"data":...}` -> relayed to that room member

Errors: `bad_request`, `bad_code`, `room_not_found`, `room_full`.
