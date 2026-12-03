#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const port = Number(process.argv[2] || 8000);
const root = path.resolve(process.argv[3] || process.cwd());
const open_browser = process.argv[4] !== 'no';
const mime_types = {
	'.css': 'text/css; charset=utf-8',
	'.html': 'text/html; charset=utf-8',
	'.ico': 'image/x-icon',
	'.js': 'text/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.mp3': 'audio/mpeg',
	'.ogg': 'audio/ogg',
	'.opus': 'audio/ogg',
	'.png': 'image/png',
	'.svg': 'image/svg+xml',
	'.wav': 'audio/wav'
};
const server = http.createServer((request, response) => {
	let request_path;
	try {
		request_path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
	} catch {
		response.writeHead(400).end('Bad request');
		return;
	}
	const file_path = path.resolve(root, '.' + request_path);
	if (file_path !== root && !file_path.startsWith(root + path.sep)) {
		response.writeHead(403).end('Forbidden');
		return;
	}
	fs.stat(file_path, (stat_error, stats) => {
		if (stat_error) {
			response.writeHead(404).end('Not found');
			return;
		}
		const target = stats.isDirectory() ? path.join(file_path, 'index.html') : file_path;
		fs.readFile(target, (read_error, data) => {
			if (read_error) {
				response.writeHead(404).end('Not found');
				return;
			}
			response.writeHead(200, {
				'Content-Type': mime_types[path.extname(target).toLowerCase()] || 'application/octet-stream',
				'X-Content-Type-Options': 'nosniff'
			});
			response.end(data);
		});
	});
});
function listen_on_available_port(candidate) {
	server.once('error', error => {
		if (error.code === 'EADDRINUSE' && candidate < 65535) {
			listen_on_available_port(candidate + 1);
			return;
		}
		process.stderr.write('Could not start server: ' + error.message + '\n');
		process.exitCode = 1;
	});
	server.listen(candidate, '127.0.0.1', () => {
		const url = 'http://127.0.0.1:' + candidate + '/';
		process.stdout.write('Serving ' + root + ' at ' + url + '\nPress Ctrl+C to stop.\n');
		if (open_browser) {
			const child = require('node:child_process').spawn('xdg-open', [url], {detached:true, stdio:'ignore'});
			child.on('error', () => {});
			child.unref();
		}
	});
}
listen_on_available_port(port);
