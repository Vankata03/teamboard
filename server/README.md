# openboard-server

OpenBoard for a team: one program that serves the web app, the HTTP API and live updates, and keeps everything in one folder of SQLite files. The API is described in [SERVER-API.md](../docs/architecture/SERVER-API.md), and the reasons behind it in the [plan](../docs/architecture/PLAN.md) and [ADR 0005](../docs/adr/0005-server-calls-core-methods-under-an-allow-list.md).

To run it for a team with Docker, with HTTPS, backups and updates, follow [Running a team server](../docs/SELF-HOSTING.md). This page is about the program itself.

## Build

The web app is embedded when the server is built, so build it first:

```bash
cd app && pnpm install --frozen-lockfile && pnpm build && cd ..
cargo build --release -p openboard-server
```

The web app is the Cargo feature `web`, which is on by default. With `--no-default-features` the server is built without it and never looks for `app/dist`; the desktop app embeds the library that way.

With the feature on but without `app/dist`, the server still builds and the API works; a browser then gets a page that says the web app isn't in this build.

The [`Dockerfile`](../Dockerfile) at the root does both and makes the image: `docker build -t openboard-server .` there.

## Run

```bash
target/release/openboard-server
```

The server listens on `127.0.0.1:7440` and keeps its data in `./data`. While there are no accounts, each start prints a setup code in the log, unless `OPENBOARD_SETUP_CODE` sets one. Open http://localhost:7440 and enter it to create the first account, which owns the first workspace and can add more. Everybody else joins through invites.

The program speaks plain HTTP. To let others reach it, put a reverse proxy with HTTPS in front (Caddy, Traefik, nginx) that passes WebSockets on, and set:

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
| `openboard-server backup FOLDER` | Copies all databases, and the certificate if there is one, into a new or empty folder, also while the server runs |
| `openboard-server health` | Asks the running server; exits with 0 when it's well and 1 when it isn't |

The commands read the same settings, so give them the server's `OPENBOARD_DATA` and `OPENBOARD_LISTEN`.

## Data

```
data/
  server.sqlite                      accounts, workspaces, roles, grants, sessions, invites
  server.lock                        held by the server that has the folder
  workspaces/<id>/OpenBoard.sqlite   one store per workspace, the same file the desktop app uses
  workspaces/<id>/Backups/           copies from before the last 10 imports that worked
  deleted/<time>-<id>/               workspaces that an owner deleted, as they were
  certificate.pem, key.pem           only of a server in the desktop app: what its clients trust it by
```

One server at a time can have a data folder. A second one stops with an error, and the folder is free again when the first process ends, however it ends. `reset-password` and `backup` don't need the server to stop.

The server never empties `deleted`. Remove a folder there to erase the workspace for good. To bring one back, see [Restore a deleted workspace](../docs/SELF-HOSTING.md#restore-a-deleted-workspace).

Don't copy the files of a running server by hand: recent changes may be in the `-wal` file beside them. `backup` makes a copy that is a data folder itself; to restore it, stop the server and point `OPENBOARD_DATA` at the copy.

The `openboard` command works on a workspace's file with `--store`, and browsers see its changes. It checks no roles, so whoever can read the folder can read everything in it.

## Inside another program

The desktop app hosts a workspace with this crate as a library, without the web app:

```rust
let config = Config { data, public_url: "https://192.168.1.20:7443".into(), setup_code: Some(code), ..Config::default() };
let server = Server::open(&config)?;              // blocks; refused while another server has the folder
let certificate = server.certificate()?;          // made the first time, then loaded
let cert = certificate.fingerprint().to_string(); // for invite links
let listener = tokio::net::TcpListener::bind("0.0.0.0:7443").await?;
server.serve_tls(listener, &certificate, stop).await?; // until the future `stop` is ready
```

`serve` does the same without TLS. When either returns, the data folder is free and can be opened again in the same process. Only work that takes longer than the 10 seconds a stop allows, such as a large import, keeps the folder until it ends. A setup code given in `Config` isn't written to the log. `log_to` sends the log to a function of the host's; without it the log goes to standard error, and where there is none, nowhere.

## Tests

`cargo test -p openboard-server` starts servers on free ports of `127.0.0.1` with their data in temporary folders.

`node deploy/check.mjs binary target/release/openboard-server`, from the repository root, checks a built server from the outside: the web app, setup, backup, and data that outlives a restart. CI runs it on the Docker image, as `node deploy/check.mjs image <image>`.

`pnpm e2e:web` in `app/` drives a debug build with two people in real browsers; see [the app's README](../app/README.md#end-to-end-checks).
