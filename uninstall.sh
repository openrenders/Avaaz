#!/usr/bin/env bash
set -Eeuo pipefail
local_bin="$HOME/.local/bin"
local_apps="$HOME/.local/share/applications"
local_icons="$HOME/.local/share/icons/hicolor/scalable/apps"
config_dir="$HOME/.config/avaaz"
config_file="$config_dir/install.conf"
data_dir="$HOME/.config/Avaaz"
purge_data=no
while (($#)); do
	case "$1" in
		--purge-data) purge_data=yes; shift ;;
		-h|--help)
			printf 'Usage: bash uninstall.sh [--purge-data]\n\nDefault: remove launchers and registration only.\n--purge-data: also remove Avaaz application settings/browser data after confirmation.\n'
			exit 0
			;;
		*) printf 'Unknown option: %s\n' "$1" >&2; exit 2 ;;
	esac
done
printf '\n\033[1;36mAvaaz uninstaller\033[0m\n'
printf 'This removes the Avaaz command, desktop entry, icon, and installation registration.\n'
printf 'Your Git checkout, source files, recordings, and shared NW.js installations are preserved.\n'
if [[ "$purge_data" == yes ]]; then
	printf '  \033[1;33m!\033[0m Also remove application data: %s\n' "$data_dir"
fi
printf '\nContinue? [y/N] '
read -r answer
[[ "$answer" =~ ^[Yy]$ ]] || { printf 'Uninstall cancelled.\n'; exit 0; }
rm -f -- "$local_bin/avaaz" "$local_apps/avaaz.desktop" "$local_icons/avaaz.svg"
if [[ "$purge_data" == yes ]]; then
	rm -rf -- "$data_dir"
fi
rm -f -- "$config_file"
rmdir "$config_dir" 2>/dev/null || true
if command -v update-desktop-database >/dev/null 2>&1; then
	update-desktop-database "$local_apps" >/dev/null 2>&1 || true
fi
printf '\n\033[1;32m✓ Avaaz integration has been removed.\033[0m\n'
printf '  Shared NW.js runtimes and your repository were not touched.\n'
