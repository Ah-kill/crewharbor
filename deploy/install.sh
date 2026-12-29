#!/usr/bin/env bash
# Installs or updates Crewharbor on one Ubuntu 24.04 or Debian 12 server (x86_64 or arm64).
#
#   curl -fsSL https://raw.githubusercontent.com/Ah-kill/crewharbor/main/deploy/install.sh \
#     | sudo bash -s -- --admin-email you@example.com
#
# Run it again to update or to change a setting. It never replaces an existing encryption key,
# database password or administrator. What it does, step by step: docs/03-deployment.md.
set -Eeuo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

APP_USER=crewharbor
APP_DIR=/opt/crewharbor
STATE_DIR=/var/lib/crewharbor
CONFIG_DIR=/etc/crewharbor
ENV_FILE=$CONFIG_DIR/platform.env
UNIT_FILE=/etc/systemd/system/crewharbor.service
LOG_FILE=/var/log/crewharbor-install.log

# Installed when the machine has no Node.js yet. Any version from MIN_NODE on is accepted.
NODE_MAJOR=24
MIN_NODE=22.12.0

REPO=${CREWHARBOR_REPO:-https://github.com/Ah-kill/crewharbor.git}
REF=${CREWHARBOR_REF:-main}
SOURCE=${CREWHARBOR_SOURCE:-}
DOMAIN=${CREWHARBOR_DOMAIN:-}
ORIGIN=${CREWHARBOR_ORIGIN:-}
ADMIN_EMAIL=${CREWHARBOR_ADMIN_EMAIL:-}
ADMIN_NAME=${CREWHARBOR_ADMIN_NAME:-Administrator}
ADMIN_PASSWORD_FILE=${CREWHARBOR_ADMIN_PASSWORD_FILE:-}
ORG=${CREWHARBOR_ORG:-My team}

RESTART_NEEDED=false
HAVE_ADMIN=false

usage() {
  cat <<'EOF'
Installs or updates Crewharbor on Ubuntu 24.04 or Debian 12 (x86_64 or arm64). Run as root.

Usage: install.sh [options]

  --admin-email EMAIL    First administrator's sign-in. Required on a new install.
  --admin-name NAME      Their display name (default: Administrator).
  --org NAME             Your organization's name (default: My team). Can be changed later in the app.

How people reach it (default: only from this machine, http://localhost:4000):
  --domain NAME          Public DNS name of this server. Installs Caddy, which gets an HTTPS certificate.
                         Ports 80 and 443 must be reachable from the internet.
  --origin URL           The URL people will open, when something else provides HTTPS on this machine,
                         for example Tailscale: https://platform.your-tailnet.ts.net

Which version:
  --ref REF              Branch, tag or commit to install (default: main).
  --repo URL             Git repository to install from.
  --source DIR           Install from a local copy of the code instead of git.

Other:
  --admin-password-file FILE   Write the generated password to FILE (root only) instead of printing it.
  -h, --help                   Show this help.

Each option can also be set in the environment: CREWHARBOR_ADMIN_EMAIL, CREWHARBOR_ADMIN_NAME, CREWHARBOR_ORG,
CREWHARBOR_DOMAIN, CREWHARBOR_ORIGIN, CREWHARBOR_REF, CREWHARBOR_REPO, CREWHARBOR_SOURCE, CREWHARBOR_ADMIN_PASSWORD_FILE.
EOF
}

step() { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '    Warning: %s\n' "$*" >&2; }
die() {
  printf '\nError: %s\n' "$*" >&2
  exit 1
}

# Runs a noisy command with its output in the log, and shows the end of the log if it fails.
quietly() {
  printf '\n$ %s\n' "$*" >>"$LOG_FILE"
  if ! "$@" >>"$LOG_FILE" 2>&1 </dev/null; then
    printf '\nThis command failed: %s\nThe last lines of %s:\n\n' "$*" "$LOG_FILE" >&2
    tail -n 30 "$LOG_FILE" >&2
    exit 1
  fi
}

parse_args() {
  while [ $# -gt 0 ]; do
    case $1 in
      -h | --help)
        usage
        exit 0
        ;;
      --admin-email | --admin-name | --org | --domain | --origin | --ref | --repo | --source | --admin-password-file)
        [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value. See --help."
        case $1 in
          --admin-email) ADMIN_EMAIL=$2 ;;
          --admin-name) ADMIN_NAME=$2 ;;
          --org) ORG=$2 ;;
          --domain) DOMAIN=$2 ;;
          --origin) ORIGIN=$2 ;;
          --ref) REF=$2 ;;
          --repo) REPO=$2 ;;
          --source) SOURCE=$2 ;;
          --admin-password-file) ADMIN_PASSWORD_FILE=$2 ;;
        esac
        shift 2
        ;;
      *) die "Unknown option: $1. See --help." ;;
    esac
  done
}

# ---- checks before anything is changed -----------------------------------------------

# shellcheck source=/dev/null
os_release() { (. /etc/os-release && printf '%s' "${!1:-}"); }

version_at_least() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n 1)" = "$1" ]; }

port_in_use() { [ -n "$(ss -Hltn "sport = :$1")" ]; }

check_input() {
  local host='([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]'
  [ -z "$DOMAIN" ] || [ -z "$ORIGIN" ] || die "Use --domain or --origin, not both. The platform answers to exactly one URL."
  [ -z "$DOMAIN" ] || [[ $DOMAIN =~ ^$host$ ]] || die "--domain must be a plain lowercase DNS name such as platform.example.com, without https://."
  [ -z "$ORIGIN" ] || [[ $ORIGIN =~ ^https?://[a-z0-9.-]+(:[0-9]+)?$ ]] || die "--origin must be a URL without a path, such as https://platform.your-tailnet.ts.net."
  [ -z "$ADMIN_EMAIL" ] || [[ $ADMIN_EMAIL =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || die "--admin-email does not look like an email address."
  [[ $REF != -* && $REPO != -* ]] || die "--ref and --repo cannot start with a dash."
  if [ -n "$SOURCE" ]; then
    [ -f "$SOURCE/package-lock.json" ] && [ -d "$SOURCE/apps/api" ] || die "--source $SOURCE is not a copy of the Crewharbor code."
    SOURCE=$(cd "$SOURCE" && pwd)
    [ "$SOURCE" != "$APP_DIR" ] || die "--source cannot be $APP_DIR itself."
  fi
  if [ -n "$ADMIN_PASSWORD_FILE" ]; then
    [ -d "$(dirname "$ADMIN_PASSWORD_FILE")" ] || [ "$(dirname "$ADMIN_PASSWORD_FILE")" = "$CONFIG_DIR" ] ||
      die "The folder for --admin-password-file does not exist."
  fi
}

check_system() {
  [ "$(id -u)" -eq 0 ] || die "Run this as root, for example with sudo."
  [ -d /run/systemd/system ] || die "This machine does not run systemd, which the service needs."

  local id version
  id=$(os_release ID)
  version=$(os_release VERSION_ID)
  case "$id $version" in
    "ubuntu 24.04" | "debian 12") ;;
    *) die "This installer supports Ubuntu 24.04 and Debian 12; this is $id $version. The manual steps are in docs/03-deployment.md." ;;
  esac
  case $(dpkg --print-architecture) in
    amd64 | arm64) ;;
    *) die "Only x86_64 and arm64 machines are supported." ;;
  esac

  if [ ! -f "$ENV_FILE" ] && [ -z "$ADMIN_EMAIL" ]; then
    die "A new install needs --admin-email, the first administrator's sign-in. See --help."
  fi

  if [ -x /snap/bin/docker ]; then
    die "Docker is installed as a snap, which cannot mount $STATE_DIR into containers. Remove it (snap remove docker) and run this again."
  fi
  if [ -x /usr/bin/node ]; then
    local node_version
    node_version=$(/usr/bin/node --version)
    version_at_least "${node_version#v}" "$MIN_NODE" ||
      die "Node.js $node_version is installed, but $MIN_NODE or newer is needed. Upgrade or remove it (something else may be using it), then run this again."
  fi
  if [ -n "$DOMAIN" ] && ! command -v caddy >/dev/null; then
    local port
    for port in 80 443; do
      ! port_in_use "$port" || die "Port $port is already in use, so Caddy cannot serve $DOMAIN. Stop the other web server first, or use --origin and configure it yourself."
    done
  fi

  local mem_mb disk_mb
  mem_mb=$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)
  [ "$mem_mb" -ge 3500 ] || warn "only $mem_mb MB of memory. The build may run out; 8 GB or more is a sensible minimum for real use."
  disk_mb=$(df -Pm /var/lib | awk 'NR == 2 { print $4 }')
  [ "$disk_mb" -ge 15000 ] || warn "only $disk_mb MB free under /var/lib. The workspace image and one checkout need about 10 GB."
}

# ---- packages -------------------------------------------------------------------------

apt_get() {
  # The lock timeout matters on a new server: its own first update may still be running.
  DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l quietly apt-get -y -o DPkg::Lock::Timeout=600 "$@"
}

apt_update() {
  # The timeout above does not cover the package list lock, so retry.
  local try
  for try in 1 2 3 4 5; do
    printf '\n$ apt-get update (try %s)\n' "$try" >>"$LOG_FILE"
    if apt-get update >>"$LOG_FILE" 2>&1 </dev/null; then return; fi
    sleep $((try * 5))
  done
  tail -n 20 "$LOG_FILE" >&2
  die "apt-get update keeps failing."
}

# add_repository NAME KEY_URL "SUITE COMPONENTS" URL
add_repository() {
  local key=/etc/apt/keyrings/$1.asc list=/etc/apt/sources.list.d/$1.list
  install -d -m 0755 /etc/apt/keyrings
  quietly curl -fsSL --proto '=https' --retry 3 -o "$key" "$2"
  chmod 0644 "$key"
  echo "deb [arch=$(dpkg --print-architecture) signed-by=$key] $4 $3" >"$list"
}

installed() { [ "$(dpkg-query -W -f '${Status}' "$1" 2>/dev/null)" = "install ok installed" ]; }

install_packages() {
  step "Packages"
  local id codename
  id=$(os_release ID)
  codename=$(os_release VERSION_CODENAME)

  apt_update
  apt_get install ca-certificates curl git openssl

  if [ ! -x /usr/bin/node ]; then
    add_repository nodesource https://deb.nodesource.com/gpgkey/nodesource.gpg.key "nodistro main" "https://deb.nodesource.com/node_$NODE_MAJOR.x"
    apt_update
    apt_get install nodejs
  fi
  note "Node.js $(/usr/bin/node --version)"

  if ! command -v docker >/dev/null; then
    add_repository docker "https://download.docker.com/linux/$id/gpg" "$codename stable" "https://download.docker.com/linux/$id"
    apt_update
    apt_get install docker-ce docker-ce-cli containerd.io docker-buildx-plugin
  fi
  quietly systemctl enable --now docker
  note "Docker $(docker version --format '{{.Server.Version}}')"

  if [ -n "$DOMAIN" ] && ! command -v caddy >/dev/null; then
    add_repository caddy https://dl.cloudsmith.io/public/caddy/stable/gpg.key "any-version main" https://dl.cloudsmith.io/public/caddy/stable/deb/debian
    apt_update
    apt_get install caddy
    note "Caddy $(caddy version | cut -d ' ' -f 1)"
  fi
}

# ---- user and folders -------------------------------------------------------------------

create_user() {
  step "Service user and folders"
  getent group docker >/dev/null || groupadd --system docker
  if ! id -u "$APP_USER" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$STATE_DIR" --no-create-home --shell /usr/sbin/nologin "$APP_USER"
    # Data restored from another machine (or a re-attached disk) carries that machine's user id.
    # -h: a link inside a checkout must never change the owner of the file it points to.
    if [ -d "$STATE_DIR" ]; then chown -Rh "$APP_USER:$APP_USER" "$STATE_DIR"; fi
  fi
  usermod -aG docker "$APP_USER"
  install -d -m 0750 -o "$APP_USER" -g "$APP_USER" "$STATE_DIR"
  install -d -m 0750 -o root -g "$APP_USER" "$CONFIG_DIR"
  # The same goes for the settings: with another machine's group id the service user cannot read them.
  if [ -f "$ENV_FILE" ]; then
    chown "root:$APP_USER" "$ENV_FILE"
    chmod 0640 "$ENV_FILE"
  fi
  note "user $APP_USER ($(id -u "$APP_USER"):$(id -g "$APP_USER")), data in $STATE_DIR, settings in $CONFIG_DIR"
}

# Runs a command as the service user with a clean environment, in the folder given first.
as_app() {
  local dir=$1
  shift
  (cd "$dir" && exec runuser -u "$APP_USER" -- env -i HOME="$STATE_DIR" LANG=C.UTF-8 GIT_TERMINAL_PROMPT=0 \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin "$@")
}

# ---- code -------------------------------------------------------------------------------

# The new version is fetched and built next to the running one and swapped in when it is
# complete, so a failed build leaves a working installation alone.
install_code() {
  local next=$APP_DIR.new version
  rm -rf "$next"
  install -d -m 0755 -o "$APP_USER" -g "$APP_USER" "$next"

  if [ -n "$SOURCE" ]; then
    step "Copying the code from $SOURCE"
    tar -C "$SOURCE" --exclude=node_modules --exclude=dist --exclude=.data --exclude=.git --exclude='.env' \
      --exclude=test-results --exclude=e2e-report -cf - . | tar -C "$next" --no-same-owner -xf -
    chown -Rh "$APP_USER:$APP_USER" "$next"
    version="local copy, $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  else
    step "Fetching $REF from $REPO"
    quietly as_app "$next" git clone --quiet --no-checkout "$REPO" .
    local candidate commit=
    for candidate in "refs/tags/$REF" "refs/remotes/origin/$REF" "$REF"; do
      if commit=$(as_app "$next" git rev-parse --verify --quiet --end-of-options "$candidate^{commit}"); then break; fi
    done
    [ -n "$commit" ] || die "$REPO has no branch, tag or commit called $REF."
    quietly as_app "$next" git -c advice.detachedHead=false checkout --quiet --detach "$commit"
    version=$commit
    if [ -f "$APP_DIR/.installed-version" ] && [ "$(cat "$APP_DIR/.installed-version")" = "$version" ]; then
      note "already installed: $version"
      rm -rf "$next"
      return
    fi
  fi
  # These files are copied into the workspace image, where another user has to read them.
  chmod -R u=rwX,go=rX "$next"
  # A --repo URL may contain an access token, which git stores here.
  if [ -d "$next/.git" ]; then chmod 0700 "$next/.git"; fi

  step "Building (a few minutes)"
  quietly as_app "$next" npm ci --no-audit --no-fund
  quietly as_app "$next" npm run build
  note "web app and API built"

  step "Building the workspace image (a few minutes the first time)"
  quietly as_app "$next" npm run runtime:build
  note "$(docker image ls --format '{{.Repository}}:{{.Tag}} ({{.Size}})' crewharbor-workspace | sed -n 1p)"

  echo "$version" >"$next/.installed-version"
  rm -rf "$APP_DIR.previous"
  if [ -e "$APP_DIR" ]; then mv "$APP_DIR" "$APP_DIR.previous"; fi
  mv "$next" "$APP_DIR"
  RESTART_NEEDED=true
}

# ---- settings file ------------------------------------------------------------------------

env_get() {
  local value
  value=$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1)
  value=${value#[\"\']}
  printf '%s' "${value%[\"\']}"
}

# env_set FILE KEY VALUE. Written with shell built-ins only: arguments of other programs can be
# read by every user on the machine while they run.
env_set() {
  local file=$1 key=$2 value=$3 line done=false out
  out=$(mktemp "$CONFIG_DIR/.platform.env.XXXXXX")
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ $line == "$key="* ]]; then
      if ! $done; then printf '%s=%s\n' "$key" "$value"; fi
      done=true
    else
      printf '%s\n' "$line"
    fi
  done <"$file" >"$out"
  if ! $done; then printf '%s=%s\n' "$key" "$value" >>"$out"; fi
  chown "root:$APP_USER" "$out"
  chmod 0640 "$out"
  mv "$out" "$file"
}

set_if_changed() {
  if [ "$(env_get "$1")" != "$2" ]; then
    env_set "$ENV_FILE" "$1" "$2"
    RESTART_NEEDED=true
    note "$1=$2"
  fi
}

write_settings() {
  step "Settings in $ENV_FILE"
  if [ ! -f "$ENV_FILE" ]; then
    # The password and the key are written before the database exists, so an install that stops
    # halfway continues with the same ones.
    local port existing draft
    port=$(cluster_port)
    existing=$(psql_admin "$port" -c "SELECT 1 FROM pg_database WHERE datname = 'crewharbor'")
    if [ -n "$existing" ]; then
      die "There is a crewharbor database but no $ENV_FILE. A new encryption key would make the saved credentials in it unreadable. Restore the file from your backup, or drop the database if you do not need it."
    fi
    draft=$(mktemp "$CONFIG_DIR/.platform.env.XXXXXX")
    cat "$APP_DIR/deploy/platform.env.example" >"$draft"
    env_set "$draft" DATABASE_URL "postgres://platform:$(openssl rand -hex 24)@127.0.0.1:$port/crewharbor"
    env_set "$draft" VAULT_KEY "$(openssl rand -base64 32)"
    env_set "$draft" WEB_ORIGIN http://localhost:4000
    env_set "$draft" COOKIE_SECURE false
    env_set "$draft" TRUST_PROXY_HOPS 0
    mv "$draft" "$ENV_FILE"
    note "created, with a new encryption key and database password"
    RESTART_NEEDED=true
  else
    note "kept as it is, except for options you pass now"
  fi

  if [ -n "$DOMAIN" ]; then ORIGIN=https://$DOMAIN; fi
  if [ -n "$ORIGIN" ]; then
    set_if_changed WEB_ORIGIN "$ORIGIN"
    if [[ $ORIGIN == https://* ]]; then
      set_if_changed COOKIE_SECURE true
      set_if_changed TRUST_PROXY_HOPS 1
    else
      set_if_changed COOKIE_SECURE false
      set_if_changed TRUST_PROXY_HOPS 0
    fi
  fi
  [ -n "$(env_get DATABASE_URL)" ] || die "$ENV_FILE has no DATABASE_URL. This installer only manages installations that use Postgres."
}

# ---- Postgres -------------------------------------------------------------------------------

uses_local_postgres() {
  [ ! -f "$ENV_FILE" ] || [[ $(env_get DATABASE_URL) =~ @(127\.0\.0\.1|localhost)[:/] ]]
}

cluster_port() { pg_lsclusters --no-header | sort -V | tail -n 1 | awk '{ print $3 }'; }

# psql_admin PORT ARGS...  Runs psql as the postgres superuser.
psql_admin() {
  local port=$1
  shift
  (cd / && exec runuser -u postgres -- psql -X -qAt -v ON_ERROR_STOP=1 -p "$port" "$@")
}

install_postgres() {
  step "Postgres"
  if ! installed postgresql; then
    apt_get install postgresql-common
    # A database directory from another machine carries that machine's user id. Correct it
    # before the server package starts it.
    if [ -n "$(ls /var/lib/postgresql/*/*/PG_VERSION 2>/dev/null)" ]; then
      note "found an existing database directory; keeping it"
      chown -Rh postgres:postgres /var/lib/postgresql /etc/postgresql
    fi
    apt_get install postgresql
  fi
  quietly systemctl enable --now postgresql
  local try
  for try in $(seq 1 30); do
    if [[ $(pg_lsclusters --no-header) == *" online "* ]]; then break; fi
    [ "$try" -lt 30 ] || die "Postgres does not start. See: journalctl -u 'postgresql*'"
    sleep 1
  done
  note "$(pg_lsclusters --no-header | sort -V | tail -n 1 | awk '{ print "Postgres " $1 " on port " $3 }')"
}

prepare_database() {
  step "Database"
  local url='^postgres(ql)?://([a-z_][a-z0-9_]*):([^@/]+)@(127\.0\.0\.1|localhost)(:([0-9]+))?/([a-z_][a-z0-9_]*)$'
  [[ $(env_get DATABASE_URL) =~ $url ]] || die "DATABASE_URL in $ENV_FILE is not in the form postgres://user:password@127.0.0.1:5432/database."
  local user=${BASH_REMATCH[2]} password=${BASH_REMATCH[3]} port=${BASH_REMATCH[6]:-5432} database=${BASH_REMATCH[7]}

  local found
  found=$(psql_admin "$port" -c "SELECT 1 FROM pg_roles WHERE rolname = '$user'")
  if [ -z "$found" ]; then
    [[ $password =~ ^[A-Za-z0-9._~-]+$ ]] || die "The database password in $ENV_FILE has characters this script cannot pass on safely. Create the role $user by hand."
    # Through stdin, not the command line, and not into the server log if it fails.
    psql_admin "$port" <<EOF
SET log_min_error_statement = panic;
CREATE ROLE "$user" LOGIN PASSWORD '$password';
EOF
    note "created role $user"
  fi
  found=$(psql_admin "$port" -c "SELECT 1 FROM pg_database WHERE datname = '$database'")
  if [ -z "$found" ]; then
    (cd / && runuser -u postgres -- createdb -p "$port" -O "$user" "$database")
    note "created database $database"
  fi
  # The first migration creates the restricted role that requests run as. The permission is
  # only needed for that, so it is taken away again in finish_database.
  found=$(psql_admin "$port" -c "SELECT 1 FROM pg_roles WHERE rolname = 'platform_app'")
  if [ -z "$found" ]; then psql_admin "$port" -c "ALTER ROLE \"$user\" CREATEROLE"; fi
  local listen
  listen=$(psql_admin "$port" -c 'SHOW listen_addresses')
  [[ $listen == localhost || $listen == 127.0.0.1 ]] || warn "Postgres listens on '$listen'. Workspace containers can reach this machine, so set listen_addresses = 'localhost'."
  DB_PORT=$port DB_USER=$user
}

finish_database() { psql_admin "$DB_PORT" -c "ALTER ROLE \"$DB_USER\" NOCREATEROLE"; }

# ---- service -----------------------------------------------------------------------------------

start_service() {
  step "Starting the service"
  if ! cmp -s "$APP_DIR/deploy/crewharbor.service" "$UNIT_FILE"; then
    install -m 0644 "$APP_DIR/deploy/crewharbor.service" "$UNIT_FILE"
    systemctl daemon-reload
    RESTART_NEEDED=true
  fi
  quietly systemctl enable crewharbor
  if $RESTART_NEEDED || ! systemctl is-active --quiet crewharbor; then
    quietly systemctl restart crewharbor
  else
    note "already running this version with these settings"
  fi

  local port try
  port=$(env_get PORT)
  port=${port:-4000}
  for try in $(seq 1 60); do
    if curl -fsS -m 3 "http://127.0.0.1:$port/api/health" >/dev/null 2>&1; then
      note "healthy: http://127.0.0.1:$port/api/health"
      return
    fi
    sleep 1
  done
  journalctl -u crewharbor -n 30 --no-pager -o cat >&2 || true
  die "The service did not become healthy within a minute. Its last log lines are above; more: journalctl -u crewharbor"
}

# ---- Caddy ------------------------------------------------------------------------------------

configure_caddy() {
  step "HTTPS with Caddy for $DOMAIN"
  local config=/etc/caddy/Caddyfile draft port
  port=$(env_get PORT)
  # The user id may differ from the machine that stored the certificates (re-attached disk).
  chown -Rh caddy:caddy /var/lib/caddy
  draft=$(mktemp)
  sed -e "s/platform\.example\.com/$DOMAIN/g" -e "s/127\.0\.0\.1:4000/127.0.0.1:${port:-4000}/" "$APP_DIR/deploy/Caddyfile" >"$draft"
  if [ -n "$ADMIN_EMAIL" ]; then
    # Let's Encrypt writes to this address when a certificate is about to expire unrenewed.
    sed -i "s/ops@example\.com/${ADMIN_EMAIL//[\/&]/\\&}/" "$draft"
  else
    local previous
    previous=$(awk '$1 == "email" { print $2; exit }' "$config")
    if [ -n "$previous" ]; then sed -i "s/ops@example\.com/${previous//[\/&]/\\&}/" "$draft"; else sed -i '/ops@example\.com/d' "$draft"; fi
  fi
  if ! cmp -s "$draft" "$config"; then
    # Keep what was there, unless it is the file the package installed.
    if [[ $(dpkg-query -W -f '${Conffiles}' caddy) != *"$(md5sum <"$config" | cut -d ' ' -f 1)"* ]]; then
      cp -p "$config" "$config.before-$(date +%Y%m%d%H%M%S)"
      note "your previous Caddyfile is kept next to the new one"
    fi
    install -m 0644 "$draft" "$config"
  fi
  rm -f "$draft"
  # As the caddy user: validating opens the log file, which root would otherwise come to own.
  quietly runuser -u caddy -- env HOME=/var/lib/caddy caddy validate --adapter caddyfile --config "$config"
  quietly systemctl enable --now caddy
  quietly systemctl reload-or-restart caddy
  if ! getent ahostsv4 "$DOMAIN" >/dev/null; then
    warn "$DOMAIN does not resolve yet. Point it at this server; Caddy keeps retrying until it gets a certificate."
  fi
  if command -v ufw >/dev/null && [[ $(ufw status) == "Status: active"* ]]; then
    note "the firewall (ufw) is on. If you have not yet: ufw allow 80,443/tcp"
  fi
}

# ---- administrator ------------------------------------------------------------------------------

check_admin() {
  local count
  # shellcheck disable=SC2016 # JavaScript, not shell expansion
  count=$(cd "$APP_DIR/apps/api" && runuser -u "$APP_USER" -- /usr/bin/node --env-file="$ENV_FILE" --input-type=module -e '
    import pg from "pg";
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const { rows } = await db.query("SELECT count(*)::int AS n FROM users WHERE is_org_admin");
    console.log(rows[0].n);
    await db.end();') || die "Could not look up administrators in the database."
  if [ "$count" -gt 0 ]; then HAVE_ADMIN=true; fi
}

create_admin() {
  step "Administrator"
  check_admin
  if $HAVE_ADMIN; then
    note "one exists already; nothing created"
    return
  fi
  [ -n "$ADMIN_EMAIL" ] || die "There is no administrator yet. Run this again with --admin-email you@example.com."
  local password
  password=$(openssl rand -base64 24 | tr '/+' '-_')
  if [ -n "$ADMIN_PASSWORD_FILE" ]; then
    # Saved before the account exists, so there is never an account whose password is lost.
    (umask 077 && rm -f "$ADMIN_PASSWORD_FILE" && printf '%s' "$password" >"$ADMIN_PASSWORD_FILE")
  fi
  # The password travels in the environment, which only root and the service user can read.
  if ! (cd "$APP_DIR/apps/api" && HOME=$STATE_DIR ADMIN_PASSWORD=$password runuser -u "$APP_USER" -- \
    /usr/bin/node --env-file="$ENV_FILE" dist/cli/create-admin.js --org "$ORG" --email "$ADMIN_EMAIL" --name "$ADMIN_NAME") >>"$LOG_FILE" 2>&1; then
    if [ -n "$ADMIN_PASSWORD_FILE" ]; then rm -f "$ADMIN_PASSWORD_FILE"; fi
    tail -n 10 "$LOG_FILE" >&2
    die "Could not create the administrator."
  fi
  note "email:    $ADMIN_EMAIL"
  if [ -n "$ADMIN_PASSWORD_FILE" ]; then
    note "password: in $ADMIN_PASSWORD_FILE (readable by root only)"
  else
    note "password: $password"
    note "This is the only time it is shown. Change it after signing in, and turn on two-step login."
  fi
}

summary() {
  local origin port
  origin=$(env_get WEB_ORIGIN)
  port=$(env_get PORT)
  port=${port:-4000}
  step "Done"
  note "Version:  $(cat "$APP_DIR/.installed-version")"
  note "Open:     $origin"
  if [[ $origin == http://localhost:* ]]; then
    note "          It only listens on this machine. From your computer:"
    note "          ssh -L $port:127.0.0.1:$port you@this-server     then open $origin"
    note "          For HTTPS, run this again with --domain or --origin."
  fi
  note "Logs:     journalctl -u crewharbor -f"
  note "Back up:  the VAULT_KEY line in $ENV_FILE, in your password manager. Without it, saved credentials"
  note "          cannot be read again. Database backups: docs/03-deployment.md, section 7."
}

main() {
  parse_args "$@"
  check_input
  check_system

  # Files are readable by default (the service user runs the code); secrets are created stricter.
  umask 022
  (umask 077 && : >>"$LOG_FILE")
  exec 9>/run/crewharbor-install.lock
  flock -n 9 || die "Another run of this installer is still going."
  trap 'printf "\nError: stopped unexpectedly at line %s. Details: %s\n" "$LINENO" "$LOG_FILE" >&2' ERR
  trap 'rm -rf "$APP_DIR.new" "$CONFIG_DIR"/.platform.env.*' EXIT

  install_packages
  create_user
  install_code
  if uses_local_postgres; then
    install_postgres
    write_settings
    prepare_database
  else
    write_settings
  fi
  start_service
  if [ -n "${DB_PORT:-}" ]; then finish_database; fi
  if [ -n "$DOMAIN" ]; then configure_caddy; fi
  create_admin
  summary
}

# On one line, so that `curl | bash` has read everything before it starts.
main "$@"; exit
