[README.md](https://github.com/user-attachments/files/36863119/README.md)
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

## Default in the game

The lobby and `scripts/network_manager.gd` use the public server
`wss://server-signaling-963d.onrender.com` by default. The field can be
changed by hand in the Online lobby.

## Play on the internet (playit.gg tunnel)

The default public address is `lotion-deli.tun.ply.gg:60533` (the playit UDP
tunnel that points to the PC UDP port 7777).

1. Start the tunnel (it maps `lotion-deli.tun.ply.gg:60533` -> UDP 7777).
2. Start the dedicated server and give it the public address:
   `godot --headless --path . -- --server --port 7777 --signaling wss://server-signaling-963d.onrender.com --advertise lotion-deli.tun.ply.gg:60533`
   (`--advertise` is already the default; `--advertise 147.185.221.218:60533` also works.)
3. The room code then gives players `lotion-deli.tun.ply.gg:60533`.

A `register_server` message can also carry `host` and `public_port`:
`{"type":"register_server","port":7777,"host":"lotion-deli.tun.ply.gg","public_port":60533}`

## Game setup (local test)

1. Start the signaling server (above).
2. Start the Godot dedicated server and register it:
   `godot --headless --path . -- --server --port 7777 --signaling ws://127.0.0.1:8787`
3. In the game open Online:
   - Room server: type `ws://127.0.0.1:8787` (PC) or `ws://<PC-IP>:8787` (phone)
     in place of the default `wss://server-signaling-963d.onrender.com`.
   - Press `Create Room` to get a code, or type a code and press `Join`.
4. For the phone, the PC firewall must allow TCP 8787 (signaling) and UDP 7777 (game).

## Options

| Argument | Env | Default | Meaning |
|---|---|---|---|
| `--port N` | `PORT` | `8787` | Listen port |
| `--host H` | `HOST` | `0.0.0.0` | Listen address |
| `--advertise host[:port]` | `ADVERTISE_HOST` | `lotion-deli.tun.ply.gg:60533` | Public address of the Godot game server (playit / port forward). Set it to empty to use the LAN IP |

## Protocol

Client to server (JSON):

- `{"type":"create_room","port":7777}` -> `room_created` with `code`, `host`, `port`
- `{"type":"join_room","code":"DZ-482"}` -> `room_joined` with `code`, `host`, `port`, `players`
- `{"type":"leave_room"}` -> `room_left`
- `{"type":"room_list"}` -> `room_list` with open rooms
- `{"type":"register_server","port":7777,"host?":"lotion-deli.tun.ply.gg","public_port?":60533}` (Godot dedicated server)
- `{"type":"signal","to":<id>,"data":...}` -> relayed to that room member

Errors: `bad_request`, `bad_code`, `room_not_found`, `room_full`.
