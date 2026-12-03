#!/usr/bin/env bash
set -Eeuo pipefail
repo_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
local_bin="$HOME/.local/bin"
local_share="$HOME/.local/share"
local_apps="$local_share/applications"
local_icons="$local_share/icons/hicolor/scalable/apps"
config_dir="$HOME/.config/avaaz"
config_file="$config_dir/install.conf"
nw_root="$local_share/nwjs"

say() { printf '\n\033[1;36m%s\033[0m\n' "$*"; }
ok() { printf '  \033[1;32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[1;33m!\033[0m %s\n' "$*"; }
die() { printf '\n  \033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[[ -f "$repo_dir/icon.svg" ]] || die "Application icon not found: $repo_dir/icon.svg"
mkdir -p "$local_bin" "$local_apps" "$local_icons" "$config_dir"

find_nw_runtime() {
	local candidate
	for candidate in nw-dev nw nwjs; do
		if command -v "$candidate" >/dev/null 2>&1; then
			command -v "$candidate"
			return 0
		fi
	done
	return 1
}

say 'Welcome to the Avaaz installer'
printf '  Project location: %s\n' "$repo_dir"
nw_command=''
nw_source=''
if nw_command="$(find_nw_runtime)"; then
	case "$(basename -- "$nw_command")" in
		nw-dev) nw_source='existing nw-dev launcher' ;;
		nw) nw_source='existing NW.js installation' ;;
		nwjs) nw_source='existing NW.js installation' ;;
	esac
	ok "Found $nw_source: $nw_command"
	ok 'No NW.js download is necessary.'
else
	for name in curl tar sha256sum grep sed sort tail; do
		command -v "$name" >/dev/null 2>&1 || die "Required command not found: $name"
	done
	say 'NW.js was not found; installing a shared user-local copy'
	case "$(uname -m)" in
		x86_64|amd64) nw_arch='linux-x64' ;;
		aarch64|arm64) nw_arch='linux-arm64' ;;
		*) die "Unsupported architecture: $(uname -m)" ;;
	esac
	printf '  Checking the official NW.js download directory...\n'
	latest_version="$(curl -fsSL https://dl.nwjs.io/ | grep -oE 'href="v[0-9]+(\.[0-9]+)+/"' | sed -E 's/^href="v([^/]+)"$/\1/' | sort -Vu | tail -n 1)"
	[[ -n "$latest_version" ]] || die 'Could not determine the latest stable NW.js version.'
	archive="nwjs-sdk-v$latest_version-$nw_arch.tar.gz"
	base_url="https://dl.nwjs.io/v$latest_version"
	temp_dir="$(mktemp -d)"
	staging_dir=''
	cleanup() {
		rm -rf -- "$temp_dir"
		[[ -z "$staging_dir" ]] || rm -rf -- "$staging_dir"
	}
	trap cleanup EXIT
	printf '  Downloading NW.js SDK %s...\n' "$latest_version"
	curl -fL --progress-bar "$base_url/$archive" -o "$temp_dir/$archive"
	curl -fsSL "$base_url/SHASUMS256.txt" -o "$temp_dir/SHASUMS256.txt"
	(cd "$temp_dir" && grep -F " $archive" SHASUMS256.txt | sha256sum -c -) || die 'NW.js checksum verification failed.'
	version_dir="$nw_root/versions/$latest_version"
	mkdir -p "$nw_root/versions"
	staging_dir="$(mktemp -d "$nw_root/.install-$latest_version.XXXXXX")"
	tar -xzf "$temp_dir/$archive" -C "$staging_dir" --strip-components=1
	[[ -x "$staging_dir/nw" ]] || die 'The archive does not contain the expected nw executable.'
	if [[ -e "$version_dir" ]]; then
		mv "$version_dir" "$version_dir.backup.$(date +%s)"
	fi
	mv "$staging_dir" "$version_dir"
	staging_dir=''
	ln -sfn "versions/$latest_version" "$nw_root/current"
	cat > "$local_bin/nw" <<'NW_WRAPPER'
#!/usr/bin/env bash
exec "$HOME/.local/share/nwjs/current/nw" "$@"
NW_WRAPPER
	chmod 755 "$local_bin/nw"
	nw_command="$local_bin/nw"
	nw_source="Avaaz-managed shared NW.js SDK $latest_version"
	ok "Installed NW.js to $version_dir"
	ok "Shared command available at $local_bin/nw"
fi

{
	printf 'AVAAZ_REPO_DIR=%q\n' "$repo_dir"
	printf 'AVAAZ_NW_COMMAND=%q\n' "$nw_command"
	printf 'AVAAZ_NW_SOURCE=%q\n' "$nw_source"
	if [[ "$nw_source" == Avaaz-managed* ]]; then
		printf 'AVAAZ_NW_MANAGED=yes\n'
	else
		printf 'AVAAZ_NW_MANAGED=no\n'
	fi
} > "$config_file.tmp"
mv "$config_file.tmp" "$config_file"

cat > "$local_bin/avaaz" <<'AVAAZ_LAUNCHER'
#!/usr/bin/env bash
set -Eeuo pipefail
config_file="$HOME/.config/avaaz/install.conf"
[[ -r "$config_file" ]] || { printf 'Avaaz is not registered. Run bash install.sh from its project directory.\n' >&2; exit 1; }
# Generated configuration contains shell-quoted values.
# shellcheck disable=SC1090
source "$config_file"
repo_dir="$AVAAZ_REPO_DIR"
nw_command="$AVAAZ_NW_COMMAND"
if (($#)); then command_name="$1"; else command_name=launch; fi
case "$command_name" in
	launch|open)
		[[ -d "$repo_dir" ]] || { printf 'Avaaz directory not found: %s\nRun bash install.sh from its new location.\n' "$repo_dir" >&2; exit 1; }
		exec "$nw_command" "$repo_dir"
		;;
	serve)
		shift || true
		exec bash "$repo_dir/serve.sh" "$@"
		;;
	update)
		[[ -d "$repo_dir/.git" ]] || { printf 'This Avaaz copy is not a Git checkout.\n' >&2; exit 1; }
		[[ -z "$(git -C "$repo_dir" status --porcelain)" ]] || { printf 'There are local changes. Commit or stash them before updating.\n' >&2; exit 1; }
		branch="$(git -C "$repo_dir" branch --show-current)"
		[[ -n "$branch" ]] || { printf 'Cannot update a detached checkout.\n' >&2; exit 1; }
		printf 'Checking for updates on %s...\n' "$branch"
		git -C "$repo_dir" fetch --prune
		git -C "$repo_dir" merge --ff-only "@{u}"
		printf '\nIf installation scripts changed, rerun bash install.sh from:\n%s\n' "$repo_dir"
		;;
	status)
		printf 'Avaaz location: %s\nNW.js command: %s\nNW.js source: %s\n' "$repo_dir" "$nw_command" "$AVAAZ_NW_SOURCE"
		if [[ -d "$repo_dir/.git" ]]; then
			printf 'Git branch: %s\n' "$(git -C "$repo_dir" branch --show-current)"
			git -C "$repo_dir" status --short
		fi
		;;
	*) printf 'Usage: avaaz [launch|serve|update|status]\n' >&2; exit 2 ;;
esac
AVAAZ_LAUNCHER
chmod 755 "$local_bin/avaaz"

install -m 644 "$repo_dir/icon.svg" "$local_icons/avaaz.svg"

cat > "$local_apps/avaaz.desktop" <<DESKTOP
[Desktop Entry]
Version=1.0
Type=Application
Name=Avaaz
Comment=Multitrack audio editor
Exec="$local_bin/avaaz" launch
Icon=$local_icons/avaaz.svg
Terminal=false
Categories=AudioVideo;Audio;AudioVideoEditing;
StartupNotify=true
StartupWMClass=Avaaz
DESKTOP
if command -v update-desktop-database >/dev/null 2>&1; then
	update-desktop-database "$local_apps" >/dev/null 2>&1 || true
fi
ok "Registered command: $local_bin/avaaz"
ok "Desktop launcher: $local_apps/avaaz.desktop"
ok "Installed icon: $local_icons/avaaz.svg"
ok "NW.js: $nw_command ($nw_source)"
say 'Installation complete'
printf '  Launch Avaaz: avaaz\n  Browser version: avaaz serve\n  Check installation: avaaz status\n  Update Git checkout: avaaz update\n'
if [[ ":$PATH:" != *":$local_bin:"* ]]; then
	warn "$local_bin is not currently on PATH. Add this to your shell profile:"
	printf '  export PATH="$HOME/.local/bin:$PATH"\n'
fi
