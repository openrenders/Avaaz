const $ = id => document.getElementById(id);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const fmt = t => { const m = Math.floor(t / 60), s = t - m * 60; return String(m).padStart(2, '0') + ':' + s.toFixed(2).padStart(5, '0'); };
const setStatus = s => $('status').textContent = s;
const wrap = $('wrap'), inner = $('inner'), cv = $('cv'), g = cv.getContext('2d'), heads = $('heads'), hin = $('hin');
const RH = 26, TH = 110, ADDH = 52;
const COLORS = ['#5b8cff', '#3ecf8e', '#f5b82e', '#e5484d', '#b07cff', '#3cc8e6'];

let ac, sr = 48000;
let tracks = [], active = 0, nextId = 1;   // track = {id, name, clips:[{start, buf}], mute, solo}; start is in samples
let undoStack = [], redoStack = [];
let cursor = 0, sel = null, pps = 100, zoomVal = 57;
let dirty = true, headsDirty = true;
let rec = null, playing = null, peak = 0;
let clipboard = null, dropHint = null, takeN = 1;
let editVer = 0, savedVer = 0; const isChanged = () => editVer !== savedVer;   // unsaved-work tracking
let proj = null;   // open project: { name, dir, rec, path } (folder handles) - null while the session is untitled
const srcInfo = new WeakMap(), allInfos = [], ZERO = new WeakSet(), nameHint = new WeakMap();   // source buffer -> file link; silent buffers; preferred file names
const setInfo = (ab, info) => { srcInfo.set(ab, info); allInfos.push(info); };

const newTrack = name => { const t = { id: nextId++, name: '', clips: [], mute: false, solo: false }; t.name = name || 'Track ' + t.id; return t; };
const colorOf = t => COLORS[(t.id - 1) % COLORS.length];
tracks = [newTrack()];
const projEnd = () => { let m = 0; for (const t of tracks) for (const c of t.clips) m = Math.max(m, c.start + c.buf.length); return m; };

// ---------- Settings ----------
const DEFAULT_KEYS = {
	playPause: ['Space'], record: ['R'], pauseRec: ['P'], stop: ['Escape'],
	split: ['S'], del: ['Delete', 'Backspace'], trim: ['T'], silence: ['Ctrl+L', 'C'],
	undo: ['Ctrl+Z'], redo: ['Ctrl+Shift+Z', 'Ctrl+Y'], selectAll: ['Ctrl+A'],
	zoomIn: ['=', '+'], zoomOut: ['-'], home: ['Home'], end: ['End'], follow: ['F'],
	newTrack: ['Alt+T'], prevTrack: ['ArrowUp'], nextTrack: ['ArrowDown'], editScope: ['E'], toggleFiles: ['Ctrl+B'], settings: ['Ctrl+,'],
	cut: ['Ctrl+X'], copy: ['Ctrl+C'], paste: ['Ctrl+V'], rename: ['F2'], saveProject: ['Ctrl+S'], openFile: ['Ctrl+O'], moveUp: ['Alt+ArrowUp'], moveDown: ['Alt+ArrowDown'], export: ['Ctrl+E'],
	snap: ['G'], ripple: ['D'], pasteMode: ['I'], delOpposite: ['Shift+Delete', 'Shift+Backspace'], pasteOpposite: ['Ctrl+Shift+V']
};
const DEFAULTS = () => ({ wheelZoom: true, zoomSpeed: 1.5, invert: false, anchor: 'mouse', follow: 'page', ripple: true, pasteInsert: false, editAll: false, autosave: true, snap: true, snapTo: 'clips', snapStr: 8, snapMod: 'shift', side: true, storeFmt: 'opus', storeQ: 'medium', expFmts: { opus: true, wav: true }, expFmt: 'opus', expQ: 'high', keys: JSON.parse(JSON.stringify(DEFAULT_KEYS)) });
const S = DEFAULTS();
try { const o = JSON.parse(localStorage.getItem('miniaudio.settings') || '{}'); Object.assign(S, o, { keys: Object.assign(S.keys, o.keys || {}) }); } catch (e) {}
const HAS_OPUS = typeof AudioEncoder !== 'undefined';
const QUALITY = { small: { label: 'Small', kbps: 32 }, medium: { label: 'Medium', kbps: 64 }, high: { label: 'High', kbps: 128 } };
const EXT = { opus: '.opus', wav: '.wav' }, MIME = { opus: 'audio/ogg', wav: 'audio/wav' };
function fixS() { // keep settings valid (no Opus without WebCodecs, always at least one export format)
	if (!QUALITY[S.storeQ]) S.storeQ = 'medium'; if (!QUALITY[S.expQ]) S.expQ = 'high';
	S.expFmts = Object.assign({ opus: true, wav: true }, S.expFmts);
	if (!HAS_OPUS) { S.storeFmt = 'wav'; S.expFmts.opus = false; }
	if (!S.expFmts.opus && !S.expFmts.wav) S.expFmts.wav = true;
	if (!S.expFmts[S.expFmt]) S.expFmt = S.expFmts.opus ? 'opus' : 'wav';
}
fixS();
const saveS = () => { try { localStorage.setItem('miniaudio.settings', JSON.stringify(S)); } catch (e) {} };

function ensureCtx() { // 48 kHz keeps the project, the recorder and Opus on one sample rate
	if (!ac) { const C = window.AudioContext || window.webkitAudioContext; try { ac = new C({ sampleRate: 48000 }); } catch (e) { ac = new C(); } sr = ac.sampleRate; }
	return ac;
}
let workletP = null;
const loadWorklet = () => workletP || (workletP = ac.audioWorklet.addModule(blobURL(workletMain)).catch(e => { workletP = null; throw e; }));

// ---------- Undo / redo (snapshots; audio buffers are shared, so they're cheap) ----------
const copyTracks = ts => ts.map(t => ({ ...t, clips: t.clips.slice() }));
const snap = () => ({ tracks: copyTracks(tracks), active, cursor, sel: sel && sel.slice() });
function restore(s) { editVer++; scheduleStats(); tracks = copyTracks(s.tracks); active = clamp(s.active, 0, tracks.length - 1); cursor = s.cursor; sel = s.sel; dirty = headsDirty = true; }
function pushUndo() { editVer++; scheduleStats(); undoStack.push(snap()); redoStack.length = 0; if (undoStack.length > 200) undoStack.shift(); }
$('undo').onclick = () => { if (rec || !undoStack.length) return; stopAll(); redoStack.push(snap()); restore(undoStack.pop()); };
$('redo').onclick = () => { if (rec || !redoStack.length) return; stopAll(); undoStack.push(snap()); restore(redoStack.pop()); };

// ---------- Editing ----------
function splitTrack(t, pos) {
	const i = t.clips.findIndex(c => pos > c.start && pos < c.start + c.buf.length);
	if (i < 0) return;
	const c = t.clips[i], k = pos - c.start;
	t.clips.splice(i, 1, { ...c, start: c.start, buf: c.buf.subarray(0, k) }, { ...c, start: pos, buf: c.buf.subarray(k) });
}
function trackRange(t, a, b, mode, ripple) { // mode: 'del' | 'sil'
	if (b <= a) return;
	splitTrack(t, a); splitTrack(t, b);
	const out = [];
	for (const c of t.clips) {
		const e = c.start + c.buf.length, inside = c.start >= a && e <= b;
		if (!inside) out.push(ripple && mode === 'del' && c.start >= b ? { ...c, start: c.start - (b - a) } : c);
		else if (mode === 'sil') { const z = new Float32Array(c.buf.length); ZERO.add(z.buffer); out.push({ ...c, buf: z }); }
	}
	t.clips = out;
}
const scope = () => S.editAll ? tracks : [tracks[active]];
function stopAll() { if (playing) stopPlay(); }
$('split').onclick = () => {
	if (rec || !projEnd()) return; stopAll(); pushUndo();
	for (const t of scope()) { if (sel) { splitTrack(t, sel[0]); splitTrack(t, sel[1]); } else splitTrack(t, cursor); }
	dirty = true;
};
function doDelete(ripple = S.ripple) {   // ripple: close the gap (later audio shifts left)
	if (rec || !sel) return; stopAll(); pushUndo();
	const len = sel[1] - sel[0];
	for (const t of scope()) trackRange(t, sel[0], sel[1], 'del', ripple);
	cursor = sel[0]; sel = null; dirty = true;
	setStatus('Deleted ' + (len / sr).toFixed(2) + 's and ' + (ripple ? 'closed the gap' : 'left a gap'));
}
$('del').onclick = e => doDelete(e && e.shiftKey ? !S.ripple : S.ripple);   // Shift+click does the opposite once
$('trim').onclick = () => {
	if (rec || !sel) return; stopAll(); pushUndo();
	for (const t of scope()) { trackRange(t, sel[1], Infinity, 'del', false); trackRange(t, 0, sel[0], 'del', true); }
	cursor = 0; sel = null; dirty = true;
};
$('sil').onclick = () => {
	if (rec || !sel) return; stopAll(); pushUndo();
	for (const t of scope()) trackRange(t, sel[0], sel[1], 'sil', false);
	dirty = true;
};
$('scope').onclick = e => { const b = e.target.closest('button'); if (b) { S.editAll = b.dataset.v === '1'; saveS(); dirty = true; } };

// ---------- Clipboard (cut / copy / paste) ----------
const extract = (t, a, b) => { // pieces of a track inside [a, b), positions relative to a
	const out = [];
	for (const c of t.clips) { const s = Math.max(a, c.start), e = Math.min(b, c.start + c.buf.length); if (e > s) out.push({ off: s - a, buf: c.buf.subarray(s - c.start, e - c.start), name: c.name }); }
	return out;
};
function putPieces(t, pos, pieces, len, insert) {
	if (insert) { splitTrack(t, pos); t.clips = t.clips.map(c => c.start >= pos ? { ...c, start: c.start + len } : c); }
	else trackRange(t, pos, pos + len, 'del', false);
	for (const p of pieces) t.clips.push({ start: pos + p.off, buf: p.buf, name: p.name });
}
function copySel() {
	if (rec || !sel) return false;
	const [a, b] = sel, idxs = S.editAll ? tracks.map((_, i) => i) : [active];
	clipboard = { len: b - a, single: !S.editAll, items: idxs.map(i => ({ ti: i, pieces: extract(tracks[i], a, b) })) };
	setStatus('Copied ' + ((b - a) / sr).toFixed(2) + 's'); return true;
}
$('copy').onclick = copySel;
$('cut').onclick = () => { if (copySel()) $('del').click(); };
function doPaste(insert = S.pasteInsert) {   // insert: later audio shifts right instead of being overwritten
	if (rec || !clipboard) return; stopAll(); pushUndo();
	const pos = cursor;
	for (const it of clipboard.items) { const t = clipboard.single ? tracks[active] : tracks[it.ti]; if (t) putPieces(t, pos, it.pieces, clipboard.len, insert); }
	sel = [pos, pos + clipboard.len]; cursor = pos + clipboard.len; dirty = true;
	setStatus('Pasted ' + (clipboard.len / sr).toFixed(2) + 's (' + (insert ? 'inserted' : 'overwrote') + ')');
}
$('paste').onclick = e => doPaste(e && e.shiftKey ? !S.pasteInsert : S.pasteInsert);

// ---------- Clip naming ----------
const ren = $('ren'); let renTarget = null;
function startRename(t, c) {
	const i = tracks.indexOf(t); if (i < 0) return;
	const x0 = c.start * pps / sr - wrap.scrollLeft;
	ren.style.left = (heads.offsetWidth + Math.max(0, x0) + 4) + 'px'; ren.style.top = (RH + i * TH - wrap.scrollTop + 3) + 'px';
	ren.value = c.name || ''; ren.hidden = false; renTarget = { t, c }; ren.focus(); ren.select();
}
function endRename(ok) {
	if (!renTarget) return; const { t, c } = renTarget; renTarget = null; ren.hidden = true;
	const v = ren.value.trim();
	if (ok && v !== (c.name || '')) { pushUndo(); t.clips = t.clips.map(x => x === c ? { ...x, name: v } : x); dirty = true; }
}
ren.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') ren.blur(); else if (e.key === 'Escape') { endRename(false); } };
ren.onblur = () => endRename(true);
$('rename').onclick = () => {
	if (rec) return; const t = tracks[active], p = sel ? sel[0] : cursor;
	const c = t.clips.find(c => p >= c.start && p <= c.start + c.buf.length);
	c ? startRename(t, c) : setStatus('Put the cursor on a clip to rename it');
};

// ---------- Tracks ----------
function addTrack() {
	if (rec) return; pushUndo();
	tracks.push(newTrack()); active = tracks.length - 1; dirty = headsDirty = true;
	requestAnimationFrame(() => { wrap.scrollTop = 1e9; });
}
function removeTrack(i) {
	if (rec || tracks.length < 2) return; stopAll(); pushUndo();
	tracks.splice(i, 1); active = clamp(active, 0, tracks.length - 1); dirty = headsDirty = true;
}
function moveTrack(i, j) {
	if (rec || j < 0 || j >= tracks.length || i === j) return; pushUndo();
	const [t] = tracks.splice(i, 1); tracks.splice(j, 0, t); active = j; dirty = headsDirty = true;
}
function startTrackDrag(e, i) {
	if (rec) return; e.preventDefault(); e.stopPropagation(); setActive(i);
	const grip = e.currentTarget; grip.setPointerCapture(e.pointerId); let j = i; headRows[i].style.opacity = .5;
	const mv = ev => {
		j = clamp(Math.floor((ev.clientY - hin.getBoundingClientRect().top - RH) / TH), 0, tracks.length - 1);
		headRows.forEach((r, k) => r.style.boxShadow = k === j && j !== i ? (j > i ? 'inset 0 -3px var(--accent)' : 'inset 0 3px var(--accent)') : '');
	};
	const up = () => { grip.removeEventListener('pointermove', mv); grip.removeEventListener('pointerup', up); grip.removeEventListener('pointercancel', up); headRows.forEach(r => { r.style.opacity = ''; r.style.boxShadow = ''; }); moveTrack(i, j); };
	grip.addEventListener('pointermove', mv); grip.addEventListener('pointerup', up); grip.addEventListener('pointercancel', up);
}
let headRows = [];
function setActive(i) {
	active = clamp(i, 0, tracks.length - 1);
	headRows.forEach((r, k) => r.classList.toggle('on', k === active)); dirty = true;
}
function renderHeads() {
	headsDirty = false; hin.innerHTML = ''; headRows = [];
	const sp = document.createElement('div'); sp.style.height = RH + 'px'; hin.appendChild(sp);
	tracks.forEach((t, i) => {
		const r = document.createElement('div'); r.className = 'hrow' + (i === active ? ' on' : ''); r.style.setProperty('--c', colorOf(t));
		r.onpointerdown = () => setActive(i);
		const n = document.createElement('input'); n.type = 'text'; n.value = t.name; n.onchange = () => { t.name = n.value; editVer++; };
		const b = document.createElement('div'); b.className = 'hbtns';
		const mk = (txt, title, on, fn) => { const x = document.createElement('button'); x.textContent = txt; x.title = title; if (on) x.className = 'on'; x.onclick = fn; b.appendChild(x); };
		mk('M', 'Mute', t.mute, () => { editVer++; t.mute = !t.mute; dirty = headsDirty = true; });
		mk('S', 'Solo', t.solo, () => { editVer++; t.solo = !t.solo; dirty = headsDirty = true; });
		if (tracks.length > 1) mk('✕', 'Remove track', false, () => removeTrack(i));
		const hn = document.createElement('div'); hn.className = 'hn'; const gr = document.createElement('span'); gr.className = 'grip'; gr.textContent = '⠿'; gr.title = 'Drag to reorder tracks'; gr.onpointerdown = e => startTrackDrag(e, i); hn.append(gr, n); r.append(hn, b); hin.appendChild(r); headRows.push(r);
	});
	const add = document.createElement('button'); add.className = 'addtrack'; add.textContent = '＋ Add track'; add.onclick = addTrack; hin.appendChild(add);
	heads.style.paddingBottom = (wrap.offsetHeight - wrap.clientHeight) + 'px'; heads.scrollTop = wrap.scrollTop;
}

// ---------- Recording (goes into the selected track, at the cursor; captured by an AudioWorklet) ----------
async function startRec() {
	stopAll(); ensureCtx(); await ac.resume();
	let mic;
	try { mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }); }
	catch (e) { console.error(e); return setStatus('Mic error: ' + e.name + ' - ' + (e.message || '')); }
	try { await loadWorklet(); }
	catch (e) { console.error(e); mic.getTracks().forEach(t => t.stop()); return setStatus('Could not start the recorder: ' + (e.message || e)); }
	pushUndo();
	const t = tracks[active];
	const r = { mic, track: t, start: cursor, paused: false, len: 0, buf: new Float32Array(sr * 60) };
	r.clip = { start: cursor, buf: r.buf.subarray(0, 0), name: 'Take ' + (takeN++) };
	t.clips.push(r.clip);
	r.src = ac.createMediaStreamSource(mic);
	r.node = new AudioWorkletNode(ac, 'avaaz-rec', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' });
	r.mute = ac.createGain(); r.mute.gain.value = 0;
	r.node.port.onmessage = e => {
		const d = e.data;
		if (d === 'done') return r.onDone && r.onDone();
		let p = 0; for (let i = 0; i < d.length; i += 4) p = Math.max(p, Math.abs(d[i]));
		peak = Math.max(peak, p);
		if (r.paused) return;
		if (r.len + d.length > r.buf.length) { const nb = new Float32Array(r.buf.length * 2); nb.set(r.buf.subarray(0, r.len)); r.buf = nb; }
		r.buf.set(d, r.len); r.len += d.length;
		r.clip.buf = r.buf.subarray(0, r.len);
	};
	r.src.connect(r.node); r.node.connect(r.mute); r.mute.connect(ac.destination);
	rec = r; sel = null; setStatus('Recording into ' + t.name);
};
function pauseRec() { if (rec) { rec.paused = !rec.paused; setStatus(rec.paused ? 'Paused' : 'Recording'); } }
async function stopRec() {
	if (!rec || rec.stopping) return;
	const r = rec; r.stopping = true;
	await new Promise(res => { r.onDone = res; r.node.port.postMessage('stop'); setTimeout(res, 300); });   // the worklet flushes its last few ms first
	rec = null;
	r.node.port.onmessage = null; r.src.disconnect(); r.node.disconnect(); r.mute.disconnect();
	r.mic.getTracks().forEach(t => t.stop());
	const t = r.track;
	t.clips = t.clips.filter(c => c !== r.clip);
	if (!r.len) { undoStack.pop(); dirty = true; return setStatus('Nothing recorded'); }
	const fin = { start: r.start, buf: r.buf.slice(0, r.len), name: r.clip.name };
	trackRange(t, fin.start, fin.start + r.len, 'del', false);   // recording overwrites what was underneath
	t.clips.push(fin); editVer++;
	cursor = fin.start + r.len; dirty = true;
	const stamp = 'take-' + new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
	nameHint.set(fin.buf.buffer, stamp);
	setStatus('Recorded ' + (r.len / sr).toFixed(1) + 's'); scheduleStats();
	if (S.autosave) autosaveTake(fin, stamp);
};

// ---------- Playback ----------
function mix(a, b) {
	const out = new Float32Array(Math.max(0, b - a)), solo = tracks.some(t => t.solo);
	for (const t of tracks) {
		if (solo ? !t.solo : t.mute) continue;
		for (const c of t.clips) {
			const s = Math.max(a, c.start), e = Math.min(b, c.start + c.buf.length);
			for (let i = s; i < e; i++) out[i - a] += c.buf[i - c.start];
		}
	}
	return out;
}
function play() {
	if (rec) return;
	if (playing) return stopPlay();
	const N = projEnd(); if (!N) return;
	ensureCtx();
	let a = sel ? (cursor > sel[0] && cursor < sel[1] ? cursor : sel[0]) : cursor, b = sel ? sel[1] : N;
	if (!sel && a >= N - 1) a = 0;
	if (b <= a) return;
	const ab = ac.createBuffer(1, b - a, sr); ab.copyToChannel(mix(a, b), 0);
	const src = ac.createBufferSource(); src.buffer = ab; src.connect(ac.destination);
	const p = { src, a, b, t0: ac.currentTime };
	src.onended = () => { if (playing === p) { cursor = p.b; playing = null; dirty = true; } };
	playing = p; src.start();
}
function stopPlay() {
	const p = playing; playing = null;
	cursor = Math.max(0, Math.round(p.a + (ac.currentTime - p.t0) * sr));
	p.src.onended = null; p.src.stop(); dirty = true;
}
$('play').onclick = () => rec ? pauseRec() : play();
$('rec').onclick = () => rec ? stopRec() : startRec();

$('toStart').onclick = () => ACTIONS.home[1]();
get_ui_component( 'rewind' ).then( function ( svg ) { $( 'toStart' ).replaceChildren( svg ) } )

get_ui_component( 'open' ).then( function ( svg ) { $( 'imp' ).replaceChildren( svg ) } )
get_ui_component( 'save' ).then( function ( svg ) { $( 'saveProj' ).replaceChildren( svg ) } )

get_ui_component( 'folder' ).then( function ( svg ) { $( 'files-btn' ).replaceChildren( svg ) } )
get_ui_component( 'settings' ).then( function ( svg ) { $( 'cfg' ).replaceChildren( svg ) } )

get_ui_component( 'cut' ).then( function ( svg ) { $( 'cut' ).replaceChildren( svg ) } )
get_ui_component( 'copy' ).then( function ( svg ) { $( 'copy' ).replaceChildren( svg ) } )
get_ui_component( 'paste' ).then( function ( svg ) { $( 'paste' ).replaceChildren( svg ) } )

get_ui_component( 'undo' ).then( function ( svg ) { $( 'undo' ).replaceChildren( svg ) } )
get_ui_component( 'redo' ).then( function ( svg ) { $( 'redo' ).replaceChildren( svg ) } )

get_ui_component( 'delete' ).then( function ( svg ) { $( 'del' ).replaceChildren( svg ) } )
get_ui_component( 'silence' ).then( function ( svg ) { $( 'sil' ).replaceChildren( svg ) } )
get_ui_component( 'trim' ).then( function ( svg ) { $( 'trim' ).replaceChildren( svg ) } )
get_ui_component( 'split' ).then( function ( svg ) { $( 'split' ).replaceChildren( svg ) } )
get_ui_component( 'rename' ).then( function ( svg ) { $( 'rename' ).replaceChildren( svg ) } )

// ---------- Snapping ----------
function updateHints() { // tooltips always show the current shortcuts and what the opposite action would be
	const t = (id, txt) => { const b = $(id); if (b.title !== txt) b.title = txt; }, m = S.snapMod[0].toUpperCase() + S.snapMod.slice(1);
	t('tSnap', 'Snapping is ' + (S.snap ? 'on' : 'off') + ' (' + keyOf('snap') + '). Hold ' + m + ' while dragging to ' + (S.snap ? 'bypass' : 'use') + ' it.');
	t('tRipple', 'Delete ' + (S.ripple ? 'closes the gap' : 'leaves a gap') + ' (' + keyOf('ripple') + ' to switch). Shift+click Delete or ' + keyOf('delOpposite') + ' does the opposite once.');
	t('tPaste', 'Paste ' + (S.pasteInsert ? 'inserts' : 'overwrites') + ' (' + keyOf('pasteMode') + ' to switch). Shift+click Paste or ' + keyOf('pasteOpposite') + ' does the opposite once.');
	t('del', 'Delete selection (' + keyOf('del') + '). Shift+click: ' + (S.ripple ? 'leave a gap' : 'close the gap') + ' instead.');
	t('paste', 'Paste at cursor (' + keyOf('paste') + '). Shift+click: ' + (S.pasteInsert ? 'overwrite' : 'insert') + ' instead.');
}
const RSTEPS = [.01, .02, .05, .1, .2, .5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];
const MINOR = { .01: 5, .02: 4, .05: 5, .1: 5, .2: 4, .5: 5, 1: 5, 2: 4, 5: 5, 10: 5, 15: 3, 30: 6, 60: 6, 120: 4, 300: 5, 600: 5, 1800: 6 };   // ruler subdivisions
const rulerStep = () => RSTEPS.find(s => s * pps >= 80) || 1800;
const gridUnit = () => { const s = rulerStep(), m = s / (MINOR[s] || 5); return m * pps >= 14 ? m : s; };   // finest grid that is still readable
let snapGuide = null;   // sample position of the guide line shown while a snap is active
const snapOn = e => S.snap !== !!(e && e[{ shift: 'shiftKey', ctrl: 'ctrlKey', alt: 'altKey' }[S.snapMod]]);   // the modifier flips snapping while held
function snapSample(p, e, ex) { // ex: { tracks, a, b (ignore points inside), noCursor, noSel }
	snapGuide = null; if (!snapOn(e)) return p;
	const tol = S.snapStr * sr / pps; let best = null, bd = tol + 1;
	const test = x => { const d = Math.abs(x - p); if (d < bd) { bd = d; best = x; } };
	if (S.snapTo !== 'grid') {
		test(0);
		for (const t of (ex && ex.tracks) || tracks) for (const c of t.clips) for (const x of [c.start, c.start + c.buf.length]) if (!ex || ex.a == null || x < ex.a || x > ex.b) test(x);
		if (!(ex && ex.noCursor)) test(cursor);
		if (sel && !(ex && ex.noSel)) { test(sel[0]); test(sel[1]); }
	}
	if (S.snapTo !== 'clips') { const u = gridUnit() * sr; test(Math.round(Math.round(p / u) * u)); }
	snapGuide = best; return best != null ? best : p;
}
function snapMove(m, d, e) { // snaps whichever edge of the moved selection is closer to something
	snapGuide = null; if (!snapOn(e)) return d;
	const a = m.a + d, b = m.b + d, ex = { tracks: m.base, a: m.a, b: m.b, noCursor: true, noSel: true };
	const sa = snapSample(a, e, ex), ga = snapGuide, sb = snapSample(b, e, ex), gb = snapGuide;
	const da = ga == null ? Infinity : Math.abs(sa - a), db = gb == null ? Infinity : Math.abs(sb - b);
	if (da === Infinity && db === Infinity) { snapGuide = null; return d; }
	if (da <= db) { snapGuide = ga; return d + (sa - a); } snapGuide = gb; return d + (sb - b);
}

// ---------- Rendering ----------
const posAt = x => Math.max(0, Math.round((wrap.scrollLeft + x) * sr / pps));
function draw() {
	dirty = false;
	const dpr = window.devicePixelRatio || 1, W = wrap.clientWidth, H = wrap.clientHeight;
	if (cv.width !== W * dpr || cv.height !== H * dpr) { cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + 'px'; cv.style.height = H + 'px'; }
	g.setTransform(dpr, 0, 0, dpr, 0, 0);
	g.fillStyle = '#0f0f13'; g.fillRect(0, 0, W, H);
	const sl = wrap.scrollLeft, st = wrap.scrollTop, spp = sr / pps, soloAny = tracks.some(t => t.solo);

	tracks.forEach((t, i) => {
		const y0 = RH + i * TH - st; if (y0 > H || y0 + TH < RH) return;
		g.fillStyle = i === active ? '#17171e' : '#121217'; g.fillRect(0, y0, W, TH);
		const mid = y0 + TH / 2, amp = TH / 2 - 10, silent = soloAny ? !t.solo : t.mute;
		for (const c of t.clips) {
			const L = c.buf.length, x0 = c.start / spp - sl, x1 = (c.start + L) / spp - sl;
			if (x1 < 0 || x0 > W) continue;
			const xa = Math.max(0, x0), xb = Math.min(W, x1);
			g.fillStyle = '#232734'; g.fillRect(xa, y0 + 3, xb - xa, TH - 6);
			g.globalAlpha = silent ? .3 : 1; g.strokeStyle = colorOf(t); g.beginPath();
			for (let x = Math.floor(xa); x <= Math.ceil(xb); x++) {
				const a = Math.max(0, Math.floor((x + sl) * spp - c.start)), b = Math.min(L, Math.max(Math.floor((x + 1 + sl) * spp - c.start), a + 1));
				if (a >= L) break;
				const stride = Math.max(1, Math.floor((b - a) / 256));
				let mn = 1, mx = -1;
				for (let k = a; k < b; k += stride) { const v = c.buf[k]; if (v < mn) mn = v; if (v > mx) mx = v; }
				g.moveTo(x + .5, mid - mx * amp); g.lineTo(x + .5, Math.max(mid - mn * amp, mid - mx * amp + 1));
			}
			g.stroke(); g.globalAlpha = 1;
			g.strokeStyle = '#4a5272'; g.beginPath();
			if (x0 >= 0) { g.moveTo(x0 + .5, y0 + 3); g.lineTo(x0 + .5, y0 + TH - 3); }
			if (x1 <= W) { g.moveTo(x1 + .5, y0 + 3); g.lineTo(x1 + .5, y0 + TH - 3); }
			g.stroke();
			if (c.name && xb - xa > 30) {
				g.save(); g.beginPath(); g.rect(xa, y0 + 3, xb - xa, 16); g.clip(); g.font = '11px system-ui';
				g.fillStyle = 'rgba(15,15,19,.78)'; g.fillRect(xa, y0 + 3, Math.min(g.measureText(c.name).width + 12, xb - xa), 16);
				g.fillStyle = '#d8dcf0'; g.fillText(c.name, xa + 6, y0 + 15); g.restore();
			}
		}
		g.fillStyle = '#2a2a33'; g.fillRect(0, y0 + TH - 1, W, 1);
		if (i === active) { g.fillStyle = colorOf(t); g.fillRect(0, y0, 3, TH - 1); }
	});

	// "add track" row
	const ya = RH + tracks.length * TH - st + 8;
	if (ya < H) {
		g.setLineDash([5, 4]); g.strokeStyle = '#44444f'; g.strokeRect(8.5, ya + .5, W - 17, ADDH - 16); g.setLineDash([]);
		g.fillStyle = '#777'; g.font = '12px system-ui'; g.textAlign = 'center'; g.fillText('＋ Add track', W / 2, ya + ADDH / 2 - 4); g.textAlign = 'left';
	}

	// selection
	if (sel) {
		const xs = sel[0] / spp - sl, ws = (sel[1] - sel[0]) / spp;
		tracks.forEach((t, i) => { g.fillStyle = (S.editAll || i === active) ? 'rgba(58,122,254,.28)' : 'rgba(58,122,254,.1)'; g.fillRect(xs, RH + i * TH - st, ws, TH); });
	}

	if (dropHint) { const y = RH + dropHint.ti * TH - st; g.fillStyle = 'rgba(58,122,254,.2)'; g.fillRect(0, y, W, dropHint.ti < tracks.length ? TH : ADDH); g.fillStyle = '#3a7afe'; g.fillRect(dropHint.x, y, 2, TH); }

	// ruler
	g.fillStyle = '#26262c'; g.fillRect(0, 0, W, RH);
	const step = rulerStep(), nm = MINOR[step] || 5, mn = step / nm;
	g.fillStyle = '#9a9aa5'; g.font = '11px system-ui'; g.strokeStyle = '#4a4a55';
	for (let t = Math.floor(sl / pps / step) * step; t * pps - sl < W; t += step) {
		const x = Math.round(t * pps - sl) + .5;
		g.beginPath(); g.moveTo(x, 10); g.lineTo(x, RH);
		if (mn * pps >= 14) for (let j = 1; j < nm; j++) { const xm = Math.round((t + j * mn) * pps - sl) + .5; g.moveTo(xm, 19); g.lineTo(xm, RH); }
		g.stroke();
		g.fillText(fmt(t).slice(0, step < 1 ? 8 : 5), x + 3, 16);
	}

	if (snapGuide != null) { const gx = snapGuide / spp - sl; g.save(); g.setLineDash([4, 3]); g.strokeStyle = '#f5b82e'; g.beginPath(); g.moveTo(gx + .5, 0); g.lineTo(gx + .5, H); g.stroke(); g.restore(); }

	// cursor
	const cx = cursor / spp - sl;
	if (cx >= -6 && cx <= W + 6) {
		g.strokeStyle = '#fff'; g.beginPath(); g.moveTo(cx + .5, 0); g.lineTo(cx + .5, H); g.stroke();
		g.fillStyle = '#fff'; g.beginPath(); g.moveTo(cx - 5, 0); g.lineTo(cx + 6, 0); g.lineTo(cx + .5, 8); g.fill();
	}
}

function sizeInner() { // the timeline is always longer than the audio, so the cursor can go anywhere
	const secs = Math.max(300, projEnd() / sr + 60, cursor / sr + 60, wrap.clientWidth / pps * 1.2, curExt());
	const w = Math.ceil(secs * pps) + 'px', h = Math.max(wrap.clientHeight, RH + tracks.length * TH + ADDH + 20) + 'px';
	if (inner.style.width !== w) inner.style.width = w;
	if (inner.style.height !== h) inner.style.height = h;
}

let button_states = {}
async function update_button ( id, state ) {
	if ( button_states[ id ] == state ) return

	button_states[ id ] = state

	let icon = await get_ui_component( state )

	// Ignore outdated requests
	if ( button_states[ id ] != state ) return

	$( id ).replaceChildren( icon )
}




let max_fps = 30; // 0 = unlimited
let last_frame_time = 0;
function set_text_if_changed ( element, value ) {
	if ( element.textContent !== value )
		element.textContent = value;
}
function set_disabled_if_changed ( element, value ) {
	if ( element.disabled !== value )
		element.disabled = value;
}
function set_class_if_changed ( element, name, value ) {
	if ( element.classList.contains( name ) !== value )
		element.classList.toggle( name, value );
}
requestAnimationFrame(function loop ( timestamp ) {
	// FPS limiter
	if ( max_fps > 0 ) {
		let frame_interval = 1000 / max_fps;

		if ( timestamp - last_frame_time < frame_interval ) {
			requestAnimationFrame( loop );
			return;
		}
	}

	last_frame_time = timestamp;

	const N = projEnd();

	// Playback
	if ( playing ) {
		cursor = Math.max( 0, Math.round( playing.a + (ac.currentTime - playing.t0) * sr ) );
		followView( cursor * pps / sr );
		dirty = true;
	}

	// Recording
	if ( rec ) {
		cursor = rec.start + rec.len;
		dirty = true;
		followView( cursor * pps / sr );
	}

	// Timeline
	if ( headsDirty ) renderHeads();

	sizeInner();
	updateHS();

	if ( dirty ) draw();

	// Audio meter
	peak *= 0.9;
	$('meter').firstChild.style.width = Math.min( 100, peak * 100 ) + '%';

	// Time displays
	set_text_if_changed( $('tcur'), fmt( cursor / sr ) );
	set_text_if_changed( $('ttot'), '/ ' + fmt( N / sr ) );

	// Recording button
	update_button( 'rec', rec ? 'stop' : 'record' );
	set_class_if_changed( $('rec'), 'live', !!rec && !rec.paused );

	// Playback button
	update_button( 'play', rec
		? (rec.paused ? 'resume' : 'pause')
		: playing ? 'pause' : 'play'
	);

	set_disabled_if_changed( $('play'), !rec && !N );

	// Editing controls
	set_disabled_if_changed( $('split'), !!rec || !N );

	for (const id of ['del', 'trim', 'sil', 'cut', 'copy'])
		set_disabled_if_changed( $(id), !!rec || !sel );

	set_disabled_if_changed( $('paste'), !!rec || !clipboard );
	set_disabled_if_changed( $('rename'), !!rec || !N );
	set_disabled_if_changed( $('undo'), !!rec || !undoStack.length );
	set_disabled_if_changed( $('redo'), !!rec || !redoStack.length );

	// Toggle buttons
	for (const b of $('scope').children)
		set_class_if_changed( b, 'on', (b.dataset.v === '1') === S.editAll );

	for (const b of $('follow').children)
		set_class_if_changed( b, 'on', b.dataset.v === S.follow );

	// Export controls
	set_disabled_if_changed( $('expBtn'), !!rec || !N || exporting );
	for (const [id, k] of [['tSnap', 'snap'], ['tRipple', 'ripple'], ['tPaste', 'pasteInsert']]) set_class_if_changed( $(id), 'on', !!S[k] );
	updateHints();
	set_disabled_if_changed( $('selOnly'), !sel );

	requestAnimationFrame( loop );
});






// ---------- Mouse ----------
let dragA = null, downX = 0, moved = false, mv = null;
const rowAt = e => Math.floor((e.offsetY + wrap.scrollTop - RH) / TH);
const overSel = e => !rec && sel && e.offsetY >= RH && rowAt(e) < tracks.length && (S.editAll || rowAt(e) === active) && posAt(e.offsetX) >= sel[0] && posAt(e.offsetX) <= sel[1];
function applyMove(m, d, dt) { // lift the selected audio out of the pristine snapshot and drop it d samples (and dt tracks) away
	tracks = copyTracks(m.base);
	const a = m.a, b = m.b, len = b - a, na = Math.max(0, a + d), idxs = S.editAll ? tracks.map((_, i) => i) : [m.ti];
	const items = idxs.map(i => ({ i, p: extract(tracks[i], a, b) }));
	items.forEach(it => trackRange(tracks[it.i], a, b, 'del', false));
	let last = m.ti;
	items.forEach(it => { const j = S.editAll ? it.i : clamp(it.i + dt, 0, tracks.length - 1); last = j; putPieces(tracks[j], na, it.p, len, false); });
	sel = [na, na + len]; cursor = na; setActive(last); dirty = true;
}
cv.onpointerdown = e => {
	if (rec || e.button) return;
	const idx = rowAt(e);
	if (e.offsetY >= RH) {
		if (idx === tracks.length) return addTrack();
		if (idx > tracks.length) return;
		if (overSel(e)) {   // grab the selection to move it
			stopAll(); cv.setPointerCapture(e.pointerId); pushUndo();
			mv = { a: sel[0], b: sel[1], ti: active, row0: idx, base: copyTracks(tracks), x0: e.offsetX, y0: e.offsetY, p0: posAt(e.offsetX), moved: false };
			cv.style.cursor = 'grabbing'; return;
		}
		setActive(idx);
	}
	cv.setPointerCapture(e.pointerId); dragA = snapSample(posAt(e.offsetX), e, { noCursor: true }); downX = e.offsetX; moved = false;
};
cv.onpointermove = e => {
	if (mv) {
		if (!mv.moved && Math.abs(e.offsetX - mv.x0) < 4 && Math.abs(e.offsetY - mv.y0) < 4) return;
		mv.moved = true; applyMove(mv, snapMove(mv, Math.round((e.offsetX - mv.x0) * sr / pps), e), rowAt(e) - mv.row0); return;
	}
	if (dragA == null) { cv.style.cursor = overSel(e) ? 'grab' : ''; return; }
	if (Math.abs(e.offsetX - downX) > 3) moved = true;
	if (moved) { const p = snapSample(posAt(e.offsetX), e, { noCursor: true, noSel: true }); sel = [Math.min(dragA, p), Math.max(dragA, p)]; cursor = sel[0]; dirty = true; }
};
cv.onpointerup = cv.onpointercancel = () => {
	snapGuide = null;
	if (mv) { if (!mv.moved) { undoStack.pop(); cursor = mv.p0; sel = null; } else headsDirty = true; mv = null; cv.style.cursor = ''; dirty = true; return; }
	if (dragA == null) return;
	if (!moved) { const was = !!playing; if (was) stopPlay(); cursor = dragA; sel = null; if (was) play(); }
	dragA = null; dirty = true;
};
cv.ondblclick = e => { // double-click a clip's title strip to rename it, anywhere else on it to select it
	const p = posAt(e.offsetX), idx = rowAt(e), t = tracks[idx];
	const c = t && t.clips.find(c => p >= c.start && p <= c.start + c.buf.length);
	if (!c) return;
	if (e.offsetY + wrap.scrollTop - RH - idx * TH < 22) { setActive(idx); startRename(t, c); }
	else { sel = [c.start, c.start + c.buf.length]; dirty = true; }
};
wrap.addEventListener('scroll', () => { heads.scrollTop = wrap.scrollTop; dirty = true; });
heads.addEventListener('wheel', e => { e.preventDefault(); wrap.scrollTop += e.deltaY; }, { passive: false });
new ResizeObserver(() => { dirty = headsDirty = true; }).observe(wrap);

wrap.addEventListener('wheel', e => {
	e.preventDefault();
	const u = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? wrap.clientHeight : 1;
	const dx = e.deltaX * u, dy = e.deltaY * u;
	if (Math.abs(dx) > Math.abs(dy)) { wrap.scrollLeft += dx; return; }   // sideways scroll pans
	if (e.altKey) { wrap.scrollTop += dy; return; }                       // Alt+wheel scrolls tracks
	if (e.shiftKey) { wrap.scrollLeft += dy; return; }                    // Shift+wheel pans
	if (S.wheelZoom || e.ctrlKey) {                                       // vertical scroll (or pinch) zooms
		const step = Math.min(Math.abs(dy), 200) / 100 * S.zoomSpeed;
		const dir = -Math.sign(dy) * (S.invert ? -1 : 1);
		setZoom(zoomVal + dir * step, anchorFor(e.clientX - wrap.getBoundingClientRect().left));
	} else wrap.scrollLeft += dy;
}, { passive: false });

function setZoom(v, anchorX) {
	zoomVal = clamp(v, 0, 100);
	if (anchorX == null) anchorX = wrap.clientWidth / 2;
	const t = (wrap.scrollLeft + anchorX) / pps;
	pps = 2 * Math.pow(1000, zoomVal / 100);
	sizeInner(); wrap.scrollLeft = t * pps - anchorX; dirty = true;
}
function anchorFor(mouseX) {
	if (S.anchor === 'mouse' && mouseX != null) return mouseX;
	if (S.anchor === 'cursor') { const x = cursor * pps / sr - wrap.scrollLeft; if (x >= 0 && x <= wrap.clientWidth) return x; }
	return wrap.clientWidth / 2;
}
const zoomBy = d => setZoom(zoomVal + d, anchorFor(null));

// ---------- Scrollbar that also zooms (drag the middle to scroll, the edges to zoom) ----------
const hs = $('hs'), thumb = $('thumb'), MINPPS = 2, MAXPPS = 2000;
let hsDrag = null;
const viewSecs = () => wrap.clientWidth / pps;
const extent = () => { const v = viewSecs(); return Math.max(projEnd() / sr * 1.05 + 5, cursor / sr + 5, wrap.scrollLeft / pps + v, v); };
const curExt = () => hsDrag ? hsDrag.ext : extent();
function updateHS() {
	const tw = hs.clientWidth; if (!tw) return;
	const ext = curExt(), w = Math.max(28, viewSecs() / ext * tw), l = clamp(wrap.scrollLeft / pps / ext * tw, 0, tw - w);
	thumb.style.width = w + 'px'; thumb.style.transform = 'translateX(' + l + 'px)';
	const pr = (wrap.offsetWidth - wrap.clientWidth) + 'px'; if ($('hbar').style.paddingRight !== pr) $('hbar').style.paddingRight = pr;
}
function setRange(tL, tR) {
	pps = clamp(wrap.clientWidth / (tR - tL), MINPPS, MAXPPS); zoomVal = 100 * Math.log(pps / 2) / Math.log(1000);
	sizeInner(); wrap.scrollLeft = tL * pps; dirty = true;
}
thumb.onpointerdown = e => {
	e.preventDefault(); thumb.setPointerCapture(e.pointerId);
	const tL = wrap.scrollLeft / pps;
	hsDrag = { mode: e.target.classList.contains('l') ? 'l' : e.target.classList.contains('r') ? 'r' : 'm', x0: e.clientX, tL, tR: tL + viewSecs(), ext: extent(), tw: hs.clientWidth };
};
thumb.onpointermove = e => {
	const d = hsDrag; if (!d) return;
	const dt = (e.clientX - d.x0) / d.tw * d.ext, W = wrap.clientWidth, minV = W / MAXPPS, maxV = W / MINPPS;
	if (d.mode === 'm') wrap.scrollLeft = clamp(d.tL + dt, 0, Math.max(0, d.ext - (d.tR - d.tL))) * pps;
	else if (d.mode === 'l') setRange(clamp(d.tL + dt, Math.max(0, d.tR - maxV), d.tR - minV), d.tR);
	else setRange(d.tL, clamp(d.tR + dt, d.tL + minV, d.tL + maxV));
};
thumb.onpointerup = thumb.onpointercancel = () => { hsDrag = null; };
thumb.ondblclick = () => setRange(0, Math.max(10, projEnd() / sr * 1.05));
hs.onpointerdown = e => { if (e.target !== hs) return; const r = hs.getBoundingClientRect(), ext = extent(), v = viewSecs(); wrap.scrollLeft = clamp((e.clientX - r.left) / r.width * ext - v / 2, 0, Math.max(0, ext - v)) * pps; };
setZoom(zoomVal);

function followView(x) {
	if (S.follow === 'off') return;
	const W = wrap.clientWidth;
	if (S.follow === 'center') wrap.scrollLeft = x - W / 2;
	else if (x > wrap.scrollLeft + W - 40 || x < wrap.scrollLeft) wrap.scrollLeft = x - 60;
}
function cycleFollow() { const m = ['page', 'center', 'off']; S.follow = m[(m.indexOf(S.follow) + 1) % 3]; saveS(); }
$('follow').onclick = e => { const b = e.target.closest('button'); if (b) { S.follow = b.dataset.v; saveS(); } };

// ---------- Shortcuts & settings panel ----------
const toggleScope = () => { S.editAll = !S.editAll; saveS(); dirty = true; };
function toggleSide() {
	S.side = !S.side;
	syncFilesUI();
	saveS();
	dirty = true;
}
function syncFilesUI () {
	$('side').hidden = !S.side;
	if ( S.side ) {
		$('files-btn').classList.add( 'on' )
	} else {
		$('files-btn').classList.remove( 'on' )
	}
}
const ACTIONS = {
	playPause: ['Play / pause (pauses while recording)', () => rec ? pauseRec() : play()],
	record:    ['Record at the cursor / stop recording', () => $('rec').click()],
	pauseRec:  ['Pause / resume recording', pauseRec],
	stop:      ['Stop recording or playback / deselect', () => { if (rec) stopRec(); else if (playing) stopPlay(); else { sel = null; dirty = true; } }],
	split:     ['Split', () => $('split').click()],
	del:       ['Delete selection', () => $('del').click()],
	trim:      ['Trim to selection', () => $('trim').click()],
	silence:   ['Silence selection', () => $('sil').click()],
	undo:      ['Undo', () => $('undo').click()],
	redo:      ['Redo', () => $('redo').click()],
	selectAll: ['Select all', () => { if (!rec) { sel = [0, projEnd()]; dirty = true; } }],
	zoomIn:    ['Zoom in', () => zoomBy(5)],
	zoomOut:   ['Zoom out', () => zoomBy(-5)],
	home:      ['Cursor to start', () => { if (!rec) { cursor = 0; wrap.scrollLeft = 0; dirty = true; } }],
	end:       ['Cursor to end of audio', () => { if (!rec) { cursor = projEnd(); followView(cursor * pps / sr); dirty = true; } }],
	follow:    ['Cycle scroll lock (follow mode)', cycleFollow],
	newTrack:  ['Add track', addTrack],
	prevTrack: ['Select previous track', () => setActive(active - 1)],
	nextTrack: ['Select next track', () => setActive(active + 1)],
	editScope: ['Edit: this track / all tracks', toggleScope],
	toggleFiles: ['Show / hide Files panel', toggleSide],
	settings:  ['Open / close settings', () => toggleSettings()],
	cut:       ['Cut', () => $('cut').click()],
	copy:      ['Copy', () => $('copy').click()],
	paste:     ['Paste at cursor', () => $('paste').click()],
	rename:    ['Rename clip at cursor', () => $('rename').click()],
	saveProject: ['Save project', () => $('saveProj').click()],
	openFile:  ['Open audio / project…', () => $('imp').click()],
	export:    ['Export…', () => togglePop()],
	snap:      ['Snapping on / off', () => togglePref('snap', 'Snapping', 'on', 'off')],
	ripple:    ['Delete closes the gap on / off', () => togglePref('ripple', 'Delete', 'closes the gap', 'leaves a gap')],
	pasteMode: ['Paste inserts on / off', () => togglePref('pasteInsert', 'Paste', 'inserts', 'overwrites')],
	delOpposite: ['Delete the other way, once (gap open / closed)', () => doDelete(!S.ripple)],
	pasteOpposite: ['Paste the other way, once (overwrite / insert)', () => doPaste(!S.pasteInsert)],
	moveUp:    ['Move track up', () => moveTrack(active, active - 1)],
	moveDown:  ['Move track down', () => moveTrack(active, active + 1)]
};
function comboOf(e) {
	let k = e.key;
	if (['Control', 'Shift', 'Alt', 'Meta'].includes(k)) return null;
	k = k === ' ' ? 'Space' : k.length === 1 ? k.toUpperCase() : k;
	const p = [];
	if (e.ctrlKey || e.metaKey) p.push('Ctrl');
	if (e.altKey) p.push('Alt');
	if (e.shiftKey && !(k.length === 1 && !/[A-Z]/.test(k))) p.push('Shift');
	p.push(k); return p.join('+');
}
let listening = null;
const panelOpen = () => !$('modal').hidden;
function toggleSettings() { const m = $('modal'); m.hidden = !m.hidden; listening = null; if (!m.hidden) buildSettings(); }
function togglePref(k, name, onTxt, offTxt) { S[k] = !S[k]; saveS(); dirty = true; setStatus(name + ' ' + (S[k] ? onTxt : offTxt)); syncSettings(); }
function bind(action, combo) {
	let from = null; for (const a in S.keys) if (a !== action && S.keys[a].includes(combo)) from = a;
	for (const a in S.keys) S.keys[a] = S.keys[a].filter(k => k !== combo);
	(S.keys[action] || (S.keys[action] = [])).push(combo); saveS();
	const m = $('kMsg'); if (m) m.textContent = from ? combo + ' was used by "' + ACTIONS[from][0] + '", so it moved to "' + ACTIONS[action][0] + '".' : combo + ' added to "' + ACTIONS[action][0] + '".';
}

document.addEventListener('keydown', e => {
	const combo = comboOf(e); if (!combo) return;
	if (listening) { e.preventDefault(); e.stopPropagation(); const a = listening; listening = null; if (e.key !== 'Escape') bind(a, combo); renderKeys(); return; }
	if (!$('dlg').hidden) return;
	if (!ctx.hidden) { if (e.key === 'Escape') { e.preventDefault(); hideMenu(); } return; }
	if (!$('expPop').hidden && e.key === 'Escape') { e.preventDefault(); closePop(); return; }
	if (openMore() && e.key === 'Escape') { e.preventDefault(); closeMore(); return; }
	if (e.target === ren) return;
	if (panelOpen()) {
		if (e.key === 'Escape') { if (e.target.id === 'kSearch' && e.target.value) { e.target.value = ''; renderKeys(); } else toggleSettings(); }
		return;
	}
	if (e.target.tagName === 'INPUT' && e.target.type === 'text') { if (e.key === 'Escape' || e.key === 'Enter') e.target.blur(); return; }
	const action = Object.keys(S.keys).find(a => S.keys[a].includes(combo));
	if (!action || !ACTIONS[action]) return;
	e.preventDefault();
	if (e.repeat && action !== 'zoomIn' && action !== 'zoomOut') return;
	ACTIONS[action][1]();
}, true);
document.addEventListener('click', e => { const b = e.target.closest('button'); if (b) b.blur(); });
document.addEventListener('change', e => { if (e.target.type !== 'text' && e.target.blur) e.target.blur(); });

$('tSnap').onclick = () => ACTIONS.snap[1](); $('tRipple').onclick = () => ACTIONS.ripple[1](); $('tPaste').onclick = () => ACTIONS.pasteMode[1]();
// ---------- Settings UI: tabs, switches, multi-buttons, searchable shortcuts ----------
const getPath = (o, p) => p.split('.').reduce((a, k) => a && a[k], o);
const setPath = (o, p, v) => { const a = p.split('.'), l = a.pop(); a.reduce((x, k) => x[k], o)[l] = v; };
const wavMB = () => (sr * 120 / 1048576).toFixed(1);
const qSeg = [['small', 'Small'], ['medium', 'Medium'], ['high', 'High']];
const SCHEMA = [
	{ id: 'general', title: 'General', sections: [
		{ h: 'Timeline', rows: [
			{ k: 'wheelZoom', t: 'switch', label: 'Mouse wheel zooms', hint: 'Off: the wheel pans and Ctrl+wheel zooms. Sideways scrolling always pans, Alt+wheel scrolls the tracks.' },
			{ k: 'zoomSpeed', t: 'range', min: .3, max: 6, step: .1, label: 'Zoom speed' },
			{ k: 'invert', t: 'switch', label: 'Invert zoom direction' },
			{ k: 'anchor', t: 'seg', label: 'Zoom around', opts: [['mouse', 'Pointer'], ['cursor', 'Cursor'], ['center', 'Centre']], hint: 'The point that stays still while you zoom.' },
			{ k: 'follow', t: 'seg', label: 'Follow the playhead', opts: [['off', 'Off'], ['page', 'Page'], ['center', 'Locked']], hint: 'While playing or recording: Off leaves the view alone, Page jumps when the playhead leaves the screen, Locked keeps it centred.' } ] } ] },
	{ id: 'editing', title: 'Editing', sections: [
		{ h: 'Behaviour', rows: [
			{ k: 'editAll', t: 'seg', label: 'Edits apply to', opts: [[false, 'This track'], [true, 'All tracks']] },
			{ k: 'ripple', t: 'switch', label: 'Delete closes the gap', hint: () => 'Later audio shifts left. Hold Shift while clicking Delete (or press ' + keyOf('delOpposite') + ') to ' + (S.ripple ? 'leave a gap' : 'close the gap') + ' just once.' },
			{ k: 'pasteInsert', t: 'switch', label: 'Paste inserts', hint: () => 'Later audio shifts right instead of being overwritten. Shift+click Paste (or ' + keyOf('pasteOpposite') + ') does the opposite once.' } ] },
		{ h: 'Snapping', rows: [
			{ k: 'snap', t: 'switch', label: 'Snap while dragging', hint: () => 'The cursor, selections, moved audio and dropped files stick to nearby edges. Hold ' + S.snapMod[0].toUpperCase() + S.snapMod.slice(1) + ' while dragging to flip it for a moment.' },
			{ k: 'snapTo', t: 'seg', label: 'Snap to', opts: [['clips', 'Clip edges'], ['grid', 'Ruler grid'], ['both', 'Both']], dis: () => !S.snap, hint: 'Clip edges means clip starts and ends on every track, the cursor, the selection and the project start.' },
			{ k: 'snapStr', t: 'seg', label: 'Strength', opts: [[5, 'Light'], [8, 'Normal'], [14, 'Strong']], dis: () => !S.snap, hint: 'How close (in pixels) you need to be before it snaps.' },
			{ k: 'snapMod', t: 'seg', label: 'Bypass key', opts: [['shift', 'Shift'], ['ctrl', 'Ctrl'], ['alt', 'Alt']], hint: 'Hold while dragging to turn snapping off (or on, if it is off).' } ] } ] },
	{ id: 'audio', title: 'Audio', sections: [
		{ h: 'Recording storage', rows: [
			{ t: 'note', show: () => !HAS_OPUS, text: 'Opus encoding needs WebCodecs (Chrome, Edge or NW.js), so WAV is used here.' },
			{ k: 'storeFmt', t: 'seg', label: 'Store recordings as', opts: [['opus', 'Opus'], ['wav', 'WAV']], optDis: v => v === 'opus' && !HAS_OPUS, hint: () => S.storeFmt === 'opus' ? 'Small files, very close to the original for speech.' : 'Lossless, about ' + wavMB() + ' MB per minute.' },
			{ k: 'storeQ', t: 'seg', label: 'Opus quality', opts: qSeg.map(([v, l]) => [v, l, QUALITY[v].kbps + ' kbps']), dis: () => S.storeFmt !== 'opus', hint: () => QUALITY[S.storeQ].kbps + ' kbps - about ' + (QUALITY[S.storeQ].kbps * 7500 / 1048576).toFixed(1) + ' MB per minute (WAV: ' + wavMB() + ').' },
			{ k: 'autosave', t: 'switch', label: 'Save automatically after each recording', hint: 'Saves the open project, or writes the take into the working folder if there is no project.' } ] },
		{ h: 'Export', rows: [
			{ k: 'expFmts.opus', t: 'switch', label: 'Offer Opus (.opus)', dis: () => !HAS_OPUS },
			{ k: 'expFmts.wav', t: 'switch', label: 'Offer WAV (.wav)' },
			{ k: 'expQ', t: 'seg', label: 'Default Opus quality', opts: qSeg.map(([v, l]) => [v, l, QUALITY[v].kbps + ' kbps']) } ] } ] },
	{ id: 'keys', title: 'Shortcuts', keys: true }
];
const keyOf = a => (S.keys[a] || [])[0] || 'no shortcut';
const KGROUPS = {
	'Playback & recording': ['playPause', 'record', 'pauseRec', 'stop', 'home', 'end', 'follow'],
	'Editing': ['split', 'del', 'delOpposite', 'trim', 'silence', 'cut', 'copy', 'paste', 'pasteOpposite', 'rename', 'selectAll', 'undo', 'redo'],
	'Edit modes': ['snap', 'ripple', 'pasteMode', 'editScope'],
	'View': ['zoomIn', 'zoomOut', 'toggleFiles', 'settings'],
	'Tracks': ['newTrack', 'prevTrack', 'nextTrack', 'moveUp', 'moveDown'],
	'File': ['openFile', 'saveProject', 'export']
};
let curTab = 'general'; const syncers = [];
const syncSettings = () => syncers.forEach(f => f());
function buildSettings() {
	const tabs = $('stabs'); tabs.replaceChildren();
	for (const t of SCHEMA) { const b = el('button', '', t.title); b.dataset.t = t.id; b.onclick = () => showTab(t.id); tabs.appendChild(b); }
	showTab(curTab);
}
function control(row) {
	const get = () => getPath(S, row.k), set = v => { setPath(S, row.k, v); fixS(); saveS(); dirty = true; syncSettings(); };
	if (row.t === 'switch') {
		const w = el('span', 'sw'), i = el('input'); i.type = 'checkbox'; i.onchange = () => set(i.checked); w.append(i, el('i'));
		syncers.push(() => { i.checked = !!get(); i.disabled = !!(row.dis && row.dis()); }); return w;
	}
	if (row.t === 'range') {
		const w = el('div', 'rng'), i = el('input'), v = el('span', 'dim'); i.type = 'range'; i.min = row.min; i.max = row.max; i.step = row.step; i.oninput = () => set(+i.value); w.append(i, v);
		syncers.push(() => { i.value = get(); v.textContent = (+get()).toFixed(1) + '×'; }); return w;
	}
	const w = el('div', 'seg');   // multi-button
	for (const [val, label, tip] of row.opts) {
		const b = el('button', '', label); if (tip) b.title = tip; b.onclick = () => set(val); w.appendChild(b);
		syncers.push(() => { b.classList.toggle('on', get() === val); b.disabled = !!(row.dis && row.dis()) || !!(row.optDis && row.optDis(val)); });
	}
	return w;
}
function showTab(id) {
	curTab = id; listening = null; syncers.length = 0;
	[...$('stabs').children].forEach(b => b.classList.toggle('on', b.dataset.t === id));
	const body = $('sbody'); body.replaceChildren(); body.scrollTop = 0;
	const tab = SCHEMA.find(x => x.id === id);
	$('resetKeys').hidden = !tab.keys;
	if (tab.keys) {
		const q = el('input'); q.type = 'search'; q.id = 'kSearch'; q.placeholder = 'Search shortcuts by name or key…'; q.oninput = renderKeys;
		const msg = el('div', 'dim kmsg', 'Click "+ Add", then press the new keys. Click a key to remove it.'); msg.id = 'kMsg';
		const list = el('div', ''); list.id = 'klist'; body.append(q, msg, list); renderKeys(); q.focus();
		return;
	}
	for (const sec of tab.sections) {
		body.appendChild(el('h4', '', sec.h));
		for (const row of sec.rows) {
			if (row.t === 'note') { const n = el('div', 'dim snote', row.text); syncers.push(() => { n.hidden = !row.show(); }); body.appendChild(n); continue; }
			const r = el('div', 'srow'), l = el('div', 'sl'), hint = el('div', 'sh2');
			l.append(el('div', 'st', row.label), hint); r.append(l, el('div', 'sc')); r.lastChild.appendChild(control(row)); body.appendChild(r);
			syncers.push(() => { const h = typeof row.hint === 'function' ? row.hint() : row.hint || ''; hint.textContent = h; hint.hidden = !h; r.classList.toggle('off', !!(row.dis && row.dis())); });
		}
	}
	syncSettings();
}
function renderKeys() {
	const list = $('klist'); if (!list) return;
	const needle = ($('kSearch').value || '').trim().toLowerCase(), groups = { ...KGROUPS };
	const known = new Set(Object.values(KGROUPS).flat()), other = Object.keys(ACTIONS).filter(a => !known.has(a)); if (other.length) groups.Other = other;
	list.replaceChildren(); let shown = 0;
	for (const [g, acts] of Object.entries(groups)) {
		const rows = acts.filter(a => ACTIONS[a] && (!needle || (ACTIONS[a][0] + ' ' + g + ' ' + (S.keys[a] || []).join(' ')).toLowerCase().includes(needle)));
		if (!rows.length) continue;
		list.appendChild(el('div', 'kg', g));
		for (const a of rows) {
			shown++;
			const row = el('div', 'krow'), chips = el('span', 'chips');
			(S.keys[a] || []).forEach(k => { const c = el('span', 'chip', k + ' ×'); c.title = 'Remove this shortcut'; c.onclick = () => { S.keys[a] = S.keys[a].filter(x => x !== k); saveS(); renderKeys(); }; chips.appendChild(c); });
			if (!(S.keys[a] || []).length) chips.appendChild(el('span', 'dim', 'not set'));
			const add = el('button', listening === a ? 'primary' : '', listening === a ? 'Press keys… (Esc cancels)' : '+ Add');
			add.onclick = () => { listening = listening === a ? null : a; renderKeys(); };
			row.append(el('span', 'kl', ACTIONS[a][0]), chips, add); list.appendChild(row);
		}
	}
	if (!shown) list.appendChild(el('div', 'dim', 'No shortcut matches "' + $('kSearch').value + '".'));
}
$('resetKeys').onclick = () => { S.keys = JSON.parse(JSON.stringify(DEFAULT_KEYS)); saveS(); renderKeys(); $('kMsg').textContent = 'Shortcuts are back to their defaults.'; };
$('resetAll').onclick = async () => {
	if (!await dialog({ title: 'Reset all settings?', text: 'Every setting and shortcut goes back to its default.', ok: 'Reset', danger: true })) return;
	Object.assign(S, DEFAULTS()); fixS(); saveS(); syncFilesUI(); dirty = true; showTab(curTab);
};
$('closeCfg').onclick = toggleSettings; $('cfg').onclick = toggleSettings;
$('modal').addEventListener('pointerdown', e => { if (e.target === $('modal')) toggleSettings(); });

// ---------- Toolbars: anything that does not fit moves into a "⋯" menu ----------
const mores = [];
const openMore = () => mores.find(m => !m.menu.hidden);
function closeMore() { mores.forEach(m => { m.menu.hidden = true; }); }
function initOverflow(bar, btn, menu) {
	const items = [...bar.querySelectorAll('.ov')].map(x => ({ el: x, ph: document.createComment(''), p: +x.dataset.p || 0 }));
	items.forEach(i => i.el.before(i.ph));
	const order = [...items].sort((a, b) => a.p - b.p);   // lowest number leaves the bar first
	let queued = false;
	const layout = () => {
		queued = false;
		items.forEach(i => { if (i.el.parentNode === menu) i.ph.after(i.el); });
		btn.hidden = true; const moved = new Set();
		while (bar.scrollWidth > bar.clientWidth + 1 && moved.size < order.length) { btn.hidden = false; const i = order[moved.size]; moved.add(i); menu.appendChild(i.el); }
		items.filter(i => moved.has(i)).forEach(i => menu.appendChild(i.el));   // keep the original order inside the menu
		btn.hidden = !moved.size; if (!moved.size) menu.hidden = true;
	};
	const queue = () => { if (!queued) { queued = true; requestAnimationFrame(layout); } };
	const ro = new ResizeObserver(queue); ro.observe(bar); items.forEach(i => ro.observe(i.el)); addEventListener('resize', queue);
	if (document.fonts) document.fonts.ready.then(queue);
	btn.onclick = () => {
		if (!menu.hidden) return closeMore(); closeMore(); menu.hidden = false;
		const r = btn.getBoundingClientRect(); menu.style.top = (r.bottom + 8) + 'px'; menu.style.left = Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, r.right - menu.offsetWidth)) + 'px';
	};
	menu.onclick = e => { const b = e.target.closest('button'); if (b && !b.closest('.seg') && !b.classList.contains('tog')) closeMore(); };   // toggles stay open so you can flip several
	mores.push({ bar, btn, menu }); queue();
}
document.addEventListener('pointerdown', e => { const m = openMore(); if (m && !m.menu.contains(e.target) && !m.btn.contains(e.target)) closeMore(); }, true);
initOverflow($('top'), $('moreTop'), $('mmTop')); initOverflow($('tools'), $('moreTools'), $('mmTools'));

// ---------- Import ----------
async function decodeMono(ab) {
	ensureCtx(); const x = await ac.decodeAudioData(ab);   // the context is 48 kHz, so everything arrives resampled to the project rate
	if (x.numberOfChannels === 1) return x.getChannelData(0).slice();
	const mono = new Float32Array(x.length);
	for (let ch = 0; ch < x.numberOfChannels; ch++) { const d = x.getChannelData(ch); for (let i = 0; i < d.length; i++) mono[i] += d[i] / x.numberOfChannels; }
	return mono;
}
async function importFile(f, o = {}) { // o.ti: target track (omit = new track), o.pos: start sample (omit = cursor), o.link: file inside the project's recordings
	if (rec) return;
	if (/\.json$/i.test(f.name)) return loadProject(f);
	setStatus('Decoding ' + f.name + '…');
	try {
		const mono = await decodeMono(await f.arrayBuffer());
		pushUndo();
		const name = f.name.replace(/\.[^.]+$/, ''), pos = o.pos ?? cursor; let ti = o.ti;
		if (ti == null) { tracks.push(newTrack(name)); ti = tracks.length - 1; }
		if (o.link) setInfo(mono.buffer, { file: o.link, samples: mono.length, rate: sr });   // already in the project: link it instead of storing a copy
		trackRange(tracks[ti], pos, pos + mono.length, 'del', false);
		tracks[ti].clips.push({ start: pos, buf: mono, name });
		active = ti; dirty = headsDirty = true; setStatus('Added ' + f.name + ' to ' + tracks[ti].name);
	} catch (err) { setStatus('Could not decode ' + f.name); }
}

// ---------- Project data ----------
// Single-file projects (legacy / no folder access) embed base64 16-bit PCM. Folder projects link to files in recordings/.
function b64i16(f, lo, n) {
	const u = new Uint8Array(n * 2), v = new DataView(u.buffer);
	for (let i = 0; i < n; i++) { const x = clamp(f[lo + i], -1, 1); v.setInt16(i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
	let out = ''; for (let i = 0; i < u.length; i += 0x8000) out += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
	return btoa(out);
}
function projectJSON() { // embedded single-file project
	const m = new Map(), srcs = [];
	for (const t of tracks) for (const c of t.clips) {
		const o = c.buf.byteOffset / 4; let s = m.get(c.buf.buffer);
		if (!s) { s = { id: srcs.length, ab: c.buf.buffer, lo: o, hi: o + c.buf.length }; m.set(c.buf.buffer, s); srcs.push(s); }
		s.lo = Math.min(s.lo, o); s.hi = Math.max(s.hi, o + c.buf.length);
	}
	return JSON.stringify({
		app: 'miniaudio', version: 1, sampleRate: sr,
		tracks: tracks.map(t => ({ id: t.id, name: t.name, mute: t.mute, solo: t.solo, clips: t.clips.filter(c => c.buf.length).map(c => { const s = m.get(c.buf.buffer); return { name: c.name || '', start: c.start, src: s.id, off: c.buf.byteOffset / 4 - s.lo, len: c.buf.length }; }) })),
		sources: srcs.map(s => ({ data: b64i16(new Float32Array(s.ab, s.lo * 4, s.hi - s.lo), 0, s.hi - s.lo) }))
	}, null, 1);
}
const resample = (f, k) => { const n = Math.round(f.length * k), o = new Float32Array(n); for (let i = 0; i < n; i++) { const x = i / k, j = Math.floor(x), a = f[j] || 0, b = j + 1 < f.length ? f[j + 1] : a; o[i] = a + (b - a) * (x - j); } return o; };
async function loadProjectData(o, rd) { // rd: the recordings folder of a linked project; omit for embedded projects. Returns the number of missing files.
	ensureCtx(); stopAll(); let missing = 0;
	const k = sr / (o.sampleRate || sr), ks = [];
	const bufs = await Promise.all(o.sources.map(async (s, i) => {
		if (s.data != null) {
			ks[i] = k;
			const bin = atob(s.data), u = new Uint8Array(bin.length); for (let j = 0; j < bin.length; j++) u[j] = bin.charCodeAt(j);
			const i16 = new Int16Array(u.buffer, 0, u.length >> 1), fl = new Float32Array(i16.length);
			for (let j = 0; j < fl.length; j++) fl[j] = i16[j] / (i16[j] < 0 ? 0x8000 : 0x7fff);
			return k === 1 ? fl : resample(fl, k);
		}
		ks[i] = sr / (s.rate || sr);
		const want = Math.round((s.samples || 0) * ks[i]), info = { file: s.file, samples: s.samples, rate: s.rate };
		let b;
		try {
			b = await decodeMono(await (await (await rd.getFileHandle(String(s.file).split('/').pop())).getFile()).arrayBuffer());
			if (want && b.length !== want) { const x = new Float32Array(want); x.set(b.subarray(0, want)); b = x; }   // keep clip offsets exact
		} catch (e) { missing++; b = new Float32Array(want); info.missing = true; }   // a missing file stays linked, so it can be found again
		setInfo(b.buffer, info); return b;
	}));
	nextId = Math.max(nextId, ...o.tracks.map(t => t.id || 0)) + 1;
	tracks = o.tracks.map(t => ({ id: t.id || nextId++, name: t.name || '', mute: !!t.mute, solo: !!t.solo, clips: (t.clips || []).map(c => {
		const start = Math.round(c.start * k), name = c.name || '';
		if (c.silence) { const z = new Float32Array(Math.round(c.len * k)); ZERO.add(z.buffer); return { name, start, buf: z }; }
		const b = bufs[c.src]; if (!b) return null; const q = ks[c.src], off = Math.round(c.off * q);
		return { name, start, buf: b.subarray(off, off + Math.round(c.len * q)) };
	}).filter(Boolean) }));
	if (!tracks.length) tracks = [newTrack()];
	undoStack.length = redoStack.length = 0;   // old snapshots could point at another project's files
	active = 0; cursor = 0; sel = null; wrap.scrollLeft = 0; dirty = headsDirty = true;
	return missing;
}
const confirmDiscard = () => dialog({ title: 'Discard unsaved changes?', text: 'The current session has changes that were not saved.', ok: 'Discard', danger: true });
async function loadProject(f) { // a single-file (embedded) project
	if (rec) return;
	let o; try { o = JSON.parse(await f.text()); } catch (e) {}
	if (!o || o.app !== 'miniaudio' || !Array.isArray(o.tracks) || !Array.isArray(o.sources)) return setStatus(f.name + ' is not a project file');
	if (o.sources.some(s => s.data == null)) return setStatus('This project links to its recordings. Open its folder from the Files panel instead.');
	if (isChanged() && !await confirmDiscard()) return;
	setStatus('Opening ' + f.name + '…');
	await loadProjectData(o); proj = null; savedVer = editVer; takeN = 1;
	$('fname').value = f.name.replace(/(-project)?(-\d+)?\.json$/i, '') || 'mix'; setStatus('Opened project ' + f.name); refreshDir();
}
$('imp').onclick = () => $('file').click();
$('file').onchange = async e => { for (const f of e.target.files) await importFile(f); e.target.value = ''; };

const range = () => ($('selOnly').checked && sel) ? sel : [0, projEnd()];
const BAD = /[\\/:*?"<>|]/;
const safe = s => (String(s || '').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 60)) || 'audio';
const baseName = () => safe($('fname').value || 'mix');
const el = (tag, cls, txt) => { const x = document.createElement(tag); if (cls) x.className = cls; if (txt != null) x.textContent = txt; return x; };
const fmtBytes = n => n < 1024 ? Math.round(n) + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB';
const fmtDur = s => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };
const fmtDate = t => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

// ---------- Codec bridge (Opus / WAV encoding runs in a worker, see codec.js) ----------
let worker = null, jobN = 0; const jobs = new Map();
function codecWorker() {
	if (!worker) {
		worker = new Worker(blobURL(workerMain));
		worker.onmessage = e => {
			const m = e.data, j = jobs.get(m.id); if (!j) return;
			if (m.progress != null) return j.prog && j.prog(m.progress);
			jobs.delete(m.id); m.ok ? j.res(m) : j.rej(new Error(m.error));
		};
		worker.onerror = e => { for (const j of jobs.values()) j.rej(new Error(e.message || 'worker error')); jobs.clear(); worker = null; };
	}
	return worker;
}
const encode = (pcm, o, prog) => new Promise((res, rej) => { const id = ++jobN; jobs.set(id, { res, rej, prog }); codecWorker().postMessage({ id, pcm, kind: o.kind, rate: sr, bitrate: (o.kbps || 64) * 1000 }); });
async function encodeTo(pcm, kind, kbps, prog) { // -> { bytes, samples, rate, kind }; falls back to WAV if Opus is not possible
	if (kind === 'opus' && !HAS_OPUS) kind = 'wav';
	try { return { ...(await encode(pcm, { kind, kbps }, prog)), kind }; }
	catch (e) {
		if (kind !== 'opus') throw e;
		console.warn(e); setStatus('Opus encoding failed (' + e.message + '), using WAV instead');
		return { ...(await encode(pcm, { kind: 'wav' }, prog)), kind: 'wav' };
	}
}

// ---------- Small UI helpers: icons (with text fallbacks until the SVGs exist), dialogs, context menus ----------
const noIcon = new Set();
async function setIcon(elm, name, glyph = '') {
	elm.textContent = glyph;
	if (!name || noIcon.has(name)) return;
	try { const n = await get_ui_component(name); if (n && n.nodeType === 1) elm.replaceChildren(n.cloneNode(true)); else noIcon.add(name); } catch (e) { noIcon.add(name); }
}
function dialog({ title, text = '', value, ok = 'OK', danger = false, cancel = true, rows }) { // resolves to true / the typed text / null (cancelled)
	return new Promise(res => {
		const d = $('dlg'), inp = $('dlgI'), okB = $('dlgOk'), noB = $('dlgNo'), tb = $('dlgR');
		$('dlgT').textContent = title; $('dlgX').textContent = text; $('dlgX').hidden = !text;
		inp.hidden = value === undefined; inp.value = value ?? '';
		tb.replaceChildren(); for (const [k, v] of rows || []) { const r = el('div', 'kv'); r.append(el('b', '', k), el('span', '', String(v))); tb.appendChild(r); }
		okB.textContent = ok; okB.className = danger ? 'danger' : 'primary'; noB.hidden = !cancel;
		const done = v => { d.hidden = true; okB.onclick = noB.onclick = d.onkeydown = null; res(v); };
		okB.onclick = () => done(value === undefined ? true : (inp.value.trim() || null));
		noB.onclick = () => done(null);
		d.onkeydown = e => { if (e.key === 'Escape') (cancel ? noB : okB).click(); else if (e.key === 'Enter' && e.target === inp) okB.click(); };
		d.hidden = false; if (value !== undefined) { inp.focus(); inp.select(); } else okB.focus();
	});
}
const ctx = $('ctx'), hideMenu = () => { ctx.hidden = true; };
function showMenu(e, items) {
	e.preventDefault(); e.stopPropagation(); ctx.replaceChildren();
	for (const it of items) {
		if (it === '-') { ctx.appendChild(document.createElement('hr')); continue; }
		const b = el('button', 'mi' + (it.danger ? ' danger' : '')), ic = el('span', 'fi'); b.disabled = !!it.off; setIcon(ic, it.icon, it.glyph);
		b.append(ic, el('span', '', it.label)); b.onclick = () => { hideMenu(); it.fn(); }; ctx.appendChild(b);
	}
	ctx.hidden = false;
	ctx.style.left = Math.max(4, Math.min(e.clientX, innerWidth - ctx.offsetWidth - 4)) + 'px'; ctx.style.top = Math.max(4, Math.min(e.clientY, innerHeight - ctx.offsetHeight - 4)) + 'px';
}
addEventListener('pointerdown', e => { if (!ctx.hidden && !ctx.contains(e.target)) hideMenu(); }, true);
addEventListener('blur', hideMenu); addEventListener('resize', hideMenu); $('files').addEventListener('scroll', hideMenu);
cv.oncontextmenu = e => { // timeline menu
	e.preventDefault(); if (rec) return;
	const idx = rowAt(e);
	if (e.offsetY >= RH && idx < tracks.length) { setActive(idx); if (!overSel(e)) { cursor = snapSample(posAt(e.offsetX), e, { noCursor: true }); snapGuide = null; sel = null; dirty = true; } }
	const it = (label, icon, glyph, id) => ({ label, icon, glyph, off: $(id).disabled, fn: () => $(id).click() });
	showMenu(e, [it('Cut', 'cut', '✂', 'cut'), it('Copy', 'copy', '⧉', 'copy'), '-',
		{ label: 'Paste and insert', glyph: S.pasteInsert ? '✓' : '', off: !clipboard, fn: () => doPaste(true) }, { label: 'Paste and overwrite', glyph: S.pasteInsert ? '' : '✓', off: !clipboard, fn: () => doPaste(false) }, '-',
		it('Split', 'split', '✂', 'split'), { label: 'Delete and close the gap', glyph: S.ripple ? '✓' : '', off: !sel, fn: () => doDelete(true) }, { label: 'Delete and leave a gap', glyph: S.ripple ? '' : '✓', off: !sel, fn: () => doDelete(false) }, it('Trim to selection', 'trim', '⇥', 'trim'), it('Silence selection', 'silence', '🔇', 'sil'), '-', it('Rename clip', 'rename', '✎', 'rename')]);
};

// ---------- Folder projects: <project>/project.json + <project>/recordings/* ----------
const exists = async (d, n) => { try { await d.getFileHandle(n); return true; } catch (e) {} try { await d.getDirectoryHandle(n); return true; } catch (e) {} return false; };
async function uniqueName(name, d = dir, isDir = false) {
	const m = isDir ? [0, name, ''] : name.match(/^(.*?)(\.[^.]+)?$/); let n = name, i = 2;
	while (await exists(d, n)) n = m[1] + '-' + (i++) + (m[2] || '');
	return n;
}
const writeFile = async (d, name, data) => { const w = await (await d.getFileHandle(name, { create: true })).createWritable(); await w.write(data); await w.close(); };
let writeQ = Promise.resolve();
const queued = fn => { const p = writeQ.then(fn); writeQ = p.catch(() => {}); return p; };   // file naming + writing happen one at a time

const persisting = new WeakMap();
function persistBuf(ab, name) { // stores one source buffer in recordings/ (once) as Opus or WAV, per the settings
	if (srcInfo.has(ab)) return Promise.resolve(srcInfo.get(ab));
	if (persisting.has(ab)) return persisting.get(ab);
	const pr = proj, p = (async () => {
		const r = await encodeTo(new Float32Array(ab), S.storeFmt, QUALITY[S.storeQ].kbps);
		return queued(async () => {
			const fn = await uniqueName(safe(name) + EXT[r.kind], pr.rec);
			await writeFile(pr.rec, fn, r.bytes);
			const info = { file: 'recordings/' + fn, samples: r.samples, rate: r.rate }; setInfo(ab, info); return info;
		});
	})();
	persisting.set(ab, p); const done = () => persisting.delete(ab); p.then(done, done);
	return p;
}
let saving = false;
async function saveProject() {
	if (rec || saving) return;
	if (!proj) {
		if (!dir || await perm() !== 'granted') { saveBlob(new Blob([projectJSON()], { type: 'application/json' }), baseName() + '-project.json'); savedVer = editVer; return; }   // no folder: single embedded file
		const n = await dialog({ title: 'Save as a project', text: 'Creates a folder in ' + dir.name + ' holding the project file and its recordings.', value: baseName() === 'mix' ? 'Untitled project' : baseName(), ok: 'Create' });
		if (!n || !await makeProject(n, false)) return;
	}
	saving = true; const ver = editVer; setStatus('Saving ' + proj.name + '…');
	try {
		const ts = copyTracks(tracks), bufs = new Map();
		for (const t of ts) for (const c of t.clips) if (c.buf.length && !ZERO.has(c.buf.buffer) && !bufs.has(c.buf.buffer)) bufs.set(c.buf.buffer, c.name);
		let n = 0; for (const [ab, nm] of bufs) { if (!srcInfo.has(ab)) setStatus('Encoding recording ' + (++n) + '…'); await persistBuf(ab, nameHint.get(ab) || nm); }
		const ids = new Map(), sources = [];
		const out = { app: 'miniaudio', version: 2, sampleRate: sr, sources, tracks: ts.map(t => ({ id: t.id, name: t.name, mute: t.mute, solo: t.solo, clips: t.clips.filter(c => c.buf.length).map(c => {
			const ab = c.buf.buffer, base = { name: c.name || '', start: c.start };
			if (ZERO.has(ab)) return { ...base, silence: true, len: c.buf.length };
			const info = srcInfo.get(ab); let id = ids.get(info.file);   // buffers of one file share one source entry
			if (id == null) { id = sources.length; ids.set(info.file, id); sources.push({ file: info.file, samples: info.samples, rate: info.rate }); }
			const kf = info.rate / sr; return { ...base, src: id, off: Math.round(c.buf.byteOffset / 4 * kf), len: Math.round(c.buf.length * kf) };
		}) })) };
		await writeFile(proj.dir, 'project.json', JSON.stringify(out, null, 1));
		if (editVer === ver) savedVer = ver;
		setStatus('Saved project ' + proj.name + ' (' + sources.length + ' recording' + (sources.length === 1 ? '' : 's') + ')');
	} catch (e) { console.error(e); setStatus('Save failed: ' + (e.message || e)); }
	saving = false; refreshDir();
}
async function makeProject(name, fresh, parent = dir, ppath = '') {
	try {
		const pn = await uniqueName(safe(name), parent, true), pd = await parent.getDirectoryHandle(pn, { create: true }), rd = await pd.getDirectoryHandle('recordings', { create: true });
		proj = { name: pn, dir: pd, rec: rd, path: ppath ? ppath + '/' + pn : pn };
		if (ppath) expanded.add(ppath); expanded.add(proj.path);
		if (fresh) { tracks = [newTrack()]; active = 0; cursor = 0; sel = null; takeN = 1; undoStack.length = redoStack.length = 0; wrap.scrollLeft = 0; dirty = headsDirty = true; savedVer = editVer; }
		$('fname').value = pn; return true;
	} catch (e) { setStatus('Could not create the project: ' + (e.message || e)); return false; }
}
async function newProject(parent = dir, ppath = '') {
	if (rec) return;
	if (!parent) return setStatus('Open a folder first: projects live inside it');
	if (isChanged() && !await confirmDiscard()) return;
	const n = await dialog({ title: 'New project', text: 'Creates a folder with a recordings subfolder inside ' + parent.name + '.', value: 'Untitled project', ok: 'Create' });
	if (n && await makeProject(n, true, parent, ppath)) await saveProject();
}
async function readProject(h) { try { const f = await (await h.getFileHandle('project.json')).getFile(); return f.size > 4e6 ? null : JSON.parse(await f.text()); } catch (e) { return null; } }
async function openProject(h, path = h.name) {
	if (rec) return;
	if (isChanged() && !await confirmDiscard()) return;
	const o = await readProject(h);
	if (!o || o.app !== 'miniaudio' || !Array.isArray(o.tracks) || !Array.isArray(o.sources)) return setStatus(h.name + ' is not a project folder');
	setStatus('Opening ' + h.name + '…');
	try {
		const rd = await h.getDirectoryHandle('recordings', { create: true }), missing = await loadProjectData(o, rd);
		proj = { name: h.name, dir: h, rec: rd, path }; savedVer = editVer; takeN = 1; $('fname').value = h.name; if (path) expanded.add(path);
		setStatus(missing ? 'Opened ' + h.name + ' - ' + missing + ' recording file' + (missing === 1 ? ' is' : 's are') + ' missing (shown as silence, still linked)' : 'Opened project ' + h.name);
	} catch (e) { console.error(e); setStatus('Could not open the project: ' + (e.message || e)); }
	refreshDir();
}
$('saveProj').onclick = () => saveProject();
async function autosaveTake(fin, stamp) {
	if (proj) return saveProject();
	if (!dir || await perm() !== 'granted') return;
	try { const r = await encodeTo(fin.buf, S.storeFmt, QUALITY[S.storeQ].kbps); await saveBlob(new Blob([r.bytes], { type: MIME[r.kind] }), stamp + EXT[r.kind]); }
	catch (e) { setStatus('Auto-save failed: ' + (e.message || e)); }
}

// ---------- Storage: how much of recordings/ is used, trimmed away, or not referenced at all ----------
let lastStats = null, statTimer = 0;
const scheduleStats = () => { if (proj && S.side) { clearTimeout(statTimer); statTimer = setTimeout(updateStats, 500); } };
async function storageStats() {
	if (!proj) return null;
	const files = new Map();
	for await (const [n, h] of proj.rec.entries()) if (h.kind === 'file' && AUDIO.test(n)) files.set('recordings/' + n, (await h.getFile()).size);
	const use = new Map();
	for (const t of tracks) for (const c of t.clips) {
		const ab = c.buf.buffer, info = srcInfo.get(ab); if (!info || !c.buf.length) continue;
		let u = use.get(info.file); if (!u) use.set(info.file, u = { total: ab.byteLength / 4, r: [] });
		const o = c.buf.byteOffset / 4; u.r.push([o, o + c.buf.length]);
	}
	let used = 0, trimmed = 0, orphan = 0; const orphans = [];
	for (const [f, size] of files) {
		const u = use.get(f);
		if (!u) { orphan += size; orphans.push(f.split('/').pop()); continue; }
		u.r.sort((a, b) => a[0] - b[0]); let cov = 0, end = -1;
		for (const [a, b] of u.r) { const s = Math.max(a, end); if (b > s) { cov += b - s; end = b; } }   // union of the used ranges
		const fr = Math.min(1, cov / u.total); used += size * fr; trimmed += size * (1 - fr);
	}
	return { total: used + trimmed + orphan, used, trimmed, orphan, orphans, usedFiles: new Set(use.keys()), count: files.size };
}
function renderStorage() {
	$('store').hidden = !proj; if (!proj || !lastStats) return;
	const s = lastStats, T = s.total || 1, pc = x => (x / T * 100) + '%';
	$('sbU').style.width = pc(s.used); $('sbT').style.width = pc(s.trimmed); $('sbO').style.width = pc(s.orphan);
	$('sinfo').innerHTML = '<div class="lg"><i style="background:var(--accent)"></i>In use<span class="sp"></span>' + fmtBytes(s.used) + '</div>'
		+ '<div class="lg" title="Parts of recordings that no clip uses any more (cut or trimmed away)"><i style="background:#f5b82e"></i>Trimmed-away audio<span class="sp"></span>' + fmtBytes(s.trimmed) + '</div>'
		+ '<div class="lg" title="Files in recordings/ that no clip refers to"><i style="background:var(--red)"></i>Unreferenced files (' + s.orphans.length + ')<span class="sp"></span>' + fmtBytes(s.orphan) + '</div>'
		+ '<div class="lg dim">Total in recordings/<span class="sp"></span>' + fmtBytes(s.total) + ' · ' + s.count + ' file' + (s.count === 1 ? '' : 's') + '</div>';
	$('cleanBtn').disabled = !s.orphans.length || !!rec;
}
async function updateStats() {
	if (!proj) return;
	try { lastStats = await storageStats(); } catch (e) { return; }
	renderStorage();
	document.querySelectorAll('[data-rf]').forEach(r => r.classList.toggle('unused', !lastStats.usedFiles.has(r.dataset.rf)));
}
async function cleanUp() {
	if (!proj || rec) return;
	let s = await storageStats(); if (!s || !s.orphans.length) return setStatus('Nothing to clean up');
	const names = s.orphans.slice(0, 5).join(', ') + (s.orphans.length > 5 ? ' and ' + (s.orphans.length - 5) + ' more' : '');
	if (!await dialog({ title: 'Clean up recordings', text: 'Deletes ' + s.orphans.length + ' file' + (s.orphans.length === 1 ? '' : 's') + ' that no clip uses (' + fmtBytes(s.orphan) + '): ' + names + '. The project is saved first and the undo history is cleared, so this cannot be undone.', ok: 'Delete files', danger: true })) return;
	await saveProject();
	s = await storageStats(); let n = 0;
	for (const f of s.orphans) { try { await proj.rec.removeEntry(f); n++; } catch (e) { console.error(e); } }
	undoStack.length = redoStack.length = 0;
	setStatus('Removed ' + n + ' unused file' + (n === 1 ? '' : 's') + ' (' + fmtBytes(s.orphan) + ' freed)'); refreshDir();
}
$('cleanBtn').onclick = cleanUp;

// ---------- Export (one button, one popup) ----------
let exporting = false;
const closePop = () => { $('expPop').hidden = true; };
function syncPop() {
	const fm = ['opus', 'wav'].filter(k => S.expFmts[k] && (k !== 'opus' || HAS_OPUS));
	if (!fm.includes(S.expFmt)) S.expFmt = fm[0];
	const seg = $('expFmtSeg'); seg.replaceChildren();
	for (const k of fm) { const b = el('button', k === S.expFmt ? 'on' : '', k === 'opus' ? 'Opus' : 'WAV'); b.dataset.v = k; b.title = k === 'opus' ? 'Small, lossy (.opus)' : 'Lossless 16-bit (.wav)'; seg.appendChild(b); }
	const q = $('expQSeg'); q.replaceChildren();
	for (const k in QUALITY) { const b = el('button', k === S.expQ ? 'on' : '', QUALITY[k].label); b.dataset.v = k; b.title = QUALITY[k].kbps + ' kbps'; q.appendChild(b); }
	$('expQRow').hidden = S.expFmt !== 'opus';
	const [a, b] = range(), dur = (b - a) / sr;
	$('expInfo').textContent = fmtDur(dur) + ' · about ' + fmtBytes(S.expFmt === 'opus' ? QUALITY[S.expQ].kbps * 125 * dur : dur * sr * 2 + 44) + (S.expFmt === 'opus' ? ' · ' + QUALITY[S.expQ].kbps + ' kbps' : '');
	$('expGo').disabled = exporting || b <= a;
}
function togglePop() {
	const p = $('expPop'); if (!p.hidden) return closePop();
	if (rec || !projEnd()) return;
	syncPop(); p.hidden = false;
	const r = $('expBtn').getBoundingClientRect(); p.style.top = (r.bottom + 8) + 'px'; p.style.left = Math.max(8, Math.min(innerWidth - p.offsetWidth - 8, r.right - p.offsetWidth)) + 'px';
}
$('expBtn').onclick = togglePop;
$('expFmtSeg').onclick = e => { const b = e.target.closest('button'); if (b) { S.expFmt = b.dataset.v; saveS(); syncPop(); } };
$('expQSeg').onclick = e => { const b = e.target.closest('button'); if (b) { S.expQ = b.dataset.v; saveS(); syncPop(); } };
$('selOnly').onchange = syncPop;
document.addEventListener('pointerdown', e => { const p = $('expPop'); if (!p.hidden && !p.contains(e.target) && !$('expBtn').contains(e.target)) closePop(); }, true);
$('expGo').onclick = async () => {
	if (exporting || rec) return; const [a, b] = range(); if (b <= a) return;
	exporting = true; $('expGo').disabled = true;
	try {
		const r = await encodeTo(mix(a, b), S.expFmt, QUALITY[S.expQ].kbps, p => setStatus('Encoding ' + Math.round(p * 100) + '%'));
		closePop();
		await saveBlob(new Blob([r.bytes], { type: MIME[r.kind] }), baseName() + EXT[r.kind], proj ? await proj.dir.getDirectoryHandle('exports', { create: true }) : undefined);
	} catch (e) { console.error(e); setStatus('Export failed: ' + (e.message || e)); }
	exporting = false; $('expGo').disabled = false;
};

// ---------- Folder access (File System Access API, handle remembered in IndexedDB) ----------
const FS = 'showDirectoryPicker' in window, AUDIO = /(\.(wav|mp3|ogg|oga|opus|webm|flac|m4a|aac)|-project(-\d+)?\.json)$/i;
let dir = null;
const idb = {
	open: () => new Promise((res, rej) => { const r = indexedDB.open('miniaudio', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }),
	async get(k) { const db = await this.open(); return new Promise((res, rej) => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); },
	async set(k, v) { const db = await this.open(); return new Promise((res, rej) => { const t = db.transaction('kv', 'readwrite'); v === undefined ? t.objectStore('kv').delete(k) : t.objectStore('kv').put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); }); }
};
const dirMsg = s => $('dirMsg').textContent = s;
const perm = async () => { try { return await dir.queryPermission({ mode: 'readwrite' }); } catch (e) { return 'denied'; } };
async function setDir(h) { dir = h; expanded.clear(); try { await idb.set('dir', h); } catch (e) {} await refreshDir(); }

// --- reading audio headers cheaply, for the details shown in the panel
async function probe(f) { // -> { dur, rate, ch, kbps } or null
	try {
		const head = new Uint8Array(await f.slice(0, 96).arrayBuffer()), dv = new DataView(head.buffer), s4 = (u, o) => String.fromCharCode(u[o], u[o + 1], u[o + 2], u[o + 3]);
		if (s4(head, 0) === 'RIFF' && s4(head, 8) === 'WAVE') {
			const ch = dv.getUint16(22, true), rate = dv.getUint32(24, true), bps = dv.getUint32(28, true);
			return bps ? { dur: (f.size - 44) / bps, rate, ch, kbps: bps * 8 / 1000 } : null;
		}
		if (s4(head, 0) === 'OggS') {
			let i = 0; for (; i < 60; i++) if (s4(head, i) === 'Opus' && s4(head, i + 4) === 'Head') break;
			if (i >= 60) return null;
			const pre = dv.getUint16(i + 10, true), ch = head[i + 9], n = Math.min(f.size, 65536), tail = new Uint8Array(await f.slice(f.size - n).arrayBuffer());
			for (let j = tail.length - 27; j >= 0; j--) if (s4(tail, j) === 'OggS') {
				const tv = new DataView(tail.buffer), g = tv.getUint32(j + 6, true) + tv.getUint32(j + 10, true) * 4294967296, dur = (g - pre) / 48000;
				return dur > 0 ? { dur, rate: 48000, ch, kbps: f.size * 8 / dur / 1000 } : null;
			}
		}
	} catch (e) {}
	return null;
}
async function dirStats(h, lim = { n: 4000 }) {
	let files = 0, bytes = 0;
	for await (const [, x] of h.entries()) {
		if (lim.n-- <= 0) break;
		if (x.kind === 'file') { files++; bytes += (await x.getFile()).size; } else { const s = await dirStats(x, lim); files += s.files; bytes += s.bytes; }
	}
	return { files, bytes };
}
const isProjectDir = async h => { try { await h.getFileHandle('project.json'); return true; } catch (e) { return false; } };

// --- the tree
const expanded = new Set(); let treeTok = 0;
async function listDir(h) {
	const out = [];
	for await (const [n, x] of h.entries()) {
		if (n[0] === '.') continue;
		if (x.kind === 'directory') out.push({ n, h: x, dir: true }); else if (AUDIO.test(n)) out.push({ n, h: x });
	}
	return out.sort((a, b) => (b.dir ? 1 : 0) - (a.dir ? 1 : 0) || a.n.localeCompare(b.n, undefined, { numeric: true }));
}
async function addRow(box, it, parent, path, depth, inRec, tok, todo) {
	const row = el('div', 'ent'), chev = el('span', 'chev'), ico = el('span', 'fi'), mid = el('div', 'fm'), meta = el('div', 'fs dim');
	row.style.setProperty('--d', depth); mid.append(el('div', 'fn', it.n), meta); row.append(chev, ico, mid, el('span', 'tag', 'unused')); box.appendChild(row);
	const ent = { n: it.n, h: it.h, dir: !!it.dir, parent, path, proj: false };
	row.oncontextmenu = e => { document.querySelectorAll('.ent.sel').forEach(r => r.classList.remove('sel')); row.classList.add('sel'); showMenu(e, menuFor(ent)); };
	if (it.dir) {
		ent.proj = await isProjectDir(it.h);
		const isOpen = expanded.has(path), cur = !!proj && await proj.dir.isSameEntry(it.h).catch(() => false);
		row.classList.toggle('open', isOpen); row.classList.toggle('cur', cur);
		setIcon(chev, 'chevron', isOpen ? '▾' : '▸'); setIcon(ico, ent.proj ? 'project' : isOpen ? 'folder-open' : 'folder', ent.proj ? '🎙' : isOpen ? '📂' : '📁');
		meta.textContent = ent.proj ? 'Project' : '…'; row.title = ent.proj ? 'Click to expand · double-click to open the project' : 'Click to expand · right-click for more';
		let tm = 0; const toggle = () => { isOpen ? expanded.delete(path) : expanded.add(path); refreshDir(); };
		row.onclick = e => { clearTimeout(tm); if (e.detail > 1) return; tm = setTimeout(toggle, ent.proj ? 220 : 0); };
		row.ondblclick = () => { if (ent.proj) { clearTimeout(tm); openProject(it.h, path); } };
		todo.push(async () => {
			const st = await dirStats(it.h); let t = st.files + (st.files === 1 ? ' file' : ' files') + ' · ' + fmtBytes(st.bytes);
			if (ent.proj) { const o = await readProject(it.h); t = 'Project · ' + (o ? o.tracks.length + (o.tracks.length === 1 ? ' track · ' : ' tracks · ') + o.sources.length + (o.sources.length === 1 ? ' recording · ' : ' recordings · ') : '') + fmtBytes(st.bytes); }
			meta.textContent = t;
		});
		if (isOpen) await renderDir(box, it.h, path, depth + 1, tok, todo);
	} else {
		const f = await it.h.getFile(), isJson = /\.json$/i.test(it.n); ent.size = f.size;
		setIcon(ico, isJson ? 'project' : 'file-audio', isJson ? '🎙' : '♪'); meta.textContent = fmtBytes(f.size) + ' · ' + fmtDate(f.lastModified);
		row.title = isJson ? 'Click to open this project file' : 'Click to add as a new track at the cursor · right-click for more';
		if (inRec) { row.dataset.rf = 'recordings/' + it.n; row.classList.toggle('unused', !!lastStats && !lastStats.usedFiles.has(row.dataset.rf)); }
		row.onclick = () => addFromEntry(ent);
		if (!isJson) todo.push(async () => { const p = await probe(f); if (p) meta.textContent = fmtDur(p.dur) + ' · ' + meta.textContent; });
	}
}
async function renderDir(box, h, path, depth, tok, todo) {
	const inRec = !!proj && await proj.rec.isSameEntry(h).catch(() => false), items = await listDir(h);
	if (!items.length && depth) { const e = el('div', 'ent empty dim', 'Empty'); e.style.setProperty('--d', depth); box.appendChild(e); }
	for (const it of items) { if (tok !== treeTok) return; await addRow(box, it, h, path ? path + '/' + it.n : it.n, depth, inRec, tok, todo); }
}
async function refreshDir() {
	const tok = ++treeTok, list = $('files');
	$('dirName').textContent = dir ? dir.name : 'No folder';
	for (const id of ['forget', 'refresh', 'newProj']) $(id).hidden = !dir;
	$('reconnect').hidden = true;
	if (!FS) { $('openDir').disabled = true; return dirMsg('Folder access needs Chrome, Edge or NW.js. You can still drag audio files onto the window.'); }
	if (!dir) { list.replaceChildren(); renderStorage(); return dirMsg('Open or drop a folder to browse and save audio here. Projects live in folders inside it. It is remembered across reloads.'); }
	if (await perm() !== 'granted') { list.replaceChildren(); $('reconnect').hidden = false; return dirMsg('Click anywhere (or Reconnect) to allow access to this folder again.'); }
	dirMsg('');
	try { lastStats = proj ? await storageStats() : null; } catch (e) { lastStats = null; }
	const box = document.createDocumentFragment(), todo = [];
	try { await renderDir(box, dir, '', 0, tok, todo); } catch (e) { console.error(e); return dirMsg('Could not read this folder: ' + e.message); }
	if (tok !== treeTok) return;
	const st = list.scrollTop; list.replaceChildren(box); list.scrollTop = st;
	if (!list.children.length) dirMsg('Nothing here yet. Right-click to create a project or a folder.');
	renderStorage();
	for (const fn of todo) { if (tok !== treeTok) return; try { await fn(); } catch (e) {} }   // sizes, durations and counts fill in afterwards
}

// --- file operations
async function addFromEntry(ent, o = {}) {
	const f = await ent.h.getFile();
	const linked = proj && !/\.json$/i.test(ent.n) && await proj.rec.isSameEntry(ent.parent).catch(() => false);
	return importFile(f, linked ? { ...o, link: 'recordings/' + ent.n } : o);
}
async function copyTo(h, parent, name) {
	if (h.kind === 'file') return writeFile(parent, name, await h.getFile());
	const d = await parent.getDirectoryHandle(name, { create: true });
	for await (const [n, x] of h.entries()) await copyTo(x, d, n);
}
async function moveEnt(ent, nn) {
	if (typeof ent.h.move === 'function') { try { await ent.h.move(nn); return; } catch (e) {} }
	await copyTo(ent.h, ent.parent, nn); await ent.parent.removeEntry(ent.n, { recursive: true });
}
async function renameEnt(ent) {
	const n = await dialog({ title: 'Rename ' + (ent.dir ? 'folder' : 'file'), value: ent.n, ok: 'Rename' }); if (!n || n === ent.n) return;
	if (BAD.test(n)) return setStatus('A name cannot contain \\ / : * ? " < > |');
	if (await exists(ent.parent, n)) return setStatus('"' + n + '" already exists here');
	try {
		const isProj = ent.dir && proj && await proj.dir.isSameEntry(ent.h).catch(() => false);
		const inRec = !ent.dir && proj && await proj.rec.isSameEntry(ent.parent).catch(() => false);
		await moveEnt(ent, n);
		if (isProj) { proj.dir = await ent.parent.getDirectoryHandle(n); proj.rec = await proj.dir.getDirectoryHandle('recordings', { create: true }); proj.name = n; proj.path = ent.path.replace(/[^/]*$/, n); }
		if (inRec) { allInfos.forEach(i => { if (i.file === 'recordings/' + ent.n) i.file = 'recordings/' + n; }); await saveProject(); }   // keep project.json pointing at the new name
		setStatus('Renamed to ' + n);
	} catch (e) { console.error(e); setStatus('Rename failed: ' + (e.message || e)); }
	refreshDir();
}
async function dupEnt(ent) {
	try { const m = ent.n.match(/^(.*?)(\.[^.]+)?$/), nn = await uniqueName(m[1] + '-copy' + (m[2] || ''), ent.parent); await copyTo(ent.h, ent.parent, nn); setStatus('Duplicated as ' + nn); }
	catch (e) { setStatus('Duplicate failed: ' + (e.message || e)); }
	refreshDir();
}
async function delEnt(ent) {
	const holdsProj = !!proj && ent.dir && await ent.h.resolve(proj.dir).catch(() => null) !== null;
	const inRec = !ent.dir && !!proj && await proj.rec.isSameEntry(ent.parent).catch(() => false), used = inRec && lastStats && lastStats.usedFiles.has('recordings/' + ent.n);
	const text = (ent.dir ? 'The folder "' + ent.n + '" and everything in it' : '"' + ent.n + '"') + ' will be deleted permanently.' + (used ? ' Clips in the open project use this file.' : '') + (holdsProj ? ' This includes the project that is open right now.' : '');
	if (!await dialog({ title: 'Delete ' + (ent.dir ? 'folder' : 'file') + '?', text, ok: 'Delete', danger: true })) return;
	try { await ent.parent.removeEntry(ent.n, { recursive: true }); if (holdsProj) proj = null; expanded.delete(ent.path); setStatus('Deleted ' + ent.n); }
	catch (e) { setStatus('Delete failed: ' + (e.message || e)); }
	refreshDir();
}
async function newFolder(parent, ppath) {
	const n = await dialog({ title: 'New folder', value: 'New folder', ok: 'Create' }); if (!n) return;
	if (BAD.test(n)) return setStatus('A name cannot contain \\ / : * ? " < > |');
	if (await exists(parent, n)) return setStatus('"' + n + '" already exists here');
	try { await parent.getDirectoryHandle(n, { create: true }); if (ppath) expanded.add(ppath); setStatus('Created folder ' + n); } catch (e) { setStatus('Could not create the folder: ' + (e.message || e)); }
	refreshDir();
}
async function propsEnt(ent) {
	const rows = [['Name', ent.n], ['Location', dir.name + (ent.path.includes('/') ? '/' + ent.path.replace(/\/[^/]*$/, '') : '')]];
	try {
		if (ent.dir) {
			const st = await dirStats(ent.h); rows.push(['Contents', st.files + (st.files === 1 ? ' file, ' : ' files, ') + fmtBytes(st.bytes)]);
			if (ent.proj) { rows.push(['Type', 'Avaaz project']); const o = await readProject(ent.h); if (o) rows.push(['Tracks', o.tracks.length], ['Recordings', o.sources.length]); }
		} else {
			const f = await ent.h.getFile(), p = await probe(f), x = (ent.n.match(/\.([^.]+)$/) || [, ''])[1].toLowerCase();
			rows.push(['Type', { opus: 'Ogg Opus', ogg: 'Ogg', oga: 'Ogg', wav: 'WAV (PCM)', json: 'Project file' }[x] || x.toUpperCase()], ['Size', fmtBytes(f.size) + ' (' + f.size.toLocaleString() + ' bytes)'], ['Modified', new Date(f.lastModified).toLocaleString()]);
			if (p) rows.push(['Duration', fmtDur(p.dur) + ' (' + p.dur.toFixed(2) + ' s)'], ['Sample rate', p.rate + ' Hz'], ['Channels', p.ch], ['Bitrate', Math.round(p.kbps) + ' kbps']);
			if (proj && await proj.rec.isSameEntry(ent.parent).catch(() => false) && lastStats) rows.push(['In project', lastStats.usedFiles.has('recordings/' + ent.n) ? 'Used by clips' : 'Not used by any clip']);
		}
	} catch (e) {}
	await dialog({ title: 'Properties', rows, ok: 'Close', cancel: false });
}
function menuFor(ent) {
	const m = [], mi = (label, icon, glyph, fn, extra) => ({ label, icon, glyph, fn, ...extra });
	if (ent.dir) {
		if (ent.proj) m.push(mi('Open project', 'project', '▶', () => openProject(ent.h, ent.path)), '-');
		m.push(mi('New project here…', 'new-project', '＋', () => newProject(ent.h, ent.path)), mi('New folder…', 'new-folder', '＋', () => newFolder(ent.h, ent.path)), '-');
	} else if (/\.json$/i.test(ent.n)) m.push(mi('Open project', 'project', '▶', () => addFromEntry(ent)), '-');
	else m.push(mi('Add as new track', 'track-add', '＋', () => addFromEntry(ent)), mi('Insert into selected track at cursor', 'insert', '↴', () => addFromEntry(ent, { ti: active })), '-');
	m.push(mi('Rename…', 'rename', '✎', () => renameEnt(ent)));
	if (!ent.dir) m.push(mi('Duplicate', 'duplicate', '⧉', () => dupEnt(ent)));
	m.push(mi('Delete…', 'trash', '🗑', () => delEnt(ent), { danger: true }), '-', mi('Properties', 'info', 'ⓘ', () => propsEnt(ent)));
	return m;
}
setIcon($('expIco'), 'export', '⭳');
for (const [id, ic, gl] of [['tSnap', 'snap', '🧲'], ['tRipple', 'close-gap', '↔'], ['tPaste', 'paste-insert', '⤓']]) setIcon($(id).firstChild, ic, gl);
$('files').oncontextmenu = e => {
	if (e.target.closest('.ent')) return;
	showMenu(e, dir ? [{ label: 'New project…', icon: 'new-project', glyph: '＋', fn: () => newProject() }, { label: 'New folder…', icon: 'new-folder', glyph: '＋', fn: () => newFolder(dir, '') }, '-', { label: 'Refresh', icon: 'refresh', glyph: '↻', fn: refreshDir }]
		: [{ label: 'Open folder…', icon: 'folder-open', glyph: '📂', fn: () => $('openDir').click() }]);
};

$('openDir').onclick = async () => {
	try { await setDir(await window.showDirectoryPicker({ id: 'miniaudio', mode: 'readwrite' })); }
	catch (e) { if (e.name !== 'AbortError') dirMsg(e.message); }
};
$('newProj').onclick = () => newProject();
$('reconnect').onclick = async () => { try { if (await dir.requestPermission({ mode: 'readwrite' }) === 'granted') refreshDir(); } catch (e) { dirMsg(e.message); } };
$('refresh').onclick = refreshDir;
$('forget').onclick = async () => { dir = null; expanded.clear(); try { await idb.set('dir', undefined); } catch (e) {} refreshDir(); };
$('files-btn').onclick = toggleSide; $('sideClose').onclick = toggleSide;

async function saveBlob(blob, name, to) { // writes into the given folder (or the remembered one) when possible, otherwise downloads
	const d = to || dir;
	if (d && (to || await perm() === 'granted')) {
		try { const fn = await uniqueName(name, d); await writeFile(d, fn, blob); setStatus('Saved ' + fn + ' to ' + d.name + (to ? '' : '')); refreshDir(); return; }
		catch (e) { console.error(e); setStatus('Folder write failed, downloading instead'); }
	}
	const a = document.createElement('a');
	a.href = URL.createObjectURL(blob); a.download = name; a.setAttribute('nwsaveas', name);
	document.body.appendChild(a); a.click(); a.remove(); setStatus('Exported ' + name);
}

// drag & drop: a folder becomes the working folder (or opens, if it is a project), audio files become tracks
const hit = e => { // which track / sample position a drag is over
	const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
	if (x < 0 || x > r.width || y < RH || y > r.height) return null;
	const pos = snapSample(posAt(x), e);
	return { ti: Math.min(tracks.length, Math.floor((y + wrap.scrollTop - RH) / TH)), x: pos * pps / sr - wrap.scrollLeft, pos };
};
window.addEventListener('dragover', e => { e.preventDefault(); $('side').classList.add('drop'); dropHint = hit(e); dirty = true; });
window.addEventListener('dragleave', e => { if (!e.relatedTarget) { $('side').classList.remove('drop'); dropHint = null; snapGuide = null; dirty = true; } });
window.addEventListener('drop', async e => {
	e.preventDefault(); $('side').classList.remove('drop'); const h = hit(e); dropHint = null; snapGuide = null; dirty = true;
	const pend = [...e.dataTransfer.items].filter(i => i.kind === 'file').map(i => i.getAsFileSystemHandle ? i.getAsFileSystemHandle() : Promise.resolve(i.getAsFile()));
	let k = 0;
	for (const p of pend) {
		const x = await p; if (!x) continue;
		if (x.kind === 'directory') { try { if (await x.requestPermission({ mode: 'readwrite' }) === 'granted') { if (await isProjectDir(x)) await openProject(x, ''); else { S.side || toggleSide(); await setDir(x); } } } catch (err) { dirMsg(err.message); } }
		else { // audio lands as a clip where it was dropped; a project file opens the project
			const f = x instanceof File ? x : await x.getFile();
			await importFile(f, h ? { pos: h.pos, ti: k === 0 && h.ti < tracks.length ? h.ti : undefined } : {}); k++;
		}
	}
});

// startup: restore the remembered folder; if the browser wants permission again, the first click re-grants it
(async () => {
	syncFilesUI();
	if (FS) { try { dir = (await idb.get('dir')) || null; } catch (e) {} }
	await refreshDir();
	if (dir && await perm() === 'prompt') document.addEventListener('pointerdown', async () => {
		try { if (await dir.requestPermission({ mode: 'readwrite' }) === 'granted') refreshDir(); } catch (e) {}
	}, { once: true, capture: true });
})();
