# Running a team server

The OpenBoard team server is one program that serves the web app, its API and live updates, and keeps everything in one folder. This guide is for the person who runs it: how to start it with Docker, let people in, back it up and update it.

You need a computer that stays on, with [Docker](https://docs.docker.com/engine/install/) and its Compose plugin. The image runs on 64-bit Intel and AMD processors (amd64) and on 64-bit ARM (arm64). To let people reach it over the internet you also need a domain name that points to that computer, and its ports 80 and 443 open.

To look around first without a domain, go to [Try it on a local network](#try-it-on-a-local-network).

## Start it

The [`deploy`](../deploy) folder has an example with two containers: the server, and [Caddy](https://caddyserver.com), which receives the visitors and takes care of HTTPS.

1. Copy `compose.yaml` and `Caddyfile` from `deploy` into a folder on the server.
2. In the same folder, make a file named `.env` with your domain:

   ```
   OPENBOARD_DOMAIN=board.example.com
   ```

3. Start both containers:

   ```bash
   docker compose up -d
   ```

Caddy asks for a certificate the first time, which can take a minute. It needs the domain to point to this computer already.

The image is published with each release from the first one that includes the server. To run a build of your own instead, for example before that release, build it from a copy of the repository and name it in `.env`:

```bash
docker build -t openboard-server .
```

```
OPENBOARD_IMAGE=openboard-server
```

### Set it up

While the server has no accounts, it prints a setup code in its log each time it starts, unless you chose one with `OPENBOARD_SETUP_CODE`:

```bash
docker compose logs openboard
```

```
openboard-server: No accounts yet. Open https://board.example.com and set the server up with this code: …
```

Open the address and enter the code with your name, email, a password of at least 10 characters, and a name for the first workspace. The handle is optional: it's the short name History keeps for your changes, made from your name when you leave it out, and it can't be changed later. The code keeps a stranger who finds the server first from taking it over. It changes at each start, so use the newest one in the log, and it stops working once there is an account.

That first account is the server's administrator, who can add more workspaces (**New workspace…** in the menu at the top left), and the owner of the first workspace.

## Invite people

Everybody else joins through an invite, which an owner or an admin of a workspace makes: open the menu with the workspace's name at the top left, choose **Members…**, pick a role and how long the link works, and press **Create link**. An invite is a link like `https://board.example.com/#/join/…`. The server sends no email, so copy the link and pass it on yourself. Whoever opens it makes an account, or signs in to the one they have, and is then in the workspace.

A link is shown once, when it's made. It works for one person, and for 7 days unless you choose 1, 14 or 30. Treat it like a password until it's used. The same dialog lists the invites nobody has used yet; **Revoke** makes a link stop working.

The invite decides the person's role in the workspace:

| Role | May |
| --- | --- |
| Viewer | Read the projects |
| Member | Also create and change projects and work items |
| Admin | Also delete projects, invite people, manage members and viewers, export the whole workspace and import into it |
| Owner | Also make, change and remove admins and owners |

An owner or admin can also narrow what one member or viewer may do in a single project. **Projects** beside the person's role in the Members dialog opens the list: **Can view** lets a member only read the project, and **No access** hides it.

## HTTPS and proxies

The server itself speaks plain HTTP, so on the internet it needs a reverse proxy in front that adds HTTPS. Without HTTPS, passwords and everything else can be read on the way. In the example, Caddy gets the certificate and renews it, and the server's own port isn't published, so nobody can go around Caddy.

You can use another proxy, such as nginx or Traefik. It has to do five things:

- **Pass WebSockets on.** The app gets its live updates through one, at `/api/v1/workspaces/…/events`. Caddy and Traefik do this by themselves; nginx needs the `Upgrade` and `Connection` headers set. The server sends something every 30 seconds, so a timeout for silent connections must be longer than that.
- **Add the visitor's address to `X-Forwarded-For`**, as the last entry or the only one. The server needs it to count failed sign-ins for each address.
- **Serve the app at the root of its domain.** An address with a path, like `https://example.com/board`, doesn't work.
- **Keep its own passwords to itself.** If the proxy asks visitors for a password (basic authentication), it must remove the `Authorization` header before it passes a request on. The server takes that header for a desktop app's sign-in, and wouldn't look at the browser's cookie.
- **Let large requests through** if you import large files. The server takes imports of up to 256 MiB; nginx stops at 1 MB unless `client_max_body_size` is set.

This is an nginx `location` that does all of it, for a server on the same computer:

```nginx
location / {
    proxy_pass http://127.0.0.1:7440;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 256m;
}
```

Then set two things on the server: `OPENBOARD_PUBLIC_URL` to the address people type, with `https://`, and `OPENBOARD_TRUST_PROXY` to `1`.

`OPENBOARD_TRUST_PROXY=1` makes the server believe the last entry of `X-Forwarded-For`, which is the one the nearest proxy wrote. Two rules follow:

- Set it only when every request comes through the proxy. If the server's port can also be reached directly, anybody can write any address there and avoid the limits on guessing passwords. With the proxy on the same computer, publish the port as `127.0.0.1:7440:7440`, not `7440:7440`.
- Leave it off without a proxy. With a proxy and without this setting, everybody counts as one address, and one person's failed sign-ins can lock the others out for up to 15 minutes.

If Caddy itself stands behind another proxy or a content delivery network, the address it sees is that proxy's, and everybody who comes through it shares one count. To fix that, tell Caddy which proxies to trust with its [`trusted_proxies`](https://caddyserver.com/docs/caddyfile/options#trusted-proxies) option together with `trusted_proxies_strict`, without which a visitor could still make an address up. Then have it send only the visitor's address on, by adding `header_up X-Forwarded-For {client_ip}` inside `reverse_proxy`.

## Settings

The settings are environment variables. In Compose they go under `environment` of the `openboard` service; run `docker compose up -d` after a change.

| Variable | In the image | |
| --- | --- | --- |
| `OPENBOARD_PUBLIC_URL` | `http://localhost:7440` | The address people open, without a path. The server accepts changes only from pages of this address, so nobody can sign in through another one |
| `OPENBOARD_TRUST_PROXY` | off | `1` takes the visitor's address from `X-Forwarded-For`. See above for when |
| `OPENBOARD_SETUP_CODE` | random | A setup code of your own, for scripted installs. Make it long and random |
| `OPENBOARD_DATA` | `/data` | The folder with all of the server's data |
| `OPENBOARD_LISTEN` | `0.0.0.0:7440` | The address and port the server listens on inside the container |

The container runs as user 65532, not as root. A new Docker volume at `/data` gets the right owner by itself. If you mount a folder of the computer there instead, give it to that user first: `sudo chown 65532:65532 the-folder`.

## Back up

All data is in the `openboard-data` volume: the accounts, and one database for each workspace. Don't copy those files while the server runs, because recent changes may still be in a second file beside them. The server makes a safe copy itself, and people can keep working meanwhile:

```bash
name=$(date +%Y-%m-%d-%H%M)
docker compose exec -T openboard openboard-server backup "/data/backups/$name"
docker compose cp "openboard:/data/backups/$name" "./$name"
```

The first command after `name` makes the copy inside the volume, in a folder that must be new or empty. The second brings it out of the container. Then move it to another computer: a backup on the same disk is lost with the disk. It holds everybody's work, their email addresses and their password hashes, so keep it private.

The copies inside the volume stay there until you delete them. The image has no shell, so use another one for that:

```bash
docker run --rm -v openboard-data:/data busybox rm -r "/data/backups/$name"
```

`deploy/compose.yaml`, `Caddyfile` and `.env` aren't part of the backup. Keep a copy of them too.

An owner or admin can also export a workspace as a JSON file, in Settings › Data. That is good for moving work elsewhere, but it has no accounts, roles or invites, so it doesn't replace a backup.

## Restore

**This replaces everything on the server with what is in the backup.** Make a backup of the current state first if there is anything in it you may want.

With the backup in the folder `2026-12-01-0300`, beside `compose.yaml`:

```bash
docker compose stop openboard
docker run --rm -v openboard-data:/data -v "$PWD/2026-12-01-0300:/backup:ro" busybox sh -c '
  test -f /backup/server.sqlite || { echo "There is no backup in that folder."; exit 1; }
  rm -rf /data/server.sqlite* /data/workspaces
  cp -R /backup/. /data/
  chown -R 65532:65532 /data
'
docker compose start openboard
```

On a new computer, run `docker compose create` first, which makes the volume, and then the commands above. Finish with `docker compose up -d`.

Sessions, invites and passwords are as they were when the backup was made. A person who was removed since then is a member again, so check the members after restoring an old backup.

## Restore a deleted workspace

When an owner deletes a workspace, it's gone for everybody at once, but the server keeps its files in `/data/deleted`, in a folder named after the time and the workspace's id. The log has the folder's name too. They stay until you remove them:

```bash
docker run --rm -v openboard-data:/data busybox ls /data/deleted
docker run --rm -v openboard-data:/data busybox rm -r "/data/deleted/the-folder"
```

To bring a workspace back, make a new one in the app (**New workspace…**), which gets an empty file under `/data/workspaces`. Its folder is the newest one there. Then put the kept file in its place while the server is stopped:

```bash
docker compose stop openboard
docker run --rm -v openboard-data:/data busybox sh -c '
  rm -f /data/workspaces/the-new-id/OpenBoard.sqlite*
  cp /data/deleted/the-folder/OpenBoard.sqlite* /data/workspaces/the-new-id/
  chown -R 65532:65532 /data/workspaces/the-new-id
'
docker compose start openboard
```

The projects and their history are back. The members aren't, so invite them again.

## Update

Make a backup first. A new version may change the databases, and an older version may not be able to open them afterwards; going back then means restoring that backup.

```bash
docker compose pull
docker compose up -d
```

The data stays in its volume. People who have the app open lose the connection for a few seconds.

The example follows `latest`, the newest release. To decide yourself when a new version comes, name one in `.env`, and change it when you want to update:

```
OPENBOARD_IMAGE=ghcr.io/vankata03/teamboard-server:0.2.0
```

If you built the image yourself, build it again from the newer source in place of `docker compose pull`.

## Reset a password

The server sends no email, so somebody who forgot their password needs you:

```bash
docker compose exec openboard openboard-server reset-password ana@example.com
```

Type the new password, at least 10 characters, and press Enter. It shows on the screen as you type. The person is signed out everywhere and can sign in with it, then choose one of their own in Settings › Account.

## Try it on a local network

One container is enough to try the server, or to use it in a network where you trust everybody. Put the computer's own address in place of `192.168.1.20`:

```bash
docker run -d --name openboard -p 7440:7440 -v openboard-data:/data \
  -e OPENBOARD_PUBLIC_URL=http://192.168.1.20:7440 \
  ghcr.io/vankata03/teamboard-server:latest
docker logs openboard
```

Open `http://192.168.1.20:7440` on any device in the network and enter the setup code from the log. Everybody must use exactly the address in `OPENBOARD_PUBLIC_URL`, on the server's own computer too: with `localhost` instead, the page opens but signing in is refused. To try it on one computer only, leave `OPENBOARD_PUBLIC_URL` out, publish the port as `127.0.0.1:7440:7440`, and open `http://localhost:7440`.

This is plain HTTP, so anybody who can watch the network can read passwords and work items. Don't open this port to the internet.

To move on to the Compose example later, remove the container with `docker rm -f openboard`. Its volume has the same name as the one in the example, so your data comes along. Compose may warn that it didn't make the volume itself; it uses it anyway.

## When something is wrong

| What you see | What to check |
| --- | --- |
| "This server only takes changes from its own address" | People opened another address than `OPENBOARD_PUBLIC_URL`, or it says `http` where they use `https` |
| "Not connected to the server. Trying again…" stays at the bottom, though the app works, and changes by others show only after reloading | The proxy doesn't pass WebSockets on |
| "Too many attempts", for people who did nothing wrong | `OPENBOARD_TRUST_PROXY` isn't `1` behind a proxy, so all share one count |
| The container restarts, and the log says it can't use the data folder or open a file in it | The mounted folder doesn't belong to user 65532 |
| "Another OpenBoard server is running on the data folder" | Two containers or programs use the same data. Stop one of them |
| No certificate | `docker compose logs caddy` says why. The domain must point here, and ports 80 and 443 must be open |

`docker compose ps` shows whether the server is `healthy`, and `docker compose logs openboard` shows its log.
