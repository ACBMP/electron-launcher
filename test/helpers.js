'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const sha = data => crypto.createHash('sha256').update(data).digest('hex');

function tempDir(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-launcher-'));
	t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
	return dir;
}

function tree(root, files) {
	for (const [name, content] of Object.entries(files)) {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), {recursive: true});
		fs.writeFileSync(file, content);
	}
	return root;
}

const u32 = n => {
	const b = Buffer.alloc(4);
	b.writeUInt32LE(n);
	return b;
};
const u64 = n => {
	const b = Buffer.alloc(8);
	b.writeBigUInt64LE(BigInt(n));
	return b;
};

// Same layout as mkpatch.py: copy the first half, literal, delta of the rest.
function makePatch(oldData, newData) {
	const half = oldData.length >> 1;
	const literal = newData.subarray(half, half + 5);
	const body = newData.subarray(half + 5);
	const frame = zlib.zstdCompressSync(body, {dictionary: oldData.subarray(half)});
	if (!oldData.subarray(0, half).equals(newData.subarray(0, half))) {
		throw new Error('test data must share its first half');
	}
	const lits = zlib.zstdCompressSync(literal);
	return Buffer.concat([Buffer.from('ACBFPATCH\x01', 'latin1'),
		u64(oldData.length), Buffer.from(sha(oldData), 'hex'), u64(newData.length), Buffer.from(sha(newData), 'hex'),
		u32(3),
		Buffer.from([0]), u64(0), u64(half),
		Buffer.from([1]), u64(literal.length),
		Buffer.from([2]), u64(half), u64(oldData.length - half), u64(body.length), u32(frame.length), frame,
		u64(lits.length), lits]);
}

// Serves `files` with Range support. `flaky` names lose the connection halfway
// through, once.
async function serve(t, files, {flaky = []} = {}) {
	const requests = [];
	const pending = new Set(flaky);
	const server = http.createServer((req, res) => {
		const name = decodeURIComponent(req.url.slice(1));
		requests.push({name, range: req.headers.range});
		const data = files[name];
		if (data === undefined) {
			res.writeHead(404).end();
			return;
		}
		const start = Number(req.headers.range?.match(/bytes=(\d+)-/)?.[1] || 0);
		if (start >= data.length) {
			res.writeHead(416).end();
			return;
		}
		const body = Buffer.from(data).subarray(start);
		res.writeHead(start ? 206 : 200, {'Content-Length': body.length});
		if (pending.delete(name)) {
			res.write(body.subarray(0, body.length >> 1), () => setTimeout(() => res.destroy(), 50));
			return;
		}
		res.end(body);
	});
	await new Promise(resolve => {
		server.listen(0, '127.0.0.1', resolve);
	});
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	return {url: `http://127.0.0.1:${server.address().port}/`, requests};
}

module.exports = {sha, tempDir, tree, makePatch, serve};
