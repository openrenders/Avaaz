// Codec layer. workerMain() and workletMain() are stringified into Blob URLs (see blobURL), so they
// load from any origin (file://, NW.js, http) and must stay self-contained: no outside variables.

const blobURL = fn => URL.createObjectURL(new Blob(['(' + fn + ')()'], { type: 'text/javascript' }));

// ---------- Worker: WebCodecs Opus encoder + Ogg muxer + WAV writer (never blocks the UI) ----------
function workerMain() {
	const crcT = new Uint32Array(256);
	for (let i = 0; i < 256; i++) { let r = i << 24; for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1); crcT[i] = r >>> 0; }
	const crc = u => { let c = 0; for (let i = 0; i < u.length; i++) c = ((c << 8) ^ crcT[((c >>> 24) ^ u[i]) & 255]) >>> 0; return c; };

	function page(pk, gran, seq, flags, serial) { // one Ogg page holding whole packets
		const seg = []; let dl = 0;
		for (const p of pk) { let n = p.length; dl += n; while (n >= 255) { seg.push(255); n -= 255; } seg.push(n); }
		const out = new Uint8Array(27 + seg.length + dl), v = new DataView(out.buffer);
		out.set([79, 103, 103, 83, 0, flags]);
		v.setUint32(6, gran % 4294967296, true); v.setUint32(10, Math.floor(gran / 4294967296), true);
		v.setUint32(14, serial, true); v.setUint32(18, seq, true);
		out[26] = seg.length; out.set(seg, 27);
		let o = 27 + seg.length; for (const p of pk) { out.set(p, o); o += p.length; }
		v.setUint32(22, crc(out), true);
		return out;
	}
	function resample(x, k) { // linear, k = outRate / inRate
		const n = Math.round(x.length * k), o = new Float32Array(n);
		for (let i = 0; i < n; i++) { const p = i / k, a = Math.floor(p), f = p - a; o[i] = x[a] * (1 - f) + (x[Math.min(a + 1, x.length - 1)] || 0) * f; }
		return o;
	}
	async function encodeOpus(id, pcm, rate, bitrate) {
		if (typeof AudioEncoder === 'undefined') throw new Error('WebCodecs AudioEncoder is not available');
		if (rate !== 48000) pcm = resample(pcm, 48000 / rate);
		const N = pcm.length; if (!N) throw new Error('nothing to encode');
		const cfg = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate };
		const sup = await AudioEncoder.isConfigSupported(cfg); if (!sup.supported) throw new Error('Opus is not supported here');
		const pk = [], dur = []; let pre = 312, err = null;
		const enc = new AudioEncoder({
			output: (c, m) => {
				const u = new Uint8Array(c.byteLength); c.copyTo(u); pk.push(u); dur.push(Math.round((c.duration || 20000) * 0.048));
				const d = m && m.decoderConfig && m.decoderConfig.description;
				if (d) { const b = new Uint8Array(d.buffer || d, d.byteOffset || 0, d.byteLength); if (b.length >= 12 && b[0] === 79) pre = b[10] | (b[11] << 8); }
			},
			error: e => { err = e; }
		});
		enc.configure(cfg);
		const CH = 24000;
		for (let i = 0; i < N; i += CH) {
			const n = Math.min(CH, N - i);
			const ad = new AudioData({ format: 'f32', sampleRate: 48000, numberOfFrames: n, numberOfChannels: 1, timestamp: Math.round(i * 1e6 / 48000), data: pcm.subarray(i, i + n) });
			enc.encode(ad); ad.close();
			if (err) throw err;
			while (enc.encodeQueueSize > 6) await new Promise(r => setTimeout(r, 2));
			self.postMessage({ id, progress: i / N });
		}
		await enc.flush(); enc.close(); if (err) throw err;
		if (!pk.length) throw new Error('encoder produced no data');

		const head = new Uint8Array(19), hv = new DataView(head.buffer);
		head.set([79, 112, 117, 115, 72, 101, 97, 100, 1, 1]); hv.setUint16(10, pre, true); hv.setUint32(12, 48000, true);
		const vendor = 'Avaaz', tags = new Uint8Array(8 + 4 + vendor.length + 4), tv = new DataView(tags.buffer);
		tags.set([79, 112, 117, 115, 84, 97, 103, 115]); tv.setUint32(8, vendor.length, true);
		for (let i = 0; i < vendor.length; i++) tags[12 + i] = vendor.charCodeAt(i);
		const serial = (Math.random() * 4294967295) >>> 0, pages = [page([head], 0, 0, 2, serial), page([tags], 0, 1, 0, serial)];
		let seq = 2, grp = [], segs = 0, gran = 0; // granule = decoded samples so far, pre-skip included
		for (let i = 0; i < pk.length; i++) {
			const need = ((pk[i].length / 255) | 0) + 1;
			if (grp.length && (segs + need > 255 || grp.length >= 50)) { pages.push(page(grp, gran, seq++, 0, serial)); grp = []; segs = 0; }
			grp.push(pk[i]); segs += need; gran += dur[i];
		}
		pages.push(page(grp, Math.min(gran, pre + N), seq++, 4, serial)); // last page: end of stream, granule trims the padding
		let total = 0; for (const p of pages) total += p.length;
		const out = new Uint8Array(total); let o = 0; for (const p of pages) { out.set(p, o); o += p.length; }
		return { bytes: out.buffer, samples: N, rate: 48000 };
	}
	function encodeWav(d, rate) {
		const buf = new ArrayBuffer(44 + d.length * 2), v = new DataView(buf);
		const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
		w(0, 'RIFF'); v.setUint32(4, 36 + d.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
		v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
		v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
		w(36, 'data'); v.setUint32(40, d.length * 2, true);
		for (let i = 0; i < d.length; i++) { const s = Math.max(-1, Math.min(1, d[i])); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
		return { bytes: buf, samples: d.length, rate };
	}
	self.onmessage = async e => {
		const m = e.data;
		try {
			const r = m.kind === 'opus' ? await encodeOpus(m.id, m.pcm, m.rate, m.bitrate) : encodeWav(m.pcm, m.rate);
			self.postMessage({ id: m.id, ok: true, bytes: r.bytes, samples: r.samples, rate: r.rate }, [r.bytes]);
		} catch (err) { self.postMessage({ id: m.id, ok: false, error: String((err && err.message) || err) }); }
	};
}

// ---------- AudioWorklet: replaces the deprecated ScriptProcessor for recording ----------
function workletMain() {
	class Rec extends AudioWorkletProcessor {
		constructor() {
			super(); this.buf = new Float32Array(512); this.n = 0; this.on = true;
			this.port.onmessage = e => {
				if (e.data !== 'stop') return;
				if (this.n) this.port.postMessage(this.buf.slice(0, this.n)); // flush the tail so no audio is lost
				this.port.postMessage('done'); this.on = false;
			};
		}
		process(inputs) {
			if (!this.on) return false;
			const x = inputs[0] && inputs[0][0]; if (!x) return true;
			for (let i = 0; i < x.length; i++) {
				this.buf[this.n++] = x[i];
				if (this.n === this.buf.length) { this.port.postMessage(this.buf, [this.buf.buffer]); this.buf = new Float32Array(512); this.n = 0; }
			}
			return true;
		}
	}
	registerProcessor('avaaz-rec', Rec);
}
