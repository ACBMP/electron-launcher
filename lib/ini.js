'use strict';

// The game's .ini files are hand-editable and hold sections and keys the
// launcher knows nothing about, so we rewrite individual entries in place
// rather than parsing to an object and serialising it back out. Comments,
// ordering, spacing and unknown keys all survive untouched.
//
// A leading ';' or '#' can't match ENTRY_RE, so commented-out entries are left
// alone instead of being silently uncommented.
const INI_SECTION = /^\s*\[([^\]]+)]\s*$/;
const INI_ENTRY = /^(\s*)([A-Za-z0-9_.-]+)(\s*=\s*)(.*)$/;
// An option switched off by commenting it out: ";Foo=1".
const INI_DISABLED = /^\s*[;#]\s?([A-Za-z0-9_.-]+)=\S*$/;

// Every entry in file order, with the comment lines directly above it joined
// into one string — the settings page shows that as the option's help.
function readIniEntries(text) {
	const entries = [];
	let section = '';
	let comments = [];

	for (const line of text.split(/\r?\n/)) {
		const heading = line.match(INI_SECTION);

		if (heading) {
			section = heading[1];
			comments = [];
			continue;
		}

		const comment = line.match(/^\s*[;#]\s?(.*)$/);

		if (comment) {
			// A commented-out entry (";Foo=1") is a disabled option, not a
			// description of the next one. Prose like "false = off" has
			// spaces, which a bare entry doesn't.
			if (!/^[A-Za-z0-9_.-]+=\S*$/.test(comment[1])) {
				comments.push(comment[1].trim());
			}

			continue;
		}

		const entry = line.match(INI_ENTRY);

		if (entry) {
			entries.push({section, name: entry[2], raw: entry[4].trim(), comment: comments.join(' ')});
		}

		comments = [];
	}

	return entries;
}

// `updates` is keyed "Section.Key" with the casing to use if the key has to be
// created. Returns the new file text.
function writeIni(text, updates) {
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const lines = text.split(/\r?\n/);

	const pending = new Map();
	for (const [key, value] of Object.entries(updates)) {
		const dot = key.lastIndexOf('.');
		pending.set(key.toLowerCase(), {
			section: key.slice(0, dot),
			name: key.slice(dot + 1),
			value: String(value),
		});
	}

	// Pass 1: rewrite entries that already exist, keeping their spelling and
	// alignment.
	let section = '';
	const rewritten = lines.map(line => {
		const heading = line.match(INI_SECTION);

		if (heading) {
			section = heading[1];
			return line;
		}

		const entry = line.match(INI_ENTRY);

		if (!entry) {
			return line;
		}

		const key = `${section}.${entry[2]}`.toLowerCase();
		const update = pending.get(key);

		if (!update) {
			return line;
		}

		pending.delete(key);
		return `${entry[1]}${entry[2]}${entry[3]}${update.value}`;
	});

	if (pending.size === 0) {
		return rewritten.join(eol);
	}

	// Pass 2: anything left didn't exist yet. Insert it at the end of its
	// section rather than appending a second [Section] header at the bottom —
	// both parse, but only one still looks like the file the game ships.
	const sectionEnd = new Map();
	section = '';
	rewritten.forEach((line, index) => {
		const heading = line.match(INI_SECTION);

		if (heading) {
			section = heading[1].toLowerCase();
			sectionEnd.set(section, index + 1);
			return;
		}

		if (line.trim()) {
			sectionEnd.set(section, index + 1);
		}
	});

	const missing = new Map();
	for (const {section: name, name: key, value} of pending.values()) {
		const list = missing.get(name) || [];
		list.push(`${key}=${value}`);
		missing.set(name, list);
	}

	const inserts = [];
	for (const [name, entries] of missing) {
		const at = sectionEnd.get(name.toLowerCase());

		if (at === undefined) {
			// Blank line before the new heading, unless the file already ends
			// in one.
			const spacer = rewritten.at(-1)?.trim() ? [''] : [];
			inserts.push({at: rewritten.length, lines: [...spacer, `[${name}]`, ...entries]});
		} else {
			inserts.push({at, lines: entries});
		}
	}

	// Descending, so an earlier insertion can't shift a later index.
	inserts.sort((a, b) => b.at - a.at);
	for (const {at, lines: added} of inserts) {
		rewritten.splice(at, 0, ...added);
	}

	return rewritten.join(eol);
}

// Brings the player's file up to date with the release's: sections and keys it
// doesn't have yet are added with the release's value and the comment above
// them. Everything already there stays as it is, and so does an option the
// player commented out. Returns {text, added}, `added` listing "Section.Key".
function mergeIni(current, release) {
	const idOf = (section, name) => `${section}.${name}`.toLowerCase();
	const lines = current.split(/\r?\n/);
	const known = new Set();
	const sectionEnd = new Map([['', 0]]);
	let section = '';
	lines.forEach((line, index) => {
		const heading = line.match(INI_SECTION);
		if (heading) {
			section = heading[1].toLowerCase();
		}
		if (line.trim()) {
			sectionEnd.set(section, index + 1);
		}
		const name = line.match(INI_ENTRY)?.[2] || line.match(INI_DISABLED)?.[1];
		if (name) {
			known.add(idOf(section, name));
		}
	});

	const added = [];
	const missing = new Map();
	let comments = [];
	let sectionComments = [];
	section = '';
	for (const line of release.split(/\r?\n/)) {
		const heading = line.match(INI_SECTION);
		const entry = line.match(INI_ENTRY);
		if (heading) {
			section = heading[1];
			sectionComments = comments;
		} else if (/^\s*[;#]/.test(line)) {
			if (!INI_DISABLED.test(line)) {
				comments.push(line);
			}
			continue;
		} else if (entry && !known.has(idOf(section, entry[2]))) {
			known.add(idOf(section, entry[2]));
			added.push(`${section}.${entry[2]}`);
			const key = section.toLowerCase();
			if (!missing.has(key)) {
				missing.set(key, {heading: [...sectionComments, `[${section}]`], lines: []});
			}
			missing.get(key).lines.push(...comments, line);
		}
		comments = [];
	}
	if (added.length === 0) {
		return {text: current, added};
	}

	// Existing sections from the bottom up, so an insertion can't shift a later
	// one; then the new sections at the end.
	const existing = [...missing].filter(([key]) => sectionEnd.has(key))
		.sort(([a], [b]) => sectionEnd.get(b) - sectionEnd.get(a));
	for (const [key, block] of existing) {
		lines.splice(sectionEnd.get(key), 0, ...block.lines);
	}
	while (lines.length > 0 && !lines.at(-1).trim()) {
		lines.pop();
	}
	for (const [key, block] of missing) {
		if (!sectionEnd.has(key)) {
			lines.push(...(lines.length > 0 ? [''] : []), ...block.heading, ...block.lines);
		}
	}
	const eol = (current || release).includes('\r\n') ? '\r\n' : '\n';
	return {text: lines.join(eol) + eol, added};
}

module.exports = {readIniEntries, writeIni, mergeIni};
