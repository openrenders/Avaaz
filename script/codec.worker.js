'use strict';
// Avaaz codec worker: encodes / decodes audio off the main thread.
//   Opus  -> WebCodecs (AudioEncoder / AudioDecoder) inside an Ogg container (.opus, RFC 7845)
//   WAV   -> 16-bit PCM written by hand, 16/24/32-bit PCM and 32-bit float read back
// Messages in : { id, op: 'encode' | 'decode' | 'caps', ... }
// Messages out: { id, type: 'progress' | 'done' | 'error', ... }

const OPUS_RATE = 48000;
const clamp1 = x => x > 1 ? 1 : x < -1 ? -1 : x;

// ---------- Resampler (windowed sinc, table driven; normalised so DC gain is exactly 1) ----------
const SINC_A = 6, SINC_RES = 1024;
let sincTable = null;
function getSincTable() {
	if (sincTable) return sincTable;
	const t = new Float32Array(SINC_A * SINC_RES + 2), sinc = x => x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
	for (let i = 0; i < t.length; i++) { const d = i / SINC_RES; t[i] = d >= SINC_A ? 0 : sinc(d) * sinc(d / SINC_A); }
	return sincTable = t;
}
function resample(inp, from, to) {
	if (from === to || !inp.length) return inp;
	const T = getSincTable(), ratio = from / to, n = Math.max(1, Math.round(inp.length / ratio)), out = new Float32Array(n);
	const fc = Math.min(1, to / from), half = Math.ceil(SINC_A / fc), L = inp.length;
	for (let i = 0; i < n; i++) {
		const x = i * ratio, c = Math.floor(x);
		let s = 0, ws = 0;
		for (let j = Math.max(0, c - half + 1), e = Math.min(L - 1, c + half); j <= e; j++) {
			const d = Math.abs(j - x) * fc;
			if (d >= SINC_A) continue;
			const w = T[(d * SINC_RES + 0.5) | 0];
			s += inp[j] * w; ws += w;
		}
		out[i] = ws > 1e-9 ? s / ws : 0;
	}
	return out;
}
// force an exact length (trim, or pad with silence)
function fit(a, n) {
	if (!n || a.length === n) return a;
	const o = new Float32Array(n); o.set(a.length > n ? a.subarray(0, n) : a); return o;
}

// ---------- WAV ----------
function encodeWav(d, rate) {
	const buf = new ArrayBuffer(44 + d.length * 2), v = new DataView(buf);
	const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
	w(0, 'RIFF'); v.setUint32(4, 36 + d.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
	v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
	v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
	w(36, 'data'); v.setUint32(40, d.length * 2, true);
	for (let i = 0; i < d.length; i++) { const s = clamp1(d[i]); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
	return buf;
}
function decodeWav(buf) {
	const v = new DataView(buf), u = new Uint8Array(buf), str = (o, n) => String.fromCharCode(...u.subarray(o, o + n));
	if (u.length < 12 || str(0, 4) !== 'RIFF' || str(8, 4) !== 'WAVE') throw new Error('Not a WAV file');
	let tag = 0, ch = 1, rate = 48000, bits = 16, dp = -1, dl = 0, pos = 12;
	while (pos + 8 <= u.length) {
		const id = str(pos, 4), size = v.getUint32(pos + 4, true);
		if (id === 'fmt ' && pos + 24 <= u.length) {
			tag = v.getUint16(pos + 8, true); ch = v.getUint16(pos + 10, true); rate = v.getUint32(pos + 12, true); bits = v.getUint16(pos + 22, true);
			if (tag === 0xfffe && size >= 26 && pos + 8 + 26 <= u.length) tag = v.getUint16(pos + 8 + 24, true);   // WAVE_FORMAT_EXTENSIBLE
		} else if (id === 'data') {
			dp = pos + 8; dl = (size === 0 || size > u.length - dp) ? u.length - dp : size; break;
		}
		pos += 8 + size + (size & 1);
	}
	if (dp < 0) throw new Error('WAV file has no audio data');
	if (!ch) throw new Error('Bad WAV header');
	const bytes = bits >> 3, frame = ch * bytes, n = Math.floor(dl / frame), out = new Float32Array(n);
	if (!((tag === 1 && (bits === 8 || bits === 16 || bits === 24 || bits === 32)) || (tag === 3 && bits === 32))) throw new Error('Unsupported WAV encoding (' + tag + '/' + bits + ')');
	for (let i = 0; i < n; i++) {
		let s = 0;
		for (let c = 0; c < ch; c++) {
			const o = dp + i * frame + c * bytes;
			if (tag === 3) s += v.getFloat32(o, true);
			else if (bits === 16) { const x = v.getInt16(o, true); s += x / (x < 0 ? 0x8000 : 0x7fff); }
			else if (bits === 8) s += (u[o] - 128) / 128;
			else if (bits === 24) { const x = (u[o] | (u[o + 1] << 8) | (u[o + 2] << 16)) << 8 >> 8; s += x / 0x800000; }
			else s += v.getInt32(o, true) / 0x80000000;
		}
		out[i] = s / ch;
	}
	return { data: out, rate };
}

// ---------- Ogg ----------
const CRC = (() => {
	const t = new Uint32Array(256);
	for (let i = 0; i < 256; i++) { let r = i << 24; for (let k = 0; k < 8; k++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1); t[i] = r >>> 0; }
	return t;
})();
function oggCrc(u) { let c = 0; for (let i = 0; i < u.length; i++) c = ((c << 8) ^ CRC[((c >>> 24) & 0xff) ^ u[i]]) >>> 0; return c >>> 0; }

function opusPacketSamples(p) {   // number of 48 kHz samples in one Opus packet (RFC 6716 section 3.1)
	if (!p.length) return 0;
	const t = p[0], c = t >> 3;
	const fs = c < 12 ? [480, 960, 1920, 2880][c & 3] : c < 16 ? [480, 960][c & 1] : [120, 240, 480, 960][c & 3];
	const code = t & 3, frames = code === 0 ? 1 : code === 3 ? (p.length > 1 ? p[1] & 0x3f : 1) : 2;
	return fs * frames;
}

function oggPage(type, granule, serial, seq, segs, parts) {
	let body = 0; for (const p of parts) body += p.length;
	const out = new Uint8Array(27 + segs.length + body), v = new DataView(out.buffer);
	out.set([0x4f, 0x67, 0x67, 0x53, 0, type]);
	v.setUint32(6, granule % 4294967296, true); v.setUint32(10, Math.floor(granule / 4294967296), true);
	v.setUint32(14, serial, true); v.setUint32(18, seq, true); out[26] = segs.length;
	out.set(segs, 27);
	let o = 27 + segs.length; for (const p of parts) { out.set(p, o); o += p.length; }
	v.setUint32(22, oggCrc(out), true);   // CRC field is zero while hashing
	return out;
}
const lacing = len => { const s = []; let n = len; while (n >= 255) { s.push(255); n -= 255; } s.push(n); return s; };

function muxOgg(packets, preskip, inputRate, validSamples) {
	const serial = (Math.random() * 4294967296) >>> 0, pages = [];
	const head = new Uint8Array(19), hv = new DataView(head.buffer);
	head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, 1]);          // "OpusHead", v1, mono
	hv.setUint16(10, preskip, true); hv.setUint32(12, inputRate, true); hv.setInt16(16, 0, true); head[18] = 0;
	const vendor = new TextEncoder().encode('Avaaz'), tags = new Uint8Array(8 + 4 + vendor.length + 4), tv = new DataView(tags.buffer);
	tags.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73]); tv.setUint32(8, vendor.length, true); tags.set(vendor, 12); tv.setUint32(12 + vendor.length, 0, true);
	pages.push(oggPage(0x02, 0, serial, 0, lacing(head.length), [head]));
	pages.push(oggPage(0x00, 0, serial, 1, lacing(tags.length), [tags]));

	let seq = 2, cum = 0, i = 0, total = 0;
	for (const p of packets) total += opusPacketSamples(p);
	const finalGranule = Math.min(total, preskip + validSamples);
	while (i < packets.length) {
		const segs = [], parts = [];
		let g = cum;
		while (i < packets.length && parts.length < 50) {
			const l = lacing(packets[i].length);
			if (segs.length + l.length > 255) break;
			segs.push(...l); parts.push(packets[i]); g += opusPacketSamples(packets[i]); i++;
		}
		const last = i >= packets.length;
		cum = g;
		pages.push(oggPage(last ? 0x04 : 0x00, last ? Math.max(finalGranule, 0) : g, serial, seq++, segs, parts));
	}
	let n = 0; for (const p of pages) n += p.length;
	const out = new Uint8Array(n); let o = 0; for (const p of pages) { out.set(p, o); o += p.length; }
	return out.buffer;
}

function demuxOgg(buf) {
	const u = new Uint8Array(buf), v = new DataView(buf), packets = [];
	let pos = 0, serial = null, granule = -1, pieces = [];
	const flush = () => { let n = 0; for (const p of pieces) n += p.length; const o = new Uint8Array(n); let k = 0; for (const p of pieces) { o.set(p, k); k += p.length; } pieces = []; packets.push(o); };
	while (pos + 27 <= u.length) {
		if (u[pos] !== 0x4f || u[pos + 1] !== 0x67 || u[pos + 2] !== 0x67 || u[pos + 3] !== 0x53) { pos++; continue; }
		const nseg = u[pos + 26], hdr = 27 + nseg;
		if (pos + hdr > u.length) break;
		let body = 0; for (let i = 0; i < nseg; i++) body += u[pos + 27 + i];
		if (pos + hdr + body > u.length) break;   // truncated final page
		const ser = v.getUint32(pos + 14, true);
		if (serial === null) serial = ser;
		if (ser === serial) {
			const lo = v.getUint32(pos + 6, true), hi = v.getUint32(pos + 10, true);
			if (!(lo === 0xffffffff && hi === 0xffffffff)) granule = hi * 4294967296 + lo;
			let o = pos + hdr;
			for (let i = 0; i < nseg; i++) {
				const s = u[pos + 27 + i];
				pieces.push(u.subarray(o, o + s)); o += s;
				if (s < 255) flush();
			}
		}
		pos += hdr + body;
	}
	return { packets, granule };
}

// ---------- Opus encode ----------
async function encodeOpus(f, rate, bitrate, report) {
	if (typeof AudioEncoder === 'undefined') throw new Error('This browser has no WebCodecs AudioEncoder');
	const x = resample(f, rate, OPUS_RATE), n = x.length;
	let cfg = { codec: 'opus', sampleRate: OPUS_RATE, numberOfChannels: 1, bitrate, opus: { application: 'audio', frameDuration: 20000, complexity: 10 } };
	let sup = await AudioEncoder.isConfigSupported(cfg);
	if (!sup.supported) { cfg = { codec: 'opus', sampleRate: OPUS_RATE, numberOfChannels: 1, bitrate }; sup = await AudioEncoder.isConfigSupported(cfg); }
	if (!sup.supported) throw new Error('Opus encoding is not supported here');

	const packets = []; let preskip = 312, err = null, gotDesc = false;
	const enc = new AudioEncoder({
		output: (chunk, meta) => {
			const b = new Uint8Array(chunk.byteLength); chunk.copyTo(b); packets.push(b);
			const d = meta && meta.decoderConfig && meta.decoderConfig.description;
			if (d && !gotDesc) {
				const u = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
				if (u.length >= 19 && u[0] === 0x4f && u[1] === 0x70 && u[2] === 0x75 && u[3] === 0x73 && u[4] === 0x48) { preskip = u[10] | (u[11] << 8); gotDesc = true; }
			}
		},
		error: e => { err = e; }
	});
	enc.configure(cfg);
	const CH = OPUS_RATE;   // one second per AudioData
	for (let pos = 0; pos < n; pos += CH) {
		if (err) throw err;
		const m = Math.min(CH, n - pos), d = new Float32Array(m);
		for (let k = 0; k < m; k++) d[k] = clamp1(x[pos + k]);
		const ad = new AudioData({ format: 'f32-planar', sampleRate: OPUS_RATE, numberOfFrames: m, numberOfChannels: 1, timestamp: Math.round(pos * 1e6 / OPUS_RATE), data: d });
		enc.encode(ad); ad.close();
		report(pos / n * 0.95);
		while (enc.encodeQueueSize > 4 && !err) await new Promise(r => { enc.addEventListener('dequeue', r, { once: true }); setTimeout(r, 50); });
	}
	await enc.flush(); enc.close();
	if (err) throw err;
	if (!packets.length) throw new Error('Encoder produced no data');
	return muxOgg(packets, preskip, rate, n);
}

// ---------- Opus decode ----------
async function decodeOpus(buf, report) {
	if (typeof AudioDecoder === 'undefined') throw new Error('This browser has no WebCodecs AudioDecoder');
	const { packets: all, granule } = demuxOgg(buf);
	if (all.length < 3 || String.fromCharCode(...all[0].subarray(0, 8)) !== 'OpusHead') throw new Error('Not an Ogg Opus file');
	const head = all[0], hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
	const ch = head[9], preskip = hv.getUint16(10, true), gainQ8 = hv.getInt16(16, true), family = head[18];
	if (ch < 1 || ch > 2 || family !== 0) throw new Error('Only mono / stereo Opus is supported');
	const packets = all.slice(2);   // [0] OpusHead, [1] OpusTags
	const cfg = { codec: 'opus', sampleRate: OPUS_RATE, numberOfChannels: ch, description: head.slice() };
	const sup = await AudioDecoder.isConfigSupported(cfg);
	if (!sup.supported) throw new Error('Opus decoding is not supported here');

	const chunks = []; let total = 0, err = null, sumSamples = 0;
	const dec = new AudioDecoder({
		output: ad => {
			const n = ad.numberOfFrames, mono = new Float32Array(n), tmp = new Float32Array(n);
			for (let c = 0; c < ad.numberOfChannels; c++) {
				ad.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
				for (let i = 0; i < n; i++) mono[i] += tmp[i] / ad.numberOfChannels;
			}
			ad.close(); chunks.push(mono); total += n;
		},
		error: e => { err = e; }
	});
	dec.configure(cfg);
	let ts = 0;
	for (let i = 0; i < packets.length; i++) {
		if (err) throw err;
		const p = packets[i], s = opusPacketSamples(p);
		if (!s) continue;
		dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(ts * 1e6 / OPUS_RATE), duration: Math.round(s * 1e6 / OPUS_RATE), data: p }));
		ts += s; sumSamples += s;
		if ((i & 255) === 0) report(i / packets.length * 0.9);
		while (dec.decodeQueueSize > 16 && !err) await new Promise(r => { dec.addEventListener('dequeue', r, { once: true }); setTimeout(r, 50); });
	}
	await dec.flush(); dec.close();
	if (err) throw err;

	const pcm = new Float32Array(total); let o = 0;
	for (const c of chunks) { pcm.set(c, o); o += c.length; }
	// Some decoders drop the pre-skip samples themselves, some don't: tell them apart by how much audio came out.
	const skip = total >= sumSamples - (preskip >> 1) ? preskip : 0;
	const valid = granule >= 0 ? Math.max(0, granule - preskip) : Math.max(0, total - skip);
	const out = pcm.slice(Math.min(skip, total), Math.min(total, skip + valid));
	if (gainQ8) { const g = Math.pow(10, gainQ8 / (20 * 256)); for (let i = 0; i < out.length; i++) out[i] *= g; }
	return out;
}

// ---------- Messages ----------
if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
	self.onmessage = async e => {
		const m = e.data, id = m.id, report = p => self.postMessage({ id, type: 'progress', p });
		try {
			if (m.op === 'caps') {
				self.postMessage({ id, type: 'done', caps: { opusEncode: typeof AudioEncoder !== 'undefined', opusDecode: typeof AudioDecoder !== 'undefined' } });
			} else if (m.op === 'encode') {
				let bytes;
				if (m.format === 'wav') bytes = encodeWav(m.data, m.rate);
				else bytes = await encodeOpus(m.data, m.rate, m.bitrate, report);
				self.postMessage({ id, type: 'done', bytes }, [bytes]);
			} else if (m.op === 'decode') {
				let data, rate = m.rate;
				if (m.format === 'wav') ({ data, rate } = decodeWav(m.bytes));
				else { data = await decodeOpus(m.bytes, report); rate = OPUS_RATE; }
				data = fit(resample(data, rate, m.rate || rate), m.length);
				self.postMessage({ id, type: 'done', data }, [data.buffer]);
			} else throw new Error('Unknown op ' + m.op);
		} catch (err) {
			self.postMessage({ id, type: 'error', message: (err && err.message) || String(err) });
		}
	};
}
if (typeof module !== 'undefined') module.exports = { resample, fit, encodeWav, decodeWav, muxOgg, demuxOgg, opusPacketSamples, oggCrc };
