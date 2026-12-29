# Running Crewharbor on a server

Set it up once from a laptop, then use it from your phone. Pick a path:

| You want | Use | What it takes |
|----------|-----|---------------|
| An https address that works on your phone, without a domain or a server of your own | [Path 1: AWS](#path-1-aws) | An AWS account, about 40 minutes, most of it waiting |
| To use a server you already have, or rent one anywhere | [Path 2: any server](#path-2-any-server-one-command) | One command, 5 to 15 minutes |
| To see or do every step yourself | [By hand](#by-hand-every-step) | An hour |

Everything runs on one machine: Postgres, Docker for the workspace containers, and Crewharbor itself
(one Node process that serves both the API and the web app). That is enough for one person or a small team.

Phone notifications and sign-in over the internet need https. Path 1 gives you that. On path 2, add
a domain or Tailscale.

## Path 1: AWS

> **Not yet deployed to a real AWS account.** The template passes `cfn-lint`, and its start-up script ran
> from start to finish on a local virtual server with a stand-in for the AWS API. The AWS parts
> themselves (CloudFront, load balancer, permissions) are untested. This note goes away after the first real deployment.
>
> There is no `v0.1.0` release yet, which is what the template installs by default. Until there is one, set
> `CrewharborVersion` to the full id of a commit on `main`.

[`deploy/aws/crewharbor.yaml`](../deploy/aws/crewharbor.yaml) is a CloudFormation template. It creates a
small network, one Ubuntu server that installs Crewharbor by itself, an encrypted data volume, and an
address like `https://d111111abcdef8.cloudfront.net`. The server accepts no connections from the internet:
CloudFront reaches it through a private connection inside your account. There is no SSH.

### Create it

**In the browser**

1. Download [`crewharbor.yaml`](https://raw.githubusercontent.com/Ah-kill/crewharbor/main/deploy/aws/crewharbor.yaml).
2. Open the [CloudFormation console](https://console.aws.amazon.com/cloudformation/home#/stacks/create/template),
   check the region at the top right, choose *Upload a template file* and select it.
3. Enter a stack name such as `crewharbor`, your email address and your organization's name. Pick the server size
   ([below](#size-and-cost)). Leave the rest.
4. On the last page, tick the box that allows IAM resources (the server's own role) and submit.

**Or in AWS CloudShell** (the `>_` icon in the AWS console; nothing to install):

```bash
curl -fsSLO https://raw.githubusercontent.com/Ah-kill/crewharbor/main/deploy/aws/crewharbor.yaml
aws cloudformation deploy --template-file crewharbor.yaml --stack-name crewharbor \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides AdminEmail=you@example.com OrganizationName="Acme Agency" InstanceType=t3.large
```

Expect 30 to 40 minutes. AWS says the private connection alone can take
[up to 15](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html).

### First sign-in

1. The stack's *Outputs* tab shows `Url`. That is the address for you and your team.
2. Get the generated password: run `AdminPasswordCommand` from the outputs in CloudShell, or open *Systems
   Manager* → *Parameter Store* → `/crewharbor/<stack>/initial-admin-password` → *Show decrypted value*.
3. Sign in, open **Account**, change the password and **set up two-step login right away**. Anyone who learns the
   address can see the sign-in page, and the app does not force two-step login on anyone, so ask your team to do the same.
4. Delete the stored password: `aws ssm delete-parameter --name /crewharbor/<stack>/initial-admin-password`
5. On your phone, open the address and use **Add to Home Screen**.

Each project then links its own AWS account in the app, see
[Letting it work in your projects' AWS accounts](#letting-it-work-in-your-projects-aws-accounts).

### Size and cost

What the server costs is set by how many workspaces are busy at the same time, not by how many projects
you have. Each workspace container may use up to 2 CPUs and 4 GB, and stops by itself after two hours without use.

| | One person, several projects | 2 to 3 people (default) |
|---|---|---|
| Server | `t3.large`: 2 vCPU, 8 GB, $60.74 | `t3.xlarge`: 4 vCPU, 16 GB, $121.47 |
| Comfortable with | 1 or 2 busy workspaces | 3 or 4 busy workspaces |
| Disks (100 GB data, 40 GB system) | $11.20 | $11.20 |
| Internal load balancer | $16.43 | $16.43 |
| Public IPv4 address (for outgoing traffic) | $3.65 | $3.65 |
| CloudFront | $0 within the free 1 TB and 10 million requests a month | $0 |
| **Per month, always on** | **about $92** | **about $153** |

US East (N. Virginia), on demand, 730 hours, without tax, looked up in December 2026:
[EC2](https://aws.amazon.com/ec2/pricing/on-demand/), [EBS](https://aws.amazon.com/ebs/pricing/),
[load balancer](https://aws.amazon.com/elasticloadbalancing/pricing/) (plus a few cents for traffic),
[IPv4](https://aws.amazon.com/vpc/pricing/), [CloudFront](https://aws.amazon.com/cloudfront/pricing/).
Other regions cost more or less: check the [AWS calculator](https://calculator.aws/). Claude usage is billed separately by Anthropic.

- `t4g.large` (arm64) saves another $12: about $80 a month. Workspaces are then arm64 Linux, which some of
  your projects' tools may not support.
- New AWS accounts on the free plan can only start
  [certain types](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-free-tier-usage.html). `m7i-flex.large` is the one
  here that is on that list (about $101 a month without credits).

### Stop it when you do not need it

`StopCommand` in the outputs shuts the server down, `StartCommand` brings it back with the same data and the
same address. Run them in CloudShell, or edit the Auto Scaling group in the EC2 console (*Desired* and *Min*: 0 or 1).
Starting takes about ten minutes, because a fresh server installs itself again.

While stopped you pay for the data volume and the load balancer: about $24 a month. Each hour `t3.large` runs
adds about $0.09, so 8 hours on 22 working days comes to about $41 a month instead of $92. *Scheduled actions* on
the Auto Scaling group can do it by the clock.

Stopping ends running agents and terminals. Files in workspaces are kept. Start the server before you update the stack.
Do not stop the instance itself in the EC2 console: the group would see a broken server and replace it.

### Other ways to reach it

The `Access` parameter:

| `Access` | How it works | Cost | Phone |
|----------|--------------|------|-------|
| `cloudfront` (default) | Ready https address, server not reachable directly | as above | yes |
| `domain` | Your own `DomainName`; Caddy on the server gets the certificate; ports 80 and 443 open | $16 less, no load balancer | yes |
| `private` | Nothing open. `ConnectCommand` forwards a port to your computer through Session Manager | $16 less | no |

For `domain`: when the stack has created the address (*Resources* → `PublicAddress`, or the `DnsRecord` output at the
end), create an A record for your name with it. The certificate follows within minutes. `WebCidr` limits who can reach the app. Leave
`CertificateCidr` open: Let's Encrypt checks port 80 from changing addresses. Moving an existing stack from one
mode to another changes the address people use.

**Regions.** `domain` and `private` work wherever the instance type exists. `cloudfront` needs
[VPC origins](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html#vpc-origins-supported-regions):
N. Virginia, Ohio, N. California, Oregon, Canada (Central, Calgary), Mexico, São Paulo, Ireland, London, Paris, Frankfurt,
Zurich, Milan, Spain, Stockholm, Cape Town, Tel Aviv, Bahrain, UAE, Mumbai, Hyderabad, Singapore, Jakarta, Sydney, Melbourne,
Malaysia, New Zealand, Thailand, Tokyo, Osaka, Seoul, Hong Kong and Taipei. In N. Virginia, N. California, Tokyo and Canada (Central) one
zone does not support it; the template picks another. China and GovCloud are not covered.

**Limits of the CloudFront address.** CloudFront waits at most two minutes for an answer to a single request. Live output and
the terminal send something more often than that, but a `git push` that takes longer shows an error although it may still finish.

### Updating and changing it

Open the stack, choose *Update* → *Use existing template* (or upload a newer one), and change what you need, usually
`CrewharborVersion`. In CloudShell, repeat the `deploy` command with the new values.

- **Every update may replace the server**, because it also picks up the current Ubuntu image. The data volume moves to the
  new one. Expect 10 to 15 minutes without the app, and running agents end.
- Anything you install or change on the server by hand is gone after that. Settings in
  `/etc/crewharbor/platform.env` are kept, they are on the data volume.
- Update through the stack, not on the server: a replaced server installs `CrewharborVersion`, and older code may not
  work with a database that newer code has changed.
- Take a snapshot of the data volume first (below) when the new version changes the database.

If the server breaks, the Auto Scaling group replaces it the same way without you.

### Backups on AWS

The database, `VAULT_KEY` (which encrypts the saved keys and tokens), settings and checkouts are all on the volume named
`<stack>-data`. Back up that volume; the cron job in [section 7](#7-backups) would be lost when the server is replaced.

In the EC2 console, *Lifecycle Manager* → *EBS snapshot policy*: target volumes with the tag `Name` = `<stack>-data`, daily, keep 7. For a
single snapshot: *Volumes* → the volume → *Create snapshot*. Anyone who can read a snapshot has both the database and its key, so do not share them.

Also copy the `VAULT_KEY` line to your password manager: run `ShellCommand` from the outputs, then
`sudo grep VAULT_KEY /etc/crewharbor/platform.env`.

### Deleting the stack

**Deleted:** the server, the address (a new stack gets a different one), the network, the role, and the data volume.

**Kept, until you delete it yourself:**

- a final snapshot of the data volume, which AWS keeps charging for (*EC2* → *Snapshots*);
- the first password, if you did not delete it (*Parameter Store*);
- snapshots you or Lifecycle Manager made.

CloudFront takes a while to switch off, so deleting can take half an hour. If it stops at the network (`Vpc`), CloudFront may
still be removing its own connections: wait and choose *Delete* again.

**To bring it back,** create a stack with that snapshot's id as `DataSnapshotId`. Accounts, projects and checkouts are there again, and
you sign in with the password you had. Keep the same `DataSnapshotId` in every later update: a different value replaces the volume.

### If something goes wrong

- *The stack fails at `Server`:* the installation on the server failed. Create it again with *Preserve successfully
  provisioned resources*, run `ShellCommand`, and read `/var/log/cloud-init-output.log` and `/var/log/crewharbor-install.log`.
- *Instance type not supported in this zone:* set `AvailabilityZone` to another one, for example `us-east-1b`.
- *The address answers 502 or 504:* the server is starting, stopped or being replaced.

## Path 2: any server, one command

Ubuntu 24.04 or Debian 12, x86_64 or arm64, with 8 GB of memory for one person (16 GB for 2 to 3) and 60 GB of disk or more. Use a
server that does nothing else.

```bash
curl -fsSL https://raw.githubusercontent.com/Ah-kill/crewharbor/main/deploy/install.sh \
  | sudo bash -s -- --admin-email you@example.com --org "Acme Agency"
```

It prints the first administrator's password once, at the end. Then choose how people reach it:

- **Your own domain.** Point an A record at the server, open ports 80 and 443, and add `--domain platform.example.com`. Caddy
  gets the https certificate.
- **Tailscale: private, and works on phones.** Only your own devices can see it, so there is no public sign-in page. Set up Tailscale
  as in [5b](#5b-private-access-with-tailscale), then run the installer again with
  `--origin https://platform.your-tailnet.ts.net`.
- **Only from your computer.** Without either option it listens on the server itself. Run
  `ssh -L 4000:127.0.0.1:4000 you@server` and open `http://localhost:4000`.

Change the password and set up two-step login under **Account** after the first sign-in.

[The script](../deploy/install.sh) does sections 1 to 5a below. It installs Node.js, Docker, Postgres and Caddy from their official repositories,
creates a `crewharbor` user, generates the database password and `VAULT_KEY`, builds the app and starts it as a systemd service. It does not
set up a firewall or backups: see sections [6](#6-firewall) and [7](#7-backups). `--help` lists all options, and
`/var/log/crewharbor-install.log` has the details.

**To update, run it again** (add `--ref v0.2.0` for a specific version). It builds the new version next to the running one, so a failed build
changes nothing. It never replaces an existing `VAULT_KEY`, database password or administrator, and does nothing when the version is already
installed. Restarting ends running agents, so pick a quiet moment, and dump the database first ([section 7](#7-backups)).

The version before is kept. To go back to it:

```bash
sudo systemctl stop crewharbor
sudo mv /opt/crewharbor /opt/crewharbor.newer && sudo mv /opt/crewharbor.previous /opt/crewharbor
sudo systemctl start crewharbor
```

This does not undo database changes. If the newer version made any, restore the dump from before the update as well.

## By hand: every step

What the installer does, for other systems or your own setup. Files used here:
[`deploy/crewharbor.service`](../deploy/crewharbor.service), [`deploy/Caddyfile`](../deploy/Caddyfile),
[`deploy/platform.env.example`](../deploy/platform.env.example).

### 1. Server

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl ca-certificates gnupg ufw postgresql

# Node.js 24 (NodeSource); 22.12 or newer works
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs

# Docker Engine (official repository; on Debian replace "ubuntu" with "debian" twice)
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list
sudo apt update && sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin
```

Do not use Docker from snap: it cannot mount folders under `/var/lib` into containers.

**Dedicated user.** Workspace containers run with the user and group id of the service, so that files they write belong to it.
Crewharbor refuses to start workspaces as root, so it needs a normal system user. That user is in the `docker` group, which is
equivalent to root: nobody should log in as it, and it should run nothing else.

```bash
sudo useradd --system --user-group --home-dir /var/lib/crewharbor --create-home --shell /usr/sbin/nologin crewharbor
sudo usermod -aG docker crewharbor
sudo mkdir -p /var/lib/crewharbor/workspaces /etc/crewharbor
sudo chown -R crewharbor:crewharbor /var/lib/crewharbor
sudo chmod 750 /var/lib/crewharbor
```

**Postgres.** Bound to localhost (the default on Ubuntu and Debian; check `listen_addresses` in `postgresql.conf`) with a long random
password. Workspace containers can reach the host through the Docker bridge, so never leave a database on this machine
without a password or listening on all interfaces.

```bash
PGPASS=$(openssl rand -hex 24)
echo "$PGPASS"   # goes into DATABASE_URL below
sudo -u postgres psql <<< "CREATE ROLE platform LOGIN CREATEROLE PASSWORD '$PGPASS';"
sudo -u postgres createdb -O platform crewharbor
```

`CREATEROLE` is needed the first time only: the first migration creates the restricted `platform_app` role that every request
runs as (row-level security). After the first start, remove it: `sudo -u postgres psql -c 'ALTER ROLE platform NOCREATEROLE'`.

### 2. Install and build

```bash
sudo mkdir -p /opt/crewharbor && sudo chown crewharbor:crewharbor /opt/crewharbor
sudo -u crewharbor git clone https://github.com/Ah-kill/crewharbor.git /opt/crewharbor
cd /opt/crewharbor
sudo -H -u crewharbor npm ci
sudo -H -u crewharbor npm run build          # web app (apps/web/dist) + API (apps/api/dist)
sudo -H -u crewharbor npm run runtime:build  # the workspace image for the bundled Claude Code version
```

`npm run runtime:build` takes a few minutes. Without it the image is built the first time someone
opens a workspace, and that person waits.

### 3. Configuration

```bash
sudo cp deploy/platform.env.example /etc/crewharbor/platform.env
sudo chown root:crewharbor /etc/crewharbor /etc/crewharbor/platform.env
sudo chmod 750 /etc/crewharbor && sudo chmod 640 /etc/crewharbor/platform.env
sudo nano /etc/crewharbor/platform.env
```

| Variable | Value | Why |
|----------|-------|-----|
| `WEB_ORIGIN` | the exact URL in the browser, e.g. `https://platform.your-tailnet.ts.net` | Every change from any other origin is refused |
| `COOKIE_SECURE` | `true` with https | The sign-in cookie is only sent over https |
| `TRUST_PROXY_HOPS` | `1` behind Caddy or Tailscale, `0` when reached directly | Sign-in limits count per visitor. Too high a number lets visitors fake their address |
| `DATABASE_URL` | `postgres://platform:PASSWORD@127.0.0.1:5432/crewharbor` | Without it, an embedded database in a local folder is used |
| `VAULT_KEY` | `openssl rand -base64 32`, generated once | Encrypts saved Anthropic API keys, GitHub tokens, AWS external ids and project secrets |

The unit file sets the rest: `NODE_ENV=production`, `SERVE_WEB=true` (the API also serves the web app), `HOST=127.0.0.1`, `PORT=4000`
and `WORKSPACES_DIR=/var/lib/crewharbor/workspaces`. If you move the workspaces, add the new folder to `ReadWritePaths` in the unit, make
the service user its owner, and keep it out of `/tmp` and `/home`: the service has its own empty `/tmp` and sees no `/home`, so Docker would
mount different folders from the ones it wrote.

**`VAULT_KEY` is the one secret you cannot recreate.** Put a copy in your password manager now. If it is lost, the database is still fine
but every saved credential must be entered again. If you leave it unset, a key is generated into `/var/lib/crewharbor/vault.key`; then
that file is what you must back up.

Other settings (budgets, container limits, session length) are in the [reference](06-reference.md#settings).

### 4. Service

```bash
sudo cp deploy/crewharbor.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now crewharbor
journalctl -u crewharbor -f      # watch it start; migrations run automatically
curl -s http://127.0.0.1:4000/api/health   # {"ok":true}
```

Create your organization and first admin (prints a generated password):

```bash
cd /opt/crewharbor/apps/api
sudo -u crewharbor node --env-file=/etc/crewharbor/platform.env dist/cli/create-admin.js \
  --org "Acme Agency" --email you@example.com --name "Your Name"
```

### 5a. Public HTTPS with Caddy

You need a DNS name pointing at the server and ports 80 and 443 open. Install Caddy from
[its official repository](https://caddyserver.com/docs/install#debian-ubuntu-raspbian), then:

```bash
sudo cp /opt/crewharbor/deploy/Caddyfile /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile        # your domain and e-mail
sudo systemctl reload caddy
```

Caddy gets and renews the certificate by itself. The example config proxies everything to `127.0.0.1:4000`, passes the
terminal's WebSocket through, sends streamed output to the browser immediately, and compresses the web app's files but not `/api`.

Set `WEB_ORIGIN=https://your.domain`, `COOKIE_SECURE=true` and `TRUST_PROXY_HOPS=1`, then restart the service.

### 5b. Private access with Tailscale

Tailscale puts the server, your laptops and your phones on one private network. No open ports and no public sign-in page.
The phone apps (iOS, Android) need no other setup.

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up                  # log in; name the machine e.g. "platform"
```

In the Tailscale admin console, enable **MagicDNS** and **HTTPS certificates** (DNS page). Then:

```bash
sudo tailscale serve --bg 4000     # https://platform.<your-tailnet>.ts.net -> 127.0.0.1:4000
tailscale serve status
```

`tailscale serve` provides https with a real certificate for the `ts.net` name, WebSockets included. Do **not** use `tailscale funnel`,
which publishes the service to the whole internet.

Set `WEB_ORIGIN=https://platform.<your-tailnet>.ts.net`, `COOKIE_SECURE=true` and `TRUST_PROXY_HOPS=1`, then
`sudo systemctl restart crewharbor` (or run the installer again with `--origin`). On each phone: install Tailscale, sign in, open
the URL, and add it to the home screen.

Tighten who can reach it with a Tailscale ACL, and turn on key expiry for laptops and phones so a lost device drops off by
itself. You can then also close SSH to the world and use `tailscale ssh`.

Use one of Caddy and Tailscale, not both: `WEB_ORIGIN` is a single address.

### 6. Firewall

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH              # or only on tailscale0 once Tailscale works:
# sudo ufw allow in on tailscale0 to any port 22
sudo ufw allow 80,443/tcp           # only for a domain with Caddy; not needed for Tailscale
sudo ufw enable
```

Docker publishes container ports past ufw. Crewharbor does not publish any, so this is fine; just never `docker run -p` other
things on this host without knowing that.

### 7. Backups

On AWS, back up the volume instead ([above](#backups-on-aws)). Otherwise, two things plus one optional:

1. **The database**, daily with `pg_dump`.
2. **`VAULT_KEY`** (or the `vault.key` file if you did not set it). Without it a restored database has unreadable credentials. Keep it in your
   password manager, **not** in the same place as the dumps: together they decrypt every saved key and token.
3. Optional: `/var/lib/crewharbor/workspaces`. Checkouts can be recreated from GitHub, but uncommitted or unpushed work exists only there.

```bash
sudo mkdir -p /var/backups/crewharbor && sudo chown postgres: /var/backups/crewharbor && sudo chmod 700 /var/backups/crewharbor
sudo tee /etc/cron.d/crewharbor-backup >/dev/null <<'EOF'
# Daily database dump at 02:30, keep 14 days
30 2 * * * postgres pg_dump -Fc crewharbor > /var/backups/crewharbor/db-$(date +\%F).dump && find /var/backups/crewharbor -name 'db-*.dump' -mtime +14 -delete
EOF
```

Copy the dumps off the machine (restic, rclone to object storage, or the provider's snapshots). A dump that only lives on the server it protects is
not a backup.

**Restore drill.** Do it once now, then every few months. It starts a second copy against a scratch database:

```bash
cd /
sudo -u postgres createdb -O platform ep_restore_test
sudo -u postgres pg_restore --no-owner --role=platform -d ep_restore_test /var/backups/crewharbor/db-YYYY-MM-DD.dump

cd /opt/crewharbor/apps/api
sudo -u crewharbor bash -c 'set -a; . /etc/crewharbor/platform.env; set +a
  DATABASE_URL=${DATABASE_URL%/*}/ep_restore_test PORT=4901 SERVE_WEB=true WEB_ORIGIN=http://localhost:4901 COOKIE_SECURE=false \
  WORKSPACE_RUNTIME=local WORKSPACE_IDLE_MINUTES=0 WORKSPACES_DIR=/tmp/ep-restore exec node dist/main.js'
```

From your laptop, `ssh -L 4901:127.0.0.1:4901 server`, open `http://localhost:4901` and sign in. If the model list under *Claude & GitHub* loads, the
saved key can be decrypted. Look at projects and usage, but **do not open workspaces or start agents in this copy**: `WORKSPACE_RUNTIME=local` keeps it
away from the real containers, so an agent would run on the server without isolation. Then stop it with Ctrl+C and clean up:

```bash
cd / && sudo -u postgres dropdb ep_restore_test && sudo rm -rf /tmp/ep-restore
```

**Restore onto a new server.** Run the installer there first, then replace its empty database:

```bash
sudo systemctl stop crewharbor
cd / && sudo -u postgres dropdb crewharbor && sudo -u postgres createdb -O platform crewharbor
sudo -u postgres pg_restore --no-owner --role=platform -d crewharbor db-YYYY-MM-DD.dump   # in a folder postgres can read
sudo nano /etc/crewharbor/platform.env      # put your saved VAULT_KEY back
sudo systemctl start crewharbor
```

### 8. Updating

With the installer: run it again. For a clone you made by hand:

```bash
cd /opt/crewharbor
sudo -u crewharbor git pull
sudo -H -u crewharbor npm ci
sudo -H -u crewharbor npm run build
sudo -H -u crewharbor npm run runtime:build
sudo systemctl restart crewharbor    # migrations run on start
```

Restarting ends running agents. Take a `pg_dump` first when the update contains new migrations (`apps/api/migrations`). Newer Claude Code versions come with
Crewharbor updates; see [Keeping Claude Code and models up to date](06-reference.md#keeping-claude-code-and-models-up-to-date).

### 9. Monitoring basics

- **Health:** `GET /api/health` returns `{"ok":true}` without signing in. Point an uptime checker at it (for Tailscale, one inside the tailnet).
- **Logs:** `journalctl -u crewharbor -f` (JSON lines; `| jq` helps). Caddy writes to `/var/log/caddy/platform.log`. What users do is in the
  in-app **Audit log**.
- **Spend:** the **Usage** page shows Claude cost per day, developer, application and model. `AGENT_MAX_BUDGET_USD` caps each run.
- **Disk:** `df -h /var/lib` and `docker system df`. Every Claude Code update leaves an old workspace image of almost 2 GB. `sudo docker image prune -a`
  removes all images no container uses (plain `docker image prune` leaves these).
- **Docker:** `systemctl status docker`; Crewharbor logs a warning at start when Docker is not running.

### 10. Security checklist

- [ ] Two-step login is on for every account, organization admins first. The app does not enforce it.
- [ ] People reach it over https; `WEB_ORIGIN` is that exact URL and `COOKIE_SECURE=true`.
- [ ] Port 4000 is bound to `127.0.0.1` (on AWS with CloudFront: open to the internal load balancer only).
- [ ] Firewall: deny incoming except SSH (better: SSH only over Tailscale) and 80/443 for Caddy.
- [ ] Postgres listens on localhost only, with a long random password.
- [ ] `VAULT_KEY` is in your password manager, apart from the database dumps.
- [ ] Nobody logs in as the `crewharbor` user, and nobody else is in the `docker` group.
- [ ] Nothing mounts `/var/run/docker.sock` into a container.
- [ ] Automatic security updates are on (`sudo apt install unattended-upgrades`), and Docker and Node.js are updated regularly.
- [ ] Backups leave the machine, and a restore drill is done.
- [ ] Each developer uses their own Anthropic API key and a fine-grained GitHub token limited to the repositories they need.

## Why Crewharbor itself is not in a container

It starts and stops a Docker container for every workspace. To do that from inside a container it would need the host's Docker socket.
Anyone who can talk to that socket can start a privileged container that mounts the host's disk, so it would be root on the host anyway, while
looking isolated. A plain systemd service under a dedicated user is honest about that and simpler to debug. The containers that matter, where Claude and the
code it writes run, stay isolated.

A container escape would land next to the database, though. Once you hold many clients' credentials, move the workspace containers to
a second machine (see section 0.3 of [01-architecture-and-research.md](01-architecture-and-research.md)).

## Letting it work in your projects' AWS accounts

Each environment of a project can link its own AWS account. In that account, someone deploys
[`readonly-role.yaml`](../infra/client-onboarding/readonly-role.yaml) or [`deploy-role.yaml`](../infra/client-onboarding/deploy-role.yaml) with
your platform's account id and an ExternalId, and you enter the resulting role under *AWS access*. Agents then get credentials that expire within hours.

On path 1 this works without any keys: the server's own role may assume roles whose names start with `CrewharborReadOnly` or `CrewharborDeploy`, the
defaults of those templates. For another name, add it to `ClientRoles` in the stack's template. On other servers, give the `crewharbor` service AWS
credentials that may call `sts:AssumeRole`, for example in `/etc/crewharbor/platform.env`.

## Running on EC2: protect the instance metadata service

Path 1 already does this. It matters when you run path 2 on an EC2 instance of your own.

The metadata service at `169.254.169.254` gives the instance role's credentials to anything on the machine that can reach it,
including, in principle, code in a workspace container.

- Workspaces in the default **Only allowed sites** network mode cannot reach it: their
  Docker network has no route out except the filtering proxy, which only allows listed host names.
- Workspaces in **Unrestricted** network mode are *not* blocked by Crewharbor. Without
  protection, a malicious build script or a prompt-injected command could read the platform's
  base AWS credentials. On their own they cannot assume a client role (that also needs the
  client's ExternalId, which stays encrypted in the database), but they are the platform's
  identity towards every client and must never leave the server.

Require **IMDSv2 with a hop limit of 1**. IMDSv2 needs a session token from a `PUT` request first, and with a hop limit of 1 the
token cannot cross the extra network hop into a container, while Crewharbor on the host keeps working. Some AMIs (for example Amazon
Linux 2023) default to 2 precisely so that containers *can* reach the service.

```bash
# From a machine with EC2 admin rights
aws ec2 modify-instance-metadata-options --instance-id i-0123456789abcdef0 \
  --http-tokens required --http-put-response-hop-limit 1 --http-endpoint enabled
```

Optional second layer: drop container traffic to that address on the host. The `DOCKER-USER` chain only sees forwarded (container) traffic, so the
host itself is unaffected. Persist it with your firewall tooling (for example iptables-persistent).

```bash
sudo iptables -I DOCKER-USER -d 169.254.169.254/32 -j DROP
```

Check from the terminal of a workspace in Unrestricted mode. Both commands should fail or time out:

```bash
curl -s -m 3 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60'
curl -s -m 3 http://169.254.169.254/latest/meta-data/iam/security-credentials/
```

Related notes for the AWS integration:
- The workspace image ships **AWS CLI v2** (`aws --version` in a terminal). It uses the
  short-lived `AWS_*` variables the platform injects at run start and terminal open.
- An environment can narrow those credentials with a **session policy** (*AWS access* →
  *Enforced permissions*): read-only investigation, deploy (Lambda + CloudFormation), or a
  custom list. It can only remove permissions from the client's role, never add any.
- In "Only allowed sites" mode the platform opens STS, IAM and the regional endpoints of common
  services for the environment's region. S3 is deliberately not among them (bucket hosts in
  any account would become reachable). For deployments that upload artifacts, add the specific
  bucket host, e.g. `my-artifacts.s3.eu-west-1.amazonaws.com`, to the application's allowed sites.

## For maintainers: a "Launch stack" button

A [quick-create link](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cfn-console-create-stacks-quick-create-links.html) opens the
console with everything filled in. The template has to be in an S3 bucket; a GitHub address does not work. **No bucket exists yet.** Once per project:

1. Create a bucket used for nothing else, with versioning on, and allow public reads of `releases/*` only.
2. On each release, set the default of `CrewharborVersion` to the new tag, then upload the file under that version and never overwrite it:
   `aws s3 cp deploy/aws/crewharbor.yaml s3://BUCKET/releases/v0.1.0/crewharbor.yaml`
3. Update the link in the README. On one line:

```
https://REGION.console.aws.amazon.com/cloudformation/home?region=REGION#/stacks/create/review
  ?templateURL=https://BUCKET.s3.BUCKET-REGION.amazonaws.com/releases/v0.1.0/crewharbor.yaml
  &stackName=crewharbor&param_InstanceType=t3.large
```

People give this template broad rights in their account. Limit who can write to the bucket, and do not link to a file that can change.
