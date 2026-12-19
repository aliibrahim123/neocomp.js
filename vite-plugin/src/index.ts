import { isAbsolute, relative, resolve } from 'node:path';
import type { Plugin } from 'vite';
import { parse } from '@neocomp/core/html-parser';
import MagicString from 'magic-string';
import { walk } from 'oxc-walker';

export interface Options {
	/** Directories to process, relative to Vite's `root`. Defaults to the whole root. */
	include?: string[];
}

const SCRIPT_RE = /\.[cm]?[jt]sx?$/;
const NODE_MODULES_RE = /[\\/]node_modules[\\/]/;

export function neocomp(options: Options = {}): Plugin {
	let include: string[] = [];

	return {
		name: 'neocomp',

		configResolved(config) {
			include = (options.include ?? ['.']).map((dir) => resolve(config.root, dir));
		},

		async transform(code, id) {
			const file = id.split('?', 1)[0];
			console.log(id, file);
			if (!SCRIPT_RE.test(file) || NODE_MODULES_RE.test(file)) return null;
			if (
				!include.some((dir) => {
					const rel = relative(dir, resolve(file));
					return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
				})
			)
				return null;

			if (!code.includes('html`')) return null;

			const chunks: string[] = [];
			const fail = (msg: string, pos: number): never => this.error(`neocomp: ${msg}`, pos);

			let editor = new MagicString(code);
			walk(this.parse(code), {
				enter: (node) => {
					if (node.type !== 'TaggedTemplateExpression') return;
					if (node.tag.type !== 'Identifier' || node.tag.name !== 'html') return;

					const quasis = node.quasi.quasis;
					const chunkId = chunks.length;
					chunks.push('');

					const parts = quasis.map((q) => {
						if (q.value.cooked == null)
							fail('invalid escape sequence in html template', q.start);
						return q.value.cooked as string;
					});

					quasis.forEach((q, i) => {
						const isFirst = i === 0;
						const isLast = i === quasis.length - 1;
						const before = code[q.start - 1];
						const after = code.slice(q.end, q.end + (isLast ? 1 : 2));
						if (before !== (isFirst ? '`' : '}') || after !== (isLast ? '`' : '${')) {
							fail('unexpected template element range from parser', q.start);
						}
						editor.overwrite(
							q.start - 1,
							q.start,
							isFirst ? `.__add(__neocomp_chunk_${chunkId}, [` : ', ',
						);
						if (q.end > q.start) editor.remove(q.start, q.end);
						if (isLast) editor.overwrite(q.end, q.end + 1, '])');
						else editor.remove(q.end, q.end + 2);
					});

					chunks[chunkId] =
						`const __neocomp_chunk_${chunkId} = ${JSON.stringify(parse(parts))};`;
				},
			});
			if (chunks.length === 0) return null;

			editor.prepend(chunks.join('\n') + '\n');
			return { code: editor.toString(), map: editor.generateMap({ hires: 'boundary' }) };
		},
	};
}
