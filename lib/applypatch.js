'use strict';

// Rebuilds a file from the player's copy and an .fpatch made by mkpatch.py
// (AC-RE-Memory, tools/forge_patch). A patch is a list of operations: copy a
// range of the old file, insert new bytes, or decompress a delta against a
// range of the old file. The result is checked against the SHA-256 in the
// patch, and deleted if it doesn't match.
const fs = require('node:fs');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const {promisify} = require('node:util');

const zstd = promisify(zlib.zstdDecompress);
const COPY_CHUNK = 1 << 24;

function parsePatch(p) {
	let at = 0;
	const u32 = () => {
		at += 4;
		return p.readUInt32LE(at - 4);
	};
	const u64 = () => {
		at += 8;
		return Number(p.readBigUInt64LE(at - 8));
	};
	const bytes = n => {
		at += n;
		return p.subarray(at - n, at);
	};

	if (bytes(10).toString('latin1') !== 'ACBFPATCH\x01') {
		throw new Error('not a patch file');
	}
	const src = {size: u64(), hash: bytes(32).toString('hex')};
	const dst = {size: u64(), hash: bytes(32).toString('hex')};

	const ops = [];
	for (let i = u32(); i > 0; i--) {
		const kind = bytes(1)[0];
		if (kind === 0) {
			ops.push({kind, off: u64(), len: u64()});
		} else if (kind === 1) {
			ops.push({kind, len: u64()});
		} else {
			const off = u64();
			const srcLen = u64();
			const outLen = u64();
			ops.push({kind, off, srcLen, outLen, frame: bytes(u32())});
		}
	}
	return {src, dst, ops, literals: bytes(u64())};
}

async function applyPatch(oldPath, patchPath, outPath) {
	const {src, dst, ops, literals} = parsePatch(await fs.promises.readFile(patchPath));
	if ((await fs.promises.stat(oldPath)).size !== src.size) {
		throw new Error('patch is for a different source file');
	}
	const lits = await zstd(literals);

	const input = await fs.promises.open(oldPath, 'r');
	const output = await fs.promises.open(outPath, 'w');
	const hash = crypto.createHash('sha256');
	let written = 0;
	const write = async buf => {
		hash.update(buf);
		written += buf.length;
		for (let done = 0; done < buf.length;) {
			done += (await output.write(buf, done)).bytesWritten;
		}
	};
	const readSrc = async (off, len) => {
		const buf = Buffer.allocUnsafe(len);
		for (let done = 0; done < len;) {
			const {bytesRead} = await input.read(buf, done, len - done, off + done);
			if (bytesRead === 0) {
				throw new Error('source file is shorter than expected');
			}
			done += bytesRead;
		}
		return buf;
	};

	let ok = false;
	try {
		let litAt = 0;
		for (const op of ops) {
			if (op.kind === 0) {
				for (let done = 0; done < op.len; done += COPY_CHUNK) {
					await write(await readSrc(op.off + done, Math.min(COPY_CHUNK, op.len - done)));
				}
			} else if (op.kind === 1) {
				await write(lits.subarray(litAt, litAt += op.len));
			} else {
				await write(await zstd(op.frame, {
					dictionary: await readSrc(op.off, op.srcLen),
					params: {[zlib.constants.ZSTD_d_windowLogMax]: 31},
				}));
			}
		}
		ok = written === dst.size && hash.digest('hex') === dst.hash;
	} finally {
		await input.close();
		await output.close();
		if (!ok) {
			await fs.promises.rm(outPath, {force: true});
		}
	}
	if (!ok) {
		throw new Error('patched file failed verification');
	}
}

module.exports = {applyPatch};
