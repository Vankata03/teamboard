# openboard-server

OpenBoard for a team: one program that serves the web app, the HTTP API and live updates, and keeps everything in one folder of SQLite files. The API is described in [SERVER-API.md](../docs/architecture/SERVER-API.md), and the reasons behind it in the [plan](../docs/architecture/PLAN.md) and [ADR 0005](../docs/adr/0005-server-calls-core-methods-under-an-allow-list.md).

To run it for a team with Docker, with HTTPS, backups and updates, follow [Running a team server](../docs/SELF-HOSTING.md). This page is about the program itself.

## Build

The web app is embedded when the server is built, so build it first:

```bash
cd app && pnpm install --frozen-lockfile && pnpm build && cd ..
cargo build --release -p openboard-server
```

Without `app/dist` the server still builds and the API works; a browser then gets a page that says the web app isn't in this build.

The [`Dockerfile`](../Dockerfile) at the root does both and makes the image: `docker build -t openboard-server .` there.

## Run

```bash
target/release/openboard-server
```

The server listens on `127.0.0.1:7440` and keeps its data in `./data`. While there are no accounts, each start prints a setup code in the log. Open http://localhost:7440 and enter it to create the first account, which owns the first workspace and can add more. Everybody else joins through invites.

The server speaks plain HTTP. To let others reach it, put a reverse proxy with HTTPS in front (Caddy, Traefik, nginx) that passes WebSockets on, and set:

```bash
OPENBOARD_PUBLIC_URL=https://board.example.com
OPENBOARD_TRUST_PROXY=1
```

Without `OPENBOARD_TRUST_PROXY=1`, everybody behind the proxy counts as one address, and wrong passwords from one person can keep the others from signing in. Set it only behind a proxy: otherwise a client can claim any address.

## Settings

All settings are environment variables.

| Variable | Default | |
| --- | --- | --- |
| `OPENBOARD_DATA` | `./data` | Folder with all of the server's data |
| `OPENBOARD_LISTEN` | `127.0.0.1:7440` | Address and port to listen on |
| `OPENBOARD_PUBLIC_URL` | `http://localhost:7440` | The address people type, without a path. Changes are accepted only from pages of this address, so opening the server under another one (`127.0.0.1` for `localhost`) lets nobody sign in |
| `OPENBOARD_TRUST_PROXY` | off | `1` takes the client's address from `X-Forwarded-For` |
| `OPENBOARD_SETUP_CODE` | random | A fixed setup code, for scripted installs |

## Commands

| Command | |
| --- | --- |
| `openboard-server` or `openboard-server serve` | Serves until Ctrl+C or SIGTERM |
| `openboard-server reset-password EMAIL` | Reads a new password from standard input and signs the user out everywhere |
| `openboard-server backup FOLDER` | Copies all databases into a new or empty folder, also while the server runs |
| `openboard-server health` | Asks the running server; exits with 0 when it's well and 1 when it isn't |

The commands read the same settings, so give them the server's `OPENBOARD_DATA` and `OPENBOARD_LISTEN`.

## Data

```
data/
  server.sqlite                      accounts, workspaces, roles, grants, sessions, invites
  workspaces/<id>/OpenBoard.sqlite   one store per workspace, the same file the desktop app uses
  workspaces/<id>/Backups/           copies from before the last 10 imports that worked
```

Don't copy the files of a running server by hand: recent changes may be in the `-wal` file beside them. `backup` makes a copy that is a data folder itself; to restore it, stop the server and point `OPENBOARD_DATA` at the copy.

The `openboard` command works on a workspace's file with `--store`, and browsers see its changes. It checks no roles, so whoever can read the folder can read everything in it.

## Tests

`cargo test -p openboard-server` starts servers on free ports of `127.0.0.1` with their data in temporary folders.

`node deploy/check.mjs binary target/release/openboard-server`, from the repository root, checks a built server from the outside: the web app, setup, backup, and data that outlives a restart. CI runs it on the Docker image, as `node deploy/check.mjs image <image>`.

`pnpm e2e:web` in `app/` drives a debug build with two people in real browsers; see [the app's README](../app/README.md#end-to-end-checks).
