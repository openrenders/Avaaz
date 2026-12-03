#!/usr/bin/env bash
set -Eeuo pipefail
project_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
port=8000
open_browser=yes
while (($#)); do
	case "$1" in
		--port|-p) (($# >= 2)) || { printf 'Missing port value.\n' >&2; exit 2; }; port="$2"; shift 2 ;;
		--no-browser) open_browser=no; shift ;;
		-h|--help) printf 'Usage: bash serve.sh [--port PORT] [--no-browser]\n'; exit 0 ;;
		*) printf 'Unknown option: %s\n' "$1" >&2; exit 2 ;;
	esac
done
[[ "$port" =~ ^[0-9]+$ ]] && ((port >= 1 && port <= 65535)) || { printf 'Invalid port: %s\n' "$port" >&2; exit 2; }
if command -v python3 >/dev/null 2>&1; then
	server_name='Python 3'
	while ! python3 -c 'import socket,sys; s=socket.socket(); s.bind(("127.0.0.1",int(sys.argv[1]))); s.close()' "$port" >/dev/null 2>&1; do
		((port < 65535)) || { printf 'No available port found.\n' >&2; exit 1; }
		((port += 1))
	done
	url="http://127.0.0.1:$port/"
	printf '\n\033[1;36mAvaaz development server\033[0m\n  Server: %s\n  Address: \033[1;32m%s\033[0m\n  Project: %s\n  Press Ctrl+C to stop.\n\n' "$server_name" "$url" "$project_dir"
	if [[ "$open_browser" == yes ]] && command -v xdg-open >/dev/null 2>&1; then
		(xdg-open "$url" >/dev/null 2>&1 || true) &
	fi
	exec python3 -m http.server "$port" --bind 127.0.0.1 --directory "$project_dir"
else
	command -v node >/dev/null 2>&1 || { printf 'Neither Python 3 nor Node.js is installed.\n' >&2; exit 1; }
	printf '\n\033[1;36mAvaaz development server\033[0m\n  Server: Node.js\n  Requested port: %s\n  Project: %s\n  Press Ctrl+C to stop.\n\n' "$port" "$project_dir"
	exec node "$project_dir/server/server.js" "$port" "$project_dir" "$open_browser"
fi
