# Avaaz

A focused, lightweight multitrack audio editor that runs in your browser or as a Node WebKit (NW.js) application.

**Try Avaaz online:** [openrenders.github.io/Avaaz](https://openrenders.github.io/Avaaz/) (available after GitHub Pages is enabled for the repository).

## Features

- Record directly into tracks, with pause/resume and input monitoring.
- Arrange multiple audio tracks with playback, mute, solo, selection, zoom, and navigation.
- Edit clips with split, trim, cut, copy, paste, delete, silence, and undo/redo.
- Organize recordings and projects in folders, with project metadata and automatic saving.
- Import audio and export a complete mix or selection as WAV or Opus when supported.
- Run as a standalone NW.js desktop application or through a local browser server.

## Quick start

Clone the repository and run the installer:

```bash
git clone https://github.com/openrenders/Avaaz.git
cd Avaaz
bash install.sh
```

The installer registers an `avaaz` command in `~/.local/bin`, installs the application icon under `~/.local/share/icons/hicolor`, and creates a desktop launcher in `~/.local/share/applications`. The NW.js window also loads `icon.svg` from the project, so the icon is assigned to the running application window as well as its launcher.

Launch the desktop application:

```bash
avaaz
```

Run the browser version:

```bash
avaaz serve
```

Or run `bash serve.sh` directly. Python 3 is preferred; Node.js is used as a fallback. The server binds to `127.0.0.1`, chooses the next available port if necessary, and opens the browser when `xdg-open` is available. Use `--no-browser` to suppress that behaviour or `--port 8080` to request a different starting port.

## GitHub Pages

A GitHub Actions workflow publishes the browser app to [https://openrenders.github.io/Avaaz/](https://openrenders.github.io/Avaaz/) whenever changes are pushed to `main`. It can also be started manually from the Actions tab.

The workflow publishes only the app files (`index.html`, `script/`, `styles/`, `icons/`, `icon.svg`, and `manifest.json`); it does not publish the installer, server scripts, or development files.

To enable the first deployment, open **Settings → Pages** and set **Build and deployment → Source** to **GitHub Actions**. GitHub will then run the workflow and make the site available at the URL above. Subsequent pushes to `main` deploy automatically.

## NW.js installation and detection

The installer checks for an existing runtime in this order:

1. `nw-dev`
2. `nw`
3. `nwjs`

The first command found on `PATH` is reused exactly as provided. This is important for custom wrappers such as `nw-dev` that add command-line flags. Avaaz does not modify or take ownership of an existing runtime.

If none is found, the installer downloads the latest stable Linux SDK build from the official NW.js distribution, verifies its SHA-256 checksum against the official `SHASUMS256.txt`, and installs it under:

```text
~/.local/share/nwjs/versions/<version>/
```

A `current` symlink points to the installed version, and `~/.local/bin/nw` is generated as a stable launcher. This shared runtime can be used by other NW.js applications. No `sudo` access is required.

Running `bash install.sh` again refreshes Avaaz's registered checkout path and generated desktop integration. It does not download NW.js when an existing `nw-dev`, `nw`, or `nwjs` command is available.

## Commands

| Command | Purpose |
| --- | --- |
| `avaaz` | Launch Avaaz with NW.js |
| `avaaz serve` | Start the local browser server |
| `avaaz status` | Show registered paths and Git status |
| `avaaz update` | Fetch and fast-forward the current Git branch, only when the working tree is clean |
| `bash install.sh` | Install or refresh the local integration |
| `bash uninstall.sh` | Remove Avaaz's command, desktop entry, icon, and registration |
| `bash uninstall.sh --purge-data` | Also remove Avaaz's application data after confirmation |

`avaaz update` never discards local changes and uses `git merge --ff-only`; it stops if the checkout is dirty, has no upstream, or cannot be fast-forwarded. After updating scripts, rerun `bash install.sh` to refresh the generated launcher.

## Uninstall

The normal uninstaller preserves:

- The Git checkout and all source files.
- Project folders, recordings, and exported audio.
- The shared NW.js runtime, including custom `nw-dev` installations.
- Avaaz application data and settings.

The optional `--purge-data` flag additionally removes `~/.config/Avaaz` after an explicit confirmation. Review that directory before using the option if you keep important data there.

## Browser compatibility

A modern Chromium-based browser or NW.js is recommended. Microphone access requires a secure context; `localhost` and HTTPS qualify. File System Access API features depend on browser support, so folder-based project workflows are most complete in Chromium-based browsers and NW.js. Opus export depends on WebCodecs support; WAV export is the compatibility fallback.

## Project layout

```text
Avaaz/
├── install.sh
├── uninstall.sh
├── serve.sh
├── server/
│   └── server.js
├── index.html
├── package.json
├── manifest.json
├── icon.svg
├── icons/
├── script/
└── styles/
```

## Implementation

Avaaz uses plain HTML, CSS, and JavaScript, with browser platform APIs for audio processing, rendering, storage, and file access. There is no frontend build step or external JavaScript package dependency.

## License

No license file is currently included in this repository. Check with the project maintainers before redistributing the code.