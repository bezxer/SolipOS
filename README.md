# SolipOS

SolipOS turns a browser tab into the control room of your home server. Open it and you see what's running, how busy the machine is, and every app you've installed, each one a click away. Behind that sits everything you need to look after the box: containers, images, a terminal and a file manager.

It runs as a single Docker container and talks to the Docker engine on the host, so you can try it in a minute and remove it just as fast.

<img width="1440" height="809" alt="Screenshot 2026-11-24 at 9 54 26 AM" src="https://github.com/user-attachments/assets/3de8a3a6-42e2-46f1-b378-f6575d3f41ab" />

<img width="1440" height="808" alt="Screenshot 2026-11-24 at 10 00 55 AM" src="https://github.com/user-attachments/assets/da702027-edbc-4033-8f72-bb032e00c53b" />

<img width="1440" height="808" alt="Screenshot 2026-11-24 at 10 00 00 AM" src="https://github.com/user-attachments/assets/98253e1b-3039-4a2f-b6e9-b23f0d593d1c" />

## About this project

SolipOS is a personal project. I built it for myself, to make working with Docker and my own servers more convenient, and I'm sharing it in case it's useful to someone else.

It is provided **as is**, with no warranty and no promise of support. It does what I need, the way I like it; it may not fit your setup or your taste, and that's fine. Use it at your own risk, read the [Security](#security) section before you install it, and keep backups. Issues and pull requests are welcome, but I can't guarantee I'll get to them.

## What it does

- **Keeps an eye on the server.** CPU, memory, disk and Docker are on screen the moment you log in, and they update while you watch.
- **Installs apps.** Paste a link to Docker Hub or GitHub, drop in a `.zip` or `.tar.gz`, paste a compose file, or give it an image name. SolipOS works out the rest and shows you what you're about to install first.
- **Updates them.** It checks registries for newer images and marks what's out of date. One click pulls the new image and recreates the container with the same ports, volumes, variables and networks. If the new container fails to start, the old one comes back.
- **Manages containers.** Start, stop, restart, read the logs, open a shell inside. Compose projects are grouped together, so a five-container stack stays one thing.
- **Lets you change any container.** Ports, folders, variables, network, devices, capabilities and limits, all in one window, without hand-writing a `docker run` line.
- **Runs your whole home lab from one place.** Put a small agent on your other servers, PCs and laptops, on Linux, macOS or Windows, and switch between them in a click: their Docker, terminal and files work exactly like the main server's, and apps move from one machine to another with their data.
- **Takes over what you already run.** Containers and compose stacks started outside SolipOS can be added to your apps in a couple of clicks, without restarting anything.
- **Gives you a terminal** on the host itself or inside any container, right in the browser.
- **Handles files.** Browse the whole disk, edit text files, and upload by dragging files or entire folders in, or by pasting from the clipboard. Files inside a container can be browsed, edited, uploaded and downloaded the same way, even when the container has no shell or is stopped.
- **Frees up the GPU.** See which process, container and app holds the video memory, and make it let go: ask services like Ollama, ComfyUI or llama.cpp to unload their models, or restart the one that won't.

## Getting started

```
git clone https://github.com/bezxer/SolipOS.git solipos
cd solipos
docker compose up -d --build
```

Open `http://<server-ip>:7745`. On the first visit you'll be asked to create a username and password. Do this straight away: until an account exists, anyone on your network can create one.

The password is stored only as a scrypt hash in `DATA_DIR/users.json`. You can change your username or password later under Settings → Account.

## Installing apps

Click **Install** and choose how to bring the app in.

**From a link.** Paste any of these and press **Check**:

- a Docker Hub page, such as `https://hub.docker.com/r/linuxserver/jellyfin`
- a GitHub repository, or a folder inside it, that has a compose file or a `Dockerfile`
- a direct link to a `compose.yml` or to an archive
- just an image: `nginx:alpine`, `ghcr.io/…`, `lscr.io/…`, `quay.io/…`

Before anything is downloaded, you get a card with the app's description, version, stars and downloads, licence, last update and a link to its page, plus the README. Below it are the services with their ports, supported architectures and image size, read straight from the registry without pulling the image.

SolipOS also points out anything worth a second look: access to the Docker socket, privileged mode, host networking, system folders mounted inside, extra capabilities, devices, images with no build for your server's architecture, and compose files that need other files next to them. For an image or a plain compose file you can edit the compose right there before installing. A GitHub repository is downloaded as a whole, so its build files and configs come along.

**From an archive** (`.zip`, `.tar`, `.tar.gz`, `.tgz`). SolipOS looks inside and decides what to do:

- If there's a `docker-compose.yml` or `compose.yml`, it runs `docker compose up -d --build`. Any `*.tar` images next to it (or in an `images/` folder) are loaded first, so apps can be installed with no internet access.
- If there's a `Dockerfile`, it builds the image and starts a container with the ports, volumes and variables you set.
- If the archive is an image saved with `docker save`, it loads and starts it.

A single wrapper folder inside the archive is skipped automatically.

**From a compose file.** Paste the YAML and give the app a name.

**From an image.** Fill in the image, ports, volumes and variables, the same things you'd pass to `docker run`.

To update an app from a newer archive, use **Update from archive** in its menu. New files are copied over the old ones, everything else (like a `./data` folder) stays put, and the app is rebuilt or restarted. Compose apps can also be edited in place: change the YAML and press **Apply**.

Apps live in `APPS_DIR` (`/opt/solipos/apps/<name>` by default). The folder is mounted at the same path on the host and in the container, so relative volumes like `./data` in compose files point where you expect.

## Changing a container

Open **Container settings** from a tile's menu, an app's row, or the details panel in Containers. Everything is split into tabs:

- **General**: image, name, restart policy, command. Entrypoint, hostname and user hide under Advanced.
- **Ports**: server port on the left, container port on the right. Ports the image exposes show up as one-click suggestions, and a port that another container already uses is flagged as you type.
- **Storage**: a folder on the server or a Docker volume, mapped to a path inside the container. The folder button opens a picker, so you don't have to remember paths. Volumes the image declares are suggested too.
- **Variables**: key and value pairs. Anything that looks like a password stays hidden until you ask. Paste a whole `.env` at once, add `TZ`, `PUID` or `PGID` in one click, or override a value the image sets.
- **Network**: bridge, host, none, or any of your own networks.
- **Devices**: pass through a GPU, a USB or Zigbee stick, `/dev/net/tun` for VPNs, or anything else, and switch on only the capabilities the app actually needs.
- **Resources**: memory and CPU limits.

When you press **Apply**, SolipOS works out the best way to make the change. For an app it manages through compose, it edits that service in the compose file, keeping your comments and `${VARIABLES}`, and brings the stack up again. For any other container, it recreates the container with the new settings and keeps your data, and if the new one fails to start, the old one comes back.

**New container** opens the same window empty, and **Compose** shows the current settings as a ready-made compose service you can copy.

## Bringing existing containers in

Anything you started before SolipOS, by hand or with your own compose files, shows up on the start screen, but it isn't an app yet. Click **Add existing** in Apps, tick what you want, and it becomes a regular app with logs, updates, settings and a tile you can customise. Nothing is restarted.

- **A compose stack** is copied into `APPS_DIR` with its `.env`, and relative paths are rewritten so they keep pointing at your original folders. From then on SolipOS runs the stack from its own copy.
- **A stack without a readable compose file**, or a single container, is added as a group of containers and managed directly.

To undo it, choose **Remove from apps**. The containers keep running, and SolipOS simply stops managing them.

## Machines

SolipOS can manage more than the server it runs on. Every other machine gets the SolipOS agent, a single file with no dependencies.

**Install the agent.** Open **Machines → Install agent** and copy the command for your system:

- Linux and macOS: `curl -fsSL http://<server>:7745/agent/install.sh | sh`
- Windows, in PowerShell as administrator: `irm http://<server>:7745/agent/install.ps1 | iex`

You can also download the file for your platform from the same dialog and run it. The agent installs itself as a service (systemd on Linux, a launch agent on macOS, a startup task on Windows) and prints a six-digit pairing code. If you lose the code, run `solipos-agent code` on that machine.

**Connect it.** In **Machines**, press **Find**. Agents on your local network show up on their own. For a machine behind a VPN, use **By address**. Enter the code and the machine joins. The code only lives for 15 minutes, stops working after five wrong tries, and is tied to the agent's certificate, so it can't be replayed elsewhere. After that, all traffic goes over TLS with a pinned certificate and a per-server token.

**Work with it.** The row of machines above the start screen switches everything at once: widgets, apps, containers, images, files and container settings all follow the selected machine. Terminals stay tied to the machine they were opened on, so you can keep a shell open on the NAS while you look at the laptop. If a machine has no Docker, SolipOS offers to install it: the official script on Linux, Colima through Homebrew on macOS, Docker Desktop through winget on Windows.

**Move apps between machines.** From an app's menu, choose **Move to another machine**. SolipOS stops the app, copies its folder, any outside folders it uses and its Docker volumes to the target, starts it there, and removes it from the old machine. **Copy** does the same but leaves the original running. If anything goes wrong on the way, the target is cleaned up and the app is started again where it was.

**Update or remove the agent.** When SolipOS has a newer agent than a machine runs, the machine's row says so and shows an update button; the new file is sent over the existing TLS link, checked by SHA-256 and swapped in place, and the agent restarts. **Remove agent from machine** in the row's menu uninstalls the service from that machine and disconnects it; containers on it keep running. On the machine itself, running the agent file again opens a small menu: it updates an older installed agent automatically and offers to show the pairing code, reinstall or remove the agent (with or without its settings). `solipos-agent remove` does the same from a script.

**If Find shows nothing.** Find broadcasts on UDP 7746 and also sweeps every /24 network the server is on, so a machine on the same LAN should appear even when broadcasts are blocked. If it still doesn't, check that the machine's firewall allows TCP 7747 and use **By address**. Agents older than 0.5.0 on Windows have to be updated once by hand: run the new `solipos-agent-windows-amd64.exe` and it replaces the installed one.

The agent listens on TCP 7747 and answers discovery on UDP 7746. The SolipOS container runs with host networking so it can hear agents on your LAN.

## Storage and backups

The **Storage and backups** window has three tabs.

**Storage.** Connect a NAS over NFS or SMB (Windows shares, Synology, TrueNAS, QNAP and the like), or point SolipOS at a folder that is already mounted on the server. SolipOS mounts it, shows how much space is free and keeps checking it. Press **Test** before saving to see whether the address, folder and password work. Optionally the same share becomes a Docker volume (named `nas` by default) on the machines you pick, so containers on any of them can use the same files.

The share shows up in **Files**: the button left of the path switches between the current machine and your storages. Right-click files or folders and choose **Copy to…** or **Move to…** to send them to another machine, to the NAS, or from the NAS anywhere else.

**Backups.** A backup job lists exactly what goes in. For each machine you tick apps and add folders; next to every app you see what that means: its folder, each Docker volume, each outside folder it uses. You can also include SolipOS's own settings (users, machines, monitoring, storage). Pick where the copies go (a NAS or the SolipOS server), when (by hand, every few hours, daily or weekly at a set time) and how many to keep. Apps are stopped while they are copied, so databases stay consistent, and started again right after. A failed backup sends a notification through the same channels as monitoring alerts.

**Restore.** Every copy found on every connected storage is listed by app, folder or settings, newest first, with its date, size and contents. Restoring shows what will be replaced, lets you pick the machine (so a backup can bring an app back onto a new machine), and then puts back the app folder, its volumes and folders and starts it. Folders can be restored to their old place or another one. Copies are plain `.tgz` files with a `manifest.json` in `SolipOS backups/<machine>/<item>/<date>/`, so a fresh SolipOS that connects the same NAS sees them right away, and they can also be unpacked by hand.

## Safe updates

Every update — one container, a stack, an app or **Update all** — runs the same way. SolipOS pulls the new image first, while the old version keeps running. Only if something actually changed does it stop the app, take a snapshot of its volumes and folders (folders over 4 GB are skipped and listed in the log), start the new version and watch it for a minute: the containers must keep running, not restart, and pass their health checks.

- If it comes up, the snapshot is deleted.
- If it doesn't, SolipOS puts the previous image back, restores the data from the snapshot, starts the old version and tells you the update failed (and notifies you, if notifications are set up). The snapshot stays so you can look at it or delete it.

**Settings → Updates** turns snapshots and automatic rollback on or off and sets how long to watch (30 s to 5 min). With rollback off, a failed update leaves the new version in place and keeps the snapshot; **Restore** in the update history brings the old version and data back. The history is also in **Containers → ⋯ → Update history**, and the snapshots appear in **Storage → Restore**.

## When a machine dies

If a machine goes offline, its row in **Machines** shows how long it has been gone and a **Bring up elsewhere** button. Pick the apps (each comes from its latest backup) and the machine to run them on, and SolipOS restores them there. When the dead machine comes back, its copies usually start too; SolipOS notices, notifies you, and offers to stop them there or keep both.

## VPN

The **VPN** window shows every WireGuard and OpenVPN server on your Linux machines, VPN containers (wg-easy, linuxserver/wireguard, OpenVPN images and the like) and Tailscale.

- **WireGuard.** Set the public address once (your domain or public IP), then **Device** creates a client: name, all traffic or home network only, and you get a QR code for the phone app and a `.conf` file. The key pair is made on the server, the peer is added to `/etc/wireguard/wgN.conf` and applied without dropping other connections; the client config is kept in `/etc/wireguard/clients/` so you can show the QR again later. Client configs made earlier by other scripts (in `/etc/wireguard`, `/root` or home folders) are recognised and shown as devices of their tunnel, with their QR; the pencil renames a device. Deleting a device removes its peer.
- **OpenVPN.** Works with servers set up by easy-rsa (including the popular openvpn-install scripts). **Device** issues a client certificate and gives you a ready `.ovpn` file; **Revoke** revokes it and updates the CRL (adding `crl-verify` to the server config if it was missing).
- **No VPN yet?** **Create WireGuard** installs wireguard-tools if needed, creates `wg0` with NAT and IP forwarding, and starts it. Forward the UDP port on your router to that machine.

VPN management needs agent 0.6.0 or newer on remote machines.

## Docker cleanup

Images that get rebuilt or updated again and again leave old copies behind, and they add up fast. **Images** shows which containers use each image (or that none does) and how much space can be freed on the current machine. **Clean up** lists everything, grouped:

- **Unused images** — not used by any container, running or stopped. Selected by default, except old images kept so an update can be rolled back.
- **Build cache** — selected by default.
- **Stopped containers** and **volumes without containers** — not selected; a volume may hold an app's data, so SolipOS asks again before deleting volumes.

The Docker card on the desktop shows how much can be freed once it passes 5 GB. In **Settings → Docker cleanup** you can get a notification when there is more than 20/50/100 GB to free, and turn on a weekly automatic cleanup of untagged images and build cache (optionally also unused images older than two weeks). Automatic cleanup never touches containers or volumes.

## Monitoring

The **Monitoring** window watches every connected machine, not only the server. Each agent measures its own machine once a second and streams the numbers to SolipOS, which keeps the history: an hour at one-second detail, two weeks at one-minute detail and a year at one-hour detail. History survives restarts.

**What it measures.** Processor load, iowait and per-core usage and frequency; memory, swap, OOM kills and memory pressure; disk throughput, operations, latency, busy time and free space; network traffic, packets, errors, TCP retransmits and the connection table; temperatures, fans, voltages and power from every sensor the kernel exposes, including CPU package power; NVIDIA GPUs through `nvidia-smi`; disk health through `smartctl` (reallocated, pending and CRC errors, wear, media errors and how fast they grow); mdadm arrays, ZFS pools and btrfs errors; systemd services; processes grouped by program; and Docker containers. Linux gets all of it. macOS and Windows get the core set plus whatever sensors the system reports.

**Reading it.** **All machines** shows each machine as a card with its load, memory, hottest sensor and traffic. Pick a machine and the overview lists every reading with its history next to it, a bar that shows where the warning and critical levels are, and the level in words. Readings that measure work, such as CPU load or link usage, turn blue when they are high instead of red, because being busy is not a fault. Click a reading to jump to its chart. Charts share a crosshair, zoom when you drag across them, reset on double-click, hide a series when you click its name and export to CSV.

**Alerts.** Every reading with an alarm turns into an alert when it stays past its level for a few seconds, and clears after it has been back to normal for a while. A machine that stops reporting raises an alert too. Alerts can be silenced for an hour, a day or a week, one by one or for a whole machine, and everything lands in a journal. Thresholds can be changed in **Settings**, and you can add your own rules on any measured value.

**Notifications.** Telegram, Discord, Slack, Mattermost, Rocket.Chat, Microsoft Teams, Matrix, ntfy, Gotify, Pushover, Signal, Zulip, e-mail and a signed webhook. Each channel can take everything or only critical alerts. You can set quiet hours, reminders for alerts that don't go away, and the message language.

**Anomalies.** Each series learns its normal behaviour over the first five minutes and then reports charts that move in ways they usually don't.

**Performance.** Each machine has a hardware passport (processor, instruction sets, caches, memory modules and channels, GPUs, disks, network) with theoretical limits where they can be worked out, and a benchmark you start with one button: compression, floating point and hashing on one and all cores, memory bandwidth, the disk that holds app data, network speed to SolipOS and, if `clpeak` is installed, GPUs. The test stops by itself if the processor or GPU gets too hot. Results turn into two scores, compute and storage, where 1000 is two virtual Xeon 2.1 GHz cores with a SATA SSD, plus the weakest part of the machine and an estimate of what it can run: which AI models fit and how fast they would answer, NVENC streams, light services, file sharing speed. **All machines → Compare** puts every machine side by side.

A **Help** page in the window explains levels, alerts, rules, anomalies and the scores.

**Prometheus.** Turn it on in **Settings → Export** and scrape `http://<server>:7745/metrics` with the bearer token shown there.

In the Docker setup, SolipOS runs host tools such as `smartctl`, `nvidia-smi`, `zpool` and `systemctl` inside the host's namespaces, so whatever the host has installed is used. `smartctl` is also bundled in the image.

## Containers and updates

Your apps, compose stacks and any container you can open in a browser show up on the start screen. A container counts as openable if it publishes a port or runs with `network_mode: host`. For host-network containers, the port is taken from the image's `EXPOSE`, or you can set it yourself under the tile's menu → Customize → Main port.

Want to see everything, including stopped containers and ones without ports? Turn on Settings → Desk → All containers.

Image updates are checked when SolipOS starts and every six hours after that. Images built locally have nothing to compare against, so they're skipped. SolipOS won't update its own container, since that would stop it halfway through. To update SolipOS itself, run `git pull && docker compose up -d --build` in its folder. The image is built locally, so `docker compose pull` alone won't fetch a new version.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `7745` | Port the panel listens on |
| `FILES_ROOT` | `/` | Root folder for the file manager |
| `USE_NSENTER` | `0` | `1` opens the terminal on the host (needs `pid: host` and `privileged`) |
| `APPS_DIR` | `./apps` | Where installed apps are kept |
| `DATA_DIR` | `./data` | Settings, account, wallpapers and icons |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Path to the Docker socket |
| `ADMIN_USER`, `PASSWORD` | — | Optional. Log in with these instead of creating an account on first visit |

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Alt+1 … Alt+5 | Open a section; press again to minimise it |
| Alt+D | Show the start screen |
| Ctrl+K or / | Search |
| Ctrl+S | Save in the editor |

## Project layout

```
server.js            entry point: Express, routes, WebSocket
src/
  config.js          environment, paths, Docker client
  util.js            errors, cookies, JSON files
  auth.js            login, first-run setup, sessions, account
  totp.js            two-step sign-in codes
  settings.js        settings, wallpapers, icons
  appicon.js         app icons fetched from the apps' own pages
  system.js          CPU, memory, disk, Docker
  docker.js          shared Docker helpers
  recreate.js        replacing a container safely, with rollback
  updates.js         image update checks
  safeupdate.js      updates with snapshots, health watch and rollback
  cleanup.js         Docker cleanup and its schedule
  spec.js            container settings model, compose service reading and writing
  editor.js          container settings and creation API
  remote.js          install from a link: Docker Hub, GitHub, registries, preview
  containers.js      containers, stacks, images
  apps.js            app install, adopting existing containers and stacks
  files.js           file manager
  ctfs.js            files inside containers
  jobs.js            background jobs with live logs
  terminal.js        host and container terminals
  nodes.js           machines: discovery, pairing, per-machine Docker and requests
  cluster.js         machines API and agent downloads
  move.js            moving and copying apps between machines
  storage.js         NAS connections, shared volumes, copying files between places
  backup.js          backup jobs, schedule, restore
  recover.js         bringing apps up elsewhere when a machine dies
  vpn.js             WireGuard and OpenVPN servers and devices
  gpu.js             who holds the GPU and how to free it
  monitor/           monitoring: collectors, history, alerts, notifications, anomalies
agent/               the SolipOS agent, written in Go
public/
  index.html
  css/               styles
  js/
    i18n.js          Ukrainian, Russian and English texts
    core.js          helpers, API, dialogs, theme
    wm.js            windows, dock, search
    ctx.js           right-click menus
    apps.js … tools.js   section windows
    ctedit.js        container settings and adding existing containers
    nodes.js         machines, pairing and moving apps
    mchart.js        charts and sparklines
    monitor.js       monitoring window
    monitor-pages.js alerts and monitoring settings
    monitor-power.js performance, comparison and help
    gpuwin.js        GPU users and freeing video memory
    images.js        images and Docker cleanup
    ops.js           update history and safe update settings
    ops-i18n.js      update texts
    vpn.js           VPN window
    storagewin.js    storage, backups and restore
    st-i18n.js       storage and backup texts
    mon-i18n.js      monitoring texts, shared with the server
    desk.js          start screen
    install.js       app installation and link preview
    settings.js      settings
    boot.js          login and startup
```

## Security

SolipOS has full root access to your server: it controls Docker, reads and writes any file, and opens a root shell. Keep it on your local network, behind a VPN, or behind a reverse proxy with HTTPS. Don't expose port 7745 to the internet.

**Two-step sign-in.** In **Settings → Account** turn on two-step sign-in, scan the QR code with any authenticator app (Google Authenticator, Aegis, 1Password, Bitwarden) and enter a code. SolipOS shows ten one-time recovery codes: keep them somewhere safe, each works once if you lose the phone. Turning it on signs out every other session. Turning it off needs your password and a current code.

## Authors

- [bezxer](https://github.com/bezxer): idea, design, testing, and the reason it exists.
- Claude (Anthropic): wrote much of the code together with bezxer.
