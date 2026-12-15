#!/bin/sh
#
# Yoal bootstrap. Downloads Bun and the repository, then hands over to the Bun installer
# (scripts/install/main.ts) which does all system setup, builds, service installation and
# health checks. Keep this file small: it must run before anything else exists on the host.
#
#   curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh
#   curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- --canary
#   curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- --check
#
# By default it installs the newest stable release (the GitHub release marked Latest) and the
# host follows the stable channel. --canary installs the head of main instead and the host
# follows canary, which gets every release (docs/OPS.md §4.1, *Release channels*).
#
# --check verifies the prerequisites and changes nothing: no download, no apt, no files (D320).
#
# Environment:
#   YOAL_REPO           GitHub repo (default KieranHolroyd/yoal)
#   YOAL_CHANNEL        stable or canary (default: the host's current channel, else stable)
#   YOAL_REF            git ref/tag/branch to build (default: newest stable tag, or main on canary)
#   YOAL_GITHUB_TOKEN   token for a private repo
#   YOAL_BUN_VERSION    Bun version (default 1.4.4)
#   YOAL_SOURCE_DIR     use an existing checkout instead of downloading
#   YOAL_YES=1          non-interactive installer
#   YOAL_CHECK_SKIP     with --check: comma-separated checks to skip (os, arch, root, distro,
#                       systemd, apt, tools, disk, memory, ports, network)
#
set -eu

REPO="${YOAL_REPO:-KieranHolroyd/yoal}"
BUN_VERSION="${YOAL_BUN_VERSION:-1.4.4}"
OPT_DIR="${YOAL_OPT_DIR:-/opt/yoal}"
BUN_DIR="${YOAL_BUN_DIR:-$OPT_DIR/runtime}"
BUN="$BUN_DIR/bin/bun"

say() { printf '\033[1mYoal\033[0m %s\n' "$*"; }
die() { printf '\033[31mYoal bootstrap:\033[0m %s\n' "$*" >&2; exit 1; }

CHECK=0
SKIP_DEPS=0
for arg in "$@"; do
	case "$arg" in
		--check) CHECK=1 ;;
		--skip-deps) SKIP_DEPS=1 ;;
	esac
done
[ "${YOAL_SKIP_DEPS:-}" != "1" ] || SKIP_DEPS=1

# --- preflight: OS, architecture, root ---------------------------------------
# Runs before anything is downloaded or installed, so a host Yoal cannot run on is refused
# without a trace. Releases (the signed updater artifacts, node bundles, yoal-pool and the cloud
# shell image) are built for linux/amd64 only, so an arm64 host could install but never update.
os_problem() {
	case "$(uname -s)" in
		Linux) ;;
		*) echo "Yoal installs on Linux only (this is $(uname -s))" ;;
	esac
}
arch_problem() {
	case "$(uname -m)" in
		x86_64 | amd64) ;;
		aarch64 | arm64) echo "arm64 is not supported: Yoal ships linux/amd64 (x86_64) builds only" ;;
		*) echo "unsupported architecture $(uname -m): Yoal ships linux/amd64 (x86_64) builds only" ;;
	esac
}
root_problem() {
	[ "$(id -u)" -eq 0 ] || echo "run as root (curl … | sudo sh)"
}

# The newest stable release's tag, or nothing. Shared by the install and by --check.
latest_stable_tag() {
	if [ -n "${YOAL_GITHUB_TOKEN:-}" ]; then
		latest="$(curl -fsSL --compressed --retry 3 --retry-delay 2 \
			-H "Authorization: Bearer $YOAL_GITHUB_TOKEN" \
			-H "Accept: application/vnd.github+json" \
			"https://api.github.com/repos/$REPO/releases/latest")" || latest=""
	else
		latest="$(curl -fsSL --compressed --retry 3 --retry-delay 2 \
			-H "Accept: application/vnd.github+json" \
			"https://api.github.com/repos/$REPO/releases/latest")" || latest=""
	fi
	printf '%s' "$latest" | sed -n 's/^ *"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1
}

# --- release channel --------------------------------------------------------
# --canary wins, then YOAL_CHANNEL, then what this host already follows, then stable.
resolve_channel() {
	CHANNEL="${YOAL_CHANNEL:-}"
	for arg in "$@"; do
		case "$arg" in --canary) CHANNEL="canary" ;; esac
	done
	if [ -z "$CHANNEL" ] && [ -r /var/lib/yoal-update/channel ]; then
		CHANNEL="$(tr -d '[:space:]' < /var/lib/yoal-update/channel)"
	fi
	if [ -z "$CHANNEL" ] && [ -r /etc/yoal/yoal.env ]; then
		CHANNEL="$(sed -n 's/^YOAL_UPDATE_CHANNEL=//p' /etc/yoal/yoal.env | tail -n 1 | tr -d "\"' ")"
	fi
	CHANNEL="${CHANNEL:-stable}"
}

# --- --check: verify the prerequisites, change nothing ----------------------
# Every check runs even after one fails, so one pass lists everything to fix. Exit 0 when nothing
# failed (warnings allowed), 1 otherwise. It never writes a file, installs a package or downloads
# anything but two small GitHub API answers.
run_checks() {
	fails=0
	warns=0
	if [ -t 1 ]; then
		c_ok='\033[32m' c_warn='\033[33m' c_fail='\033[31m' c_dim='\033[2m' c_off='\033[0m'
	else
		c_ok='' c_warn='' c_fail='' c_dim='' c_off=''
	fi
	pass() { printf '  %b[ok]%b   %s: %s\n' "$c_ok" "$c_off" "$1" "$2"; }
	warn() { printf '  %b[warn]%b %s: %s\n' "$c_warn" "$c_off" "$1" "$2"; warns=$((warns + 1)); }
	bad() { printf '  %b[fail]%b %s: %s\n' "$c_fail" "$c_off" "$1" "$2"; fails=$((fails + 1)); }
	info() { printf '  %b[info]%b %s\n' "$c_dim" "$c_off" "$1"; }
	skipped() {
		case ",${YOAL_CHECK_SKIP:-}," in
			*",$1,"* | *",all,"*)
				printf '  %b[skip]%b %s: skipped (YOAL_CHECK_SKIP)\n' "$c_dim" "$c_off" "$1"
				return 0
				;;
		esac
		return 1
	}

	say "checking this host (--check changes nothing)"

	skipped os || {
		problem="$(os_problem)"
		if [ -n "$problem" ]; then bad os "$problem"; else pass os "Linux"; fi
	}
	skipped arch || {
		problem="$(arch_problem)"
		if [ -n "$problem" ]; then bad arch "$problem"; else pass arch "$(uname -m)"; fi
	}
	skipped root || {
		problem="$(root_problem)"
		if [ -n "$problem" ]; then bad root "$problem"; else pass root "running as root"; fi
	}

	skipped distro || {
		os_id=""
		os_version=""
		if [ -r /etc/os-release ]; then
			os_id="$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"' | head -n 1)"
			os_version="$(sed -n 's/^VERSION_ID=//p' /etc/os-release | tr -d '"' | head -n 1)"
		fi
		case "$os_id" in
			debian)
				if [ "${os_version%%.*}" -ge 13 ] 2>/dev/null; then pass distro "Debian $os_version"; else warn distro "Debian ${os_version:-unknown}: documented on Debian 13 or later"; fi
				;;
			ubuntu)
				major="${os_version%%.*}"
				if [ "$major" -ge 24 ] 2>/dev/null; then pass distro "Ubuntu $os_version"; else warn distro "Ubuntu ${os_version:-unknown}: documented on Ubuntu 24.04 or later"; fi
				;;
			*)
				if [ "${YOAL_FORCE_OS:-}" = "1" ]; then
					warn distro "unsupported OS \"${os_id:-unknown}\" (YOAL_FORCE_OS=1 overrides the installer's check)"
				else
					bad distro "unsupported OS \"${os_id:-unknown}\": Debian or Ubuntu is required (YOAL_FORCE_OS=1 to override)"
				fi
				;;
		esac
	}

	skipped systemd || {
		if [ -d /run/systemd/system ]; then pass systemd "running"; else bad systemd "systemd is not running (/run/systemd/system is missing); Yoal runs as systemd units"; fi
	}

	skipped apt || {
		if command -v apt-get >/dev/null 2>&1; then
			pass apt "apt-get available"
		elif [ "$SKIP_DEPS" -eq 1 ]; then
			warn apt "no apt-get; with --skip-deps, Caddy and Podman must already be installed"
		else
			bad apt "no apt-get: the installer installs Caddy and Podman with it (or pass --skip-deps)"
		fi
	}

	skipped tools || {
		need=""
		for cmd in curl tar; do
			command -v "$cmd" >/dev/null 2>&1 || need="$need $cmd"
		done
		if [ ! -x "$BUN" ] && ! has_unzip_tool; then need="$need unzip"; fi
		if [ -z "$need" ]; then
			pass tools "curl, tar and an unzip tool are present"
		elif command -v apt-get >/dev/null 2>&1; then
			warn tools "missing:$need (the bootstrap installs them with apt-get)"
		else
			bad tools "missing:$need and apt-get is unavailable to install them"
		fi
	}

	skipped disk || {
		available_kb="$(df -Pk / 2>/dev/null | awk 'NR == 2 { print $4 }')"
		if [ -z "$available_kb" ]; then
			warn disk "could not read the free space on /"
		elif [ "$available_kb" -lt 2000000 ]; then
			bad disk "$((available_kb / 1024)) MB free on /; at least 2 GB is required"
		else
			pass disk "$((available_kb / 1024 / 1024)) GB free on /"
		fi
	}

	skipped memory || {
		mem_kb=""
		[ ! -r /proc/meminfo ] || mem_kb="$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)"
		if [ -z "$mem_kb" ]; then
			warn memory "could not read /proc/meminfo"
		elif [ "$mem_kb" -lt 1900000 ]; then
			warn memory "$((mem_kb / 1024)) MB RAM; Yoal is sized for 4 GB (2 GB at least)"
		else
			pass memory "$((mem_kb / 1024)) MB RAM"
		fi
	}

	skipped ports || {
		if command -v ss >/dev/null 2>&1; then
			for port in 80 443; do
				holder="$(ss -Hltnp "sport = :$port" 2>/dev/null | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | head -n 1)"
				listening="$(ss -Hltn "sport = :$port" 2>/dev/null | head -n 1)"
				if [ -z "$listening" ]; then
					pass ports "port $port is free"
				elif [ "$holder" = "caddy" ]; then
					pass ports "port $port is held by Caddy (an existing install's proxy)"
				else
					bad ports "port $port is in use by ${holder:-another process}; Caddy needs ports 80 and 443"
				fi
			done
		else
			warn ports "ss is not installed, so ports 80 and 443 were not checked"
		fi
	}

	skipped network || {
		if ! command -v curl >/dev/null 2>&1; then
			warn network "curl is missing, so GitHub reachability was not checked"
		elif ! curl -fsS -o /dev/null --max-time 15 https://api.github.com/ 2>/dev/null; then
			bad network "cannot reach https://api.github.com (the bootstrap downloads Bun and the source from GitHub)"
		elif [ -n "${YOAL_SOURCE_DIR:-}" ] || [ -n "${YOAL_REF:-}" ] || [ "$CHANNEL" = "canary" ]; then
			pass network "GitHub is reachable"
		else
			tag="$(latest_stable_tag 2>/dev/null)"
			if [ -n "$tag" ]; then
				pass network "GitHub is reachable; the newest stable release is $tag"
			else
				bad network "no stable release of $REPO found; pass --canary to install main, or set YOAL_REF"
			fi
		fi
	}

	if [ -r /etc/yoal/yoal.env ]; then
		info "existing install: /etc/yoal/yoal.env is present, so the installer keeps its settings and data"
	fi
	info "channel: $CHANNEL"

	if [ -n "${YOAL_SOURCE_DIR:-}" ] && [ -x "$BUN" ] && grep -q -- "has('--check')" "$YOAL_SOURCE_DIR/scripts/install/main.ts" 2>/dev/null; then
		say "checking domains, DNS and the Cloudflare token with the Bun installer"
		"$BUN" run "$YOAL_SOURCE_DIR/scripts/install/main.ts" "$@" || fails=$((fails + 1))
	else
		info "domains, DNS and the Cloudflare token are checked by the installer's own preflight; --dry-run shows the full plan"
	fi

	if [ "$fails" -gt 0 ]; then
		say "$fails check(s) failed, $warns warning(s). Nothing was changed."
		exit 1
	fi
	say "all checks passed ($warns warning(s)). Nothing was changed."
	exit 0
}

has_unzip_tool() {
	command -v unzip >/dev/null 2>&1 || command -v bsdtar >/dev/null 2>&1 || command -v python3 >/dev/null 2>&1
}

resolve_channel "$@"
case "$CHANNEL" in
	stable | canary) ;;
	*) die "YOAL_CHANNEL must be stable or canary (got $CHANNEL)" ;;
esac

[ "$CHECK" -eq 0 ] || run_checks "$@"

for check in os_problem arch_problem root_problem; do
	problem="$("$check")"
	[ -z "$problem" ] || die "$problem"
done
ARCH="x64"

extract_zip() {
	if command -v unzip >/dev/null 2>&1; then
		unzip -q "$1" -d "$2"
	elif command -v bsdtar >/dev/null 2>&1; then
		bsdtar -xf "$1" -C "$2"
	else
		python3 -m zipfile -e "$1" "$2"
	fi
}

missing=""
for cmd in curl tar; do
	command -v "$cmd" >/dev/null 2>&1 || missing="$missing $cmd"
done
if [ ! -x "$BUN" ] && ! has_unzip_tool; then
	missing="$missing unzip"
fi
if [ -n "$missing" ]; then
	command -v apt-get >/dev/null 2>&1 || die "missing:$missing and apt-get is unavailable"
	say "installing:$missing"
	apt-get update -qq -o Acquire::Languages=none
	# $missing is a space-separated package list and must split into words.
	# shellcheck disable=SC2086
	DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
		-o Dpkg::Options::=--force-unsafe-io -o Acquire::Languages=none \
		ca-certificates $missing
	export YOAL_APT_UPDATED=1
fi

# --- Bun + repository (downloaded in parallel when both are needed) -------
# The branch source builds track (meta.json `ref`); a stable install also records its tag.
TRACK_REF="${YOAL_REF:-main}"
TAG=""
WORK_TMP="$(mktemp -d)"
trap 'rm -rf "$WORK_TMP"' EXIT HUP INT TERM

BUN_PID=""
if [ -x "$BUN" ]; then
	HAVE="$("$BUN" --version 2>/dev/null || true)"
	say "using Bun $HAVE at $BUN"
else
	say "downloading Bun v$BUN_VERSION for linux-$ARCH"
	(
		bun_tmp="$WORK_TMP/bun"
		mkdir -p "$bun_tmp"
		url="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${ARCH}.zip"
		curl -fsSL --retry 3 --retry-delay 2 -o "$bun_tmp/bun.zip" "$url" || exit 1
		extract_zip "$bun_tmp/bun.zip" "$bun_tmp" || exit 1
		bin="$(find "$bun_tmp" -type f -name bun | head -n 1)"
		[ -n "$bin" ] || exit 1
		install -d -m 0755 "$BUN_DIR/bin"
		install -m 0755 "$bin" "$BUN"
	) &
	BUN_PID=$!
fi

if [ -n "${YOAL_SOURCE_DIR:-}" ]; then
	[ -f "$YOAL_SOURCE_DIR/scripts/install/main.ts" ] || die "YOAL_SOURCE_DIR does not look like Yoal"
	SRC="$YOAL_SOURCE_DIR"
	DOWNLOADED_SOURCE=0
	say "using source at $SRC"
else
	DOWNLOADED_SOURCE=1
	if [ -n "${YOAL_REF:-}" ]; then
		REF="$YOAL_REF"
	elif [ "$CHANNEL" = "canary" ]; then
		REF="main"
	else
		say "finding the newest stable release of $REPO"
		TAG="$(latest_stable_tag)"
		[ -n "$TAG" ] || die "no stable release of $REPO found; pass --canary to install main, or set YOAL_REF"
		REF="$TAG"
	fi
	say "downloading $REPO@$REF ($CHANNEL)"
	if [ -n "${YOAL_GITHUB_TOKEN:-}" ]; then
		curl -fsSL --retry 3 --retry-delay 2 \
			-H "Authorization: Bearer $YOAL_GITHUB_TOKEN" \
			-H "Accept: application/vnd.github+json" \
			"https://api.github.com/repos/$REPO/tarball/$REF" \
			-o "$WORK_TMP/repo.tar.gz" || die "failed to download repository (token/ref?)"
	else
		curl -fsSL --retry 3 --retry-delay 2 \
			"https://codeload.github.com/$REPO/tar.gz/$REF" \
			-o "$WORK_TMP/repo.tar.gz" || die "failed to download repository"
	fi
	mkdir -p "$WORK_TMP/src"
	tar -xzf "$WORK_TMP/repo.tar.gz" -C "$WORK_TMP/src" --strip-components=1
	rm -f "$WORK_TMP/repo.tar.gz"
	[ -f "$WORK_TMP/src/scripts/install/main.ts" ] || die "repository archive is missing the installer"
	SRC="$WORK_TMP/src"
fi

if [ -n "$BUN_PID" ]; then
	wait "$BUN_PID" || die "failed to download and install Bun v$BUN_VERSION"
	rm -rf "$WORK_TMP/bun"
	say "installed Bun $("$BUN" --version) at $BUN"
fi

# Keep $WORK_TMP alive when it holds the downloaded source tree; clean it only if unused.
if [ "$DOWNLOADED_SOURCE" -eq 0 ]; then
	rm -rf "$WORK_TMP"
	trap - EXIT HUP INT TERM
fi

# --- hand over ------------------------------------------------------------
export YOAL_SOURCE_DIR="$SRC"
export YOAL_INSTALL_DOWNLOADED_SOURCE="${YOAL_INSTALL_DOWNLOADED_SOURCE:-$DOWNLOADED_SOURCE}"
export YOAL_REPO="$REPO"
export YOAL_INSTALL_CHANNEL="$CHANNEL"
export YOAL_SOURCE_REF="$TRACK_REF"
if [ -n "$TAG" ]; then export YOAL_SOURCE_TAG="$TAG"; fi
say "starting the Bun installer"
if [ -t 0 ] || [ -t 1 ]; then
	exec "$BUN" run "$SRC/scripts/install/main.ts" "$@" < /dev/tty
fi
exec "$BUN" run "$SRC/scripts/install/main.ts" "$@"
