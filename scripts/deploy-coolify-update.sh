#!/usr/bin/env bash
#
# Rollt eine neue Crikket-Version auf dem Coolify-Droplet aus.
#
# Warum dieses Skript: Coolify schreibt die Image-Tags beim Neustart aus
# services.docker_compose_raw in der Coolify-DB neu. Ein reiner Redeploy
# startet daher den dort hinterlegten (gepinnten) Tag. Neue Versionen
# werden erst aktiv, wenn der Tag vorher per API umgestellt wird.
#
# Ablauf:
#   1. Backup (Compose, env, Coolify-Service-Zeile)
#   2. Images bauen (ewu-crikket-{server,web}:master-<sha>)
#   3. Tag per Coolify-API fuer migrate, server, web umstellen
#   4. Restart ueber die Coolify-API
#   5. Verifikation (HTTP, Container, Tickets, TARGETS)
#   Bei Fehlschlag: Rollback auf den vorherigen Tag + Restart.
#
# Aufruf auf dem Droplet:
#   CRIKKET_COOLIFY_TOKEN_FILE=/root/.config/crikket/coolify.token \
#     bash scripts/deploy-coolify-update.sh --sha <full-sha>
#
#   # Nur pruefen, nichts aendern:
#   CRIKKET_COOLIFY_TOKEN_FILE=/root/.config/crikket/coolify.token \
#     bash scripts/deploy-coolify-update.sh --sha <full-sha> --dry-run
#
# Benoetigte Umgebung (kein Secret im Skript):
#   CRIKKET_COOLIFY_TOKEN_FILE  Datei mit dem Coolify-API-Token (0600)
#   CRIKKET_SERVICE_UUID        Coolify-Service-UUID (siehe Runbook)
#   CRIKKET_SITE_URL            Oeffentliche URL (siehe Runbook)
# Optional:
#   CRIKKET_API_BASE            Default: http://127.0.0.1:8000/api/v1
#   CRIKKET_SERVICE_DIR         Default: /data/coolify/services/<service-uuid>
#   CRIKKET_STATIC_DIR          Wenn gesetzt: /crikket-capture.js aktualisieren
#   CRIKKET_BACKUP_DIR          Default: /root/ops-backups
#   CRIKKET_BUILD_DIR           Default: /root/crikket-build
#   CRIKKET_COOLIFY_DB_CONTAINER Default: coolify-db
#   CRIKKET_EXPECTED_TARGETS    Default: "rak-bfm rak-bp"
#   CRIKKET_BUILD=0             Builds ueberspringen (Images existieren schon)
set -euo pipefail

SERVICE_UUID="${CRIKKET_SERVICE_UUID:-}"
API_BASE="${CRIKKET_API_BASE:-http://127.0.0.1:8000/api/v1}"
BACKUP_DIR="${CRIKKET_BACKUP_DIR:-/root/ops-backups}"
BUILD_DIR="${CRIKKET_BUILD_DIR:-/root/crikket-build}"
SITE_URL="${CRIKKET_SITE_URL:-}"
COOLIFY_DB_CONTAINER="${CRIKKET_COOLIFY_DB_CONTAINER:-coolify-db}"
EXPECTED_TARGETS="${CRIKKET_EXPECTED_TARGETS:-rak-bfm rak-bp}"

DRY_RUN=0
SHA=""

log()  { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
info() { log "INFO   $*"; }
warn() { log "WARN   $*" >&2; }
die()  { log "FEHLER $*" >&2; exit 1; }

usage() {
  sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --sha)      SHA="${2:-}"; shift 2 ;;
    --dry-run)  DRY_RUN=1; shift ;;
    -h|--help)  usage 0 ;;
    *)          die "Unbekannte Option: $1 (--help fuer Hilfe)" ;;
  esac
done

[[ -n "$SHA" ]] || die "--sha <full-sha> ist erforderlich"
[[ "$SHA" =~ ^[0-9a-f]{7,40}$ ]] || die "--sha muss ein Git-SHA sein (7-40 Hex-Zeichen)"
SHORT_SHA="${SHA:0:7}"

[[ -n "$SERVICE_UUID" ]] || die "CRIKKET_SERVICE_UUID ist nicht gesetzt (Coolify-Service-UUID, siehe Runbook)"
[[ -n "$SITE_URL" ]] || die "CRIKKET_SITE_URL ist nicht gesetzt (oeffentliche URL, siehe Runbook)"

SERVICE_DIR="${CRIKKET_SERVICE_DIR:-/data/coolify/services/${SERVICE_UUID}}"
COMPOSE_FILE="${SERVICE_DIR}/docker-compose.yml"
ENV_FILE="${SERVICE_DIR}/.env"
PG_CONTAINER="postgres-${SERVICE_UUID}"
SERVER_CONTAINER="server-${SERVICE_UUID}"

TOKEN_FILE="${CRIKKET_COOLIFY_TOKEN_FILE:-}"
[[ -n "$TOKEN_FILE" ]] || die "CRIKKET_COOLIFY_TOKEN_FILE ist nicht gesetzt (Pfad zur Token-Datei)"
[[ -r "$TOKEN_FILE" ]] || die "Token-Datei nicht lesbar: $TOKEN_FILE"
[[ -f "$COMPOSE_FILE" ]] || die "Compose-Datei fehlt: $COMPOSE_FILE"

# --- API-Helfer -------------------------------------------------------------

api() {
  # api <METHOD> <PATH> [BODY]  -> schreibt Antwort nach $API_OUT, gibt HTTP-Code aus
  local method="$1" path="$2" body="${3:-}"
  local args=(-s -o "$API_OUT" -w '%{http_code}' -X "$method"
              -H "Authorization: Bearer $(cat "$TOKEN_FILE")")
  if [[ -n "$body" ]]; then
    printf '%s' "$body" > "$API_BODY"
    args+=(-H 'Content-Type: application/json' --data-binary "@$API_BODY")
  fi
  curl "${args[@]}" "${API_BASE}${path}" 2>/dev/null || echo "000"
}

# Fuehrt einen Schritt aus und wiederholt ihn bei Fehlschlag genau einmal.
# Bricht ab, wenn derselbe Schritt zweimal hintereinander fehlschlaegt.
retry_once() {
  local label="$1"; shift
  if "$@"; then
    return 0
  fi
  warn "$label fehlgeschlagen, ein Wiederholungsversuch"
  if "$@"; then
    return 0
  fi
  die "$label ist zweimal hintereinander fehlgeschlagen"
}

# --- Vorpruefungen ----------------------------------------------------------

check_images_local() {
  local tag="$1" missing=0
  for img in "ewu-crikket-server:${tag}" "ewu-crikket-web:${tag}"; do
    if ! docker image inspect "$img" >/dev/null 2>&1; then
      warn "Image fehlt lokal: $img"
      missing=1
    fi
  done
  return "$missing"
}

current_images() {
  # Liest die aktuell gepinnten Images der drei Sub-Services.
  local code
  code="$(api GET "/services/${SERVICE_UUID}/applications")"
  [[ "$code" == "200" ]] || { warn "Applications-Abruf HTTP $code"; return 1; }
  python3 - "$API_OUT" <<'PY'
import json, sys
apps = json.load(open(sys.argv[1]))
for a in apps:
    if a.get("name") in ("migrate", "server", "web"):
        print("%s\t%s\t%s" % (a["name"], a.get("uuid", ""), a.get("image") or ""))
PY
}

# --- Backup -----------------------------------------------------------------

do_backup() {
  local dir="$1"
  mkdir -p "$dir"
  chmod 700 "$dir"
  cp -a "$COMPOSE_FILE" "$dir/docker-compose.yml"
  cp -a "$ENV_FILE" "$dir/env"
  docker exec coolify-db psql -U coolify -d coolify -tA \
    -c "\copy (select * from services where uuid='${SERVICE_UUID}') to stdout with (format csv, header)" \
    > "$dir/coolify-services-row.csv"
  chmod 600 "$dir"/*
  info "Backup: $dir"
}

# --- Build ------------------------------------------------------------------

do_build() {
  local tag="$1"
  info "Baue Images mit Tag $tag"
  if [[ ! -d "$BUILD_DIR/apps" ]]; then
    die "Build-Verzeichnis unvollstaendig: $BUILD_DIR (Repo-Stand per git archive entpacken)"
  fi
  retry_once "Server-Build" docker build -f "$BUILD_DIR/apps/server/Dockerfile" \
    -t "ewu-crikket-server:${tag}" "$BUILD_DIR"
  retry_once "Web-Build" docker build -f "$BUILD_DIR/apps/web/Dockerfile" \
    -t "ewu-crikket-web:${tag}" "$BUILD_DIR"
}

# /crikket-capture.js wird von Caddy statisch aus einem Host-Verzeichnis
# ausgeliefert, nicht aus dem Image. Ohne diesen Schritt bleibt das Widget
# nach einem Web-Build auf dem alten Stand (siehe AGENTS.md).
do_capture_static() {
  local tag="$1"
  if [[ -z "${CRIKKET_STATIC_DIR:-}" ]]; then
    warn "CRIKKET_STATIC_DIR nicht gesetzt — /crikket-capture.js wird NICHT aktualisiert"
    warn "Das Widget bliebe auf dem alten Stand. Siehe AGENTS.md, Schritt 2."
    return 0
  fi
  local script="${BUILD_DIR}/scripts/update-capture-static.sh"
  [[ -f "$script" ]] || die "update-capture-static.sh fehlt in $BUILD_DIR"
  retry_once "capture-static" env "CRIKKET_STATIC_DIR=${CRIKKET_STATIC_DIR}" \
    sh "$script" "$tag"
}

# --- Tag setzen -------------------------------------------------------------

pin_images() {
  local tag="$1"
  local server_img="ewu-crikket-server:${tag}"
  local web_img="ewu-crikket-web:${tag}"
  local listing name uuid _old code img
  # Vorab in eine Variable lesen: current_images() schreibt in $API_OUT,
  # was sich sonst mit den PATCH-Aufrufen in der Schleife ueberschneiden wuerde.
  listing="$(current_images)" || return 1
  while IFS=$'\t' read -r name uuid _old; do
    [[ -n "$name" ]] || continue
    case "$name" in
      migrate|server) img="$server_img" ;;
      web)            img="$web_img" ;;
      *)              continue ;;
    esac
    code="$(api PATCH "/services/${SERVICE_UUID}/applications/${uuid}" "{\"image\":\"${img}\"}")"
    if [[ "$code" != "200" ]]; then
      warn "PATCH $name -> $img: HTTP $code ($(head -c 160 "$API_OUT" 2>/dev/null))"
      return 1
    fi
    info "Tag gesetzt: $name -> $img"
  done <<< "$listing"
}

# --- Restart ----------------------------------------------------------------

do_restart() {
  local code
  code="$(api POST "/services/${SERVICE_UUID}/restart")"
  if [[ "$code" != "200" ]]; then
    warn "Restart HTTP $code ($(head -c 160 "$API_OUT" 2>/dev/null))"
    return 1
  fi
  info "Restart angefordert"
}

# --- Verifikation -----------------------------------------------------------

wait_http() {
  local url="$1" want="$2" tries="${3:-30}" i code
  for ((i = 1; i <= tries; i++)); do
    code="$(curl -s -o /dev/null -w '%{http_code}' -L --max-time 10 "$url" 2>/dev/null || echo 000)"
    [[ "$code" == "$want" ]] && { info "HTTP $url -> $code"; return 0; }
    sleep 4
  done
  warn "HTTP $url lieferte zuletzt $code (erwartet $want)"
  return 1
}

verify() {
  local fails=0

  wait_http "$SITE_URL" 200 30 || fails=1
  wait_http "${SITE_URL}/login" 200 15 || fails=1

  for c in "$SERVER_CONTAINER" "$PG_CONTAINER"; do
    if docker inspect "$c" --format '{{.State.Health.Status}}' 2>/dev/null | grep -q healthy; then
      info "healthy: $c"
    else
      warn "nicht healthy: $c"; fails=1
    fi
  done

  # migrate muss mit 0 beendet sein
  local mig_exit
  mig_exit="$(docker inspect "migrate-${SERVICE_UUID}" --format '{{.State.ExitCode}}' 2>/dev/null || echo '?')"
  if [[ "$mig_exit" == "0" ]]; then
    info "migrate Exit 0"
  else
    warn "migrate ExitCode=$mig_exit"; fails=1
  fi

  # Ticketanzahl darf nicht sinken
  local tickets
  tickets="$(docker exec "$PG_CONTAINER" psql -U postgres -d crikket -tA \
             -c 'select count(*) from bug_report' 2>/dev/null | tr -d '[:space:]')"
  if [[ -n "$tickets" && "$tickets" =~ ^[0-9]+$ ]]; then
    if [[ -n "${BASE_TICKETS:-}" && "$tickets" -lt "$BASE_TICKETS" ]]; then
      warn "Ticketanzahl gesunken: $BASE_TICKETS -> $tickets"; fails=1
    else
      info "Tickets: $tickets (vorher ${BASE_TICKETS:-?})"
    fi
  else
    warn "Ticketanzahl nicht lesbar"; fails=1
  fi

  # TARGETS muessen unveraendert genau rak-bfm und rak-bp sein
  local targets
  targets="$(docker inspect "$SERVER_CONTAINER" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null \
             | grep '^CRIKKET_NOTIFY_WEBHOOK_TARGETS=' | sed 's/^[^=]*=//')"
  if [[ -z "$targets" ]]; then
    warn "TARGETS nicht im Container gefunden"; fails=1
  else
    local names
    names="$(printf '%s' "$targets" | python3 -c 'import json,sys; print(" ".join(t["name"] for t in json.load(sys.stdin)))' 2>/dev/null || echo '')"
    if [[ "$names" == "$EXPECTED_TARGETS" ]]; then
      info "TARGETS: $names"
    else
      warn "TARGETS abweichend: '$names' (erwartet '$EXPECTED_TARGETS')"; fails=1
    fi
  fi

  return "$fails"
}

# --- Hauptablauf ------------------------------------------------------------

main() {
  local ts backup previous
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  backup="${BACKUP_DIR}/crikket-update-${SHORT_SHA}-${ts}"

  API_OUT="$(mktemp)"; API_BODY="$(mktemp)"
  trap 'rm -f "$API_OUT" "$API_BODY"' EXIT

  local mode_label=""
  [[ "$DRY_RUN" == "1" ]] && mode_label=" (dry-run)"
  info "Crikket-Update auf Tag master-${SHORT_SHA}${mode_label}"
  [[ "$DRY_RUN" == "1" ]] && info "DRY-RUN: es werden keine Aenderungen vorgenommen"

  # Ausgangszustand
  previous="$(current_images)" || die "aktuellen Tag-Stand nicht lesbar"
  info "Aktuell gepinnte Images:"
  printf '%s\n' "$previous" | while IFS=$'\t' read -r n u i; do info "  $n -> $i"; done

  BASE_TICKETS="$(docker exec "$PG_CONTAINER" psql -U postgres -d crikket -tA \
                  -c 'select count(*) from bug_report' 2>/dev/null | tr -d '[:space:]' || echo '')"

  # Images vorhanden?
  if ! check_images_local "master-${SHORT_SHA}"; then
    if [[ "${CRIKKET_BUILD:-1}" == "0" ]]; then
      die "Images fehlen und CRIKKET_BUILD=0 gesetzt"
    fi
    if [[ "$DRY_RUN" == "1" ]]; then
      warn "Images fuer master-${SHORT_SHA} fehlen — ein echter Lauf wuerde jetzt bauen"
    else
      do_build "master-${SHORT_SHA}"
      do_capture_static "master-${SHORT_SHA}"
    fi
  else
    info "Images fuer master-${SHORT_SHA} bereits vorhanden"
  fi

  if [[ "$DRY_RUN" == "1" ]]; then
    info "DRY-RUN: Backup wuerde nach $backup geschrieben"
    info "DRY-RUN: PATCH fuer migrate/server -> ewu-crikket-server:master-${SHORT_SHA}"
    info "DRY-RUN: PATCH fuer web -> ewu-crikket-web:master-${SHORT_SHA}"
    info "DRY-RUN: Restart ueber ${API_BASE}/services/${SERVICE_UUID}/restart"
    info "DRY-RUN: Verifikation wuerde pruefen: ${SITE_URL} 200, /login 200,"
    info "DRY-RUN:   server+postgres healthy, migrate Exit 0,"
    info "DRY-RUN:   Tickets >= ${BASE_TICKETS:-?}, TARGETS == '${EXPECTED_TARGETS}'"
    local cur_code
    cur_code="$(curl -s -o /dev/null -w '%{http_code}' -L --max-time 10 "$SITE_URL" 2>/dev/null || echo 000)"
    info "DRY-RUN: aktueller HTTP-Status ${SITE_URL} -> $cur_code"
    info "DRY-RUN beendet, keine Aenderung vorgenommen"
    return 0
  fi

  do_backup "$backup" || die "Backup fehlgeschlagen"

  retry_once "Tag setzen" pin_images "master-${SHORT_SHA}"
  retry_once "Restart" do_restart

  if verify; then
    info "Update auf master-${SHORT_SHA} erfolgreich"
    return 0
  fi

  warn "Verifikation fehlgeschlagen — Rollback auf vorherigen Tag"
  local old_server old_web
  old_server="$(printf '%s\n' "$previous" | awk -F'\t' '$1=="server"{print $3}')"
  old_web="$(printf '%s\n' "$previous" | awk -F'\t' '$1=="web"{print $3}')"
  [[ -n "$old_server" && -n "$old_web" ]] || die "Vorherige Tags unbekannt, Rollback nicht moeglich"

  local name uuid _old code img
  while IFS=$'\t' read -r name uuid _old; do
    [[ -n "$name" ]] || continue
    case "$name" in
      migrate|server) img="$old_server" ;;
      web)            img="$old_web" ;;
      *)              continue ;;
    esac
    code="$(api PATCH "/services/${SERVICE_UUID}/applications/${uuid}" "{\"image\":\"${img}\"}")"
    [[ "$code" == "200" ]] && info "Rollback: $name -> $img" || warn "Rollback PATCH $name: HTTP $code"
  done <<< "$previous"

  do_restart || warn "Rollback-Restart fehlgeschlagen"
  if wait_http "$SITE_URL" 200 30; then
    warn "Rollback erfolgreich, Crikket laeuft wieder"
  else
    warn "Rollback durchgefuehrt, aber ${SITE_URL} antwortet nicht mit 200 — manuell pruefen"
  fi
  die "Update abgebrochen und zurueckgerollt"
}

main "$@"
