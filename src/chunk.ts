import type { Element as LiteElement } from './html-parser.ts';
import type { Context } from './index.ts';
import { ROSignal, Signal, type SlabID, StoreProv } from './reactive.ts';

const parse = (globalThis as any).__neocomp_enable_chunk_parsing
	? (await import('./html-parser.ts')).parse
	: () => {
			throw new Error('chunk parsing not enabled');
		};

const chunk_cache = new Map<string[], LiteElement>();

const class_prefix = 'class:';
const style_prefix = 'style:';
const prop_prefix = 'prop:';
const on_prefix = 'on:';
function apply_attr(el: Element, attr: string, value: any) {
	if (attr.startsWith(class_prefix)) el.classList.toggle(attr.slice(class_prefix.length), value);
	else if (attr.startsWith(style_prefix)) {
		(el as HTMLElement).style.setProperty(attr.slice(style_prefix.length), value);
	} else if (attr.startsWith(prop_prefix)) (el as any)[attr.slice(prop_prefix.length)] = value;
	else if (typeof value === 'boolean') el.toggleAttribute(attr, value);
	else if (value === null || value === undefined) el.removeAttribute(attr);
	else el.setAttribute(attr, String(value));
}

function into_node(value: any): Node {
	if (value instanceof Node) return value;
	if (value === null || value === undefined) return document.createTextNode('');
	return document.createTextNode(String(value));
}
function dynamic_node(build: ChunkBuild, el: Element, getter: () => any) {
	let last_node = into_node(getter());
	el.appendChild(last_node);
	if (last_node instanceof Text) {
		build.effect(() => {
			let value = getter();
			if (value === undefined || value === null) last_node.nodeValue = '';
			else last_node.nodeValue = String(value);
		});
	} else {
		build.effect(() => {
			let node = getter();
			el.replaceChild(node, last_node);
			last_node = node;
		});
	}
}

function construct_child(
	build: ChunkBuild,
	el: Element,
	ns: string,
	child: LiteElement['children'][number],
	args: any[],
) {
	if (typeof (child as any)?.tag === 'string') {
		let _child = construct_el(build, child as any, ns, args);
		el.append(_child);
	} else if ((child as any)?.type === 'do') {
		build.__el_stack.push(el);
		args[(child as any).arg](build, el);
		build.__el_stack.pop();
	} else {
		let arg = typeof child === 'number' ? args[child] : child;
		if (arg instanceof ChunkBuild) {
			el.append(arg.base_el);
			if (arg instanceof RemovableChunk && build.slab !== undefined) {
				build.store.add_cleaner(build.slab, () => arg.remove());
			}
		} else if (arg instanceof Signal || arg instanceof ROSignal) {
			dynamic_node(build, el, () => arg.value);
		} else if (typeof arg === 'function') dynamic_node(build, el, arg);
		else el.append(into_node(arg));
	}
}

function construct_el(build: ChunkBuild, lite: LiteElement, ns: string, args: any[]): Element {
	if (lite.tag == 'svg') ns = 'http://www.w3.org/2000/svg';
	let el = ns ? document.createElementNS(ns, lite.tag) : document.createElement(lite.tag);
	for (let { attr, value } of lite.attrs) {
		let arg = typeof value === 'string' ? value : args[value];
		if (attr.startsWith(on_prefix)) {
			el.addEventListener(attr.slice(on_prefix.length), arg);
		} else if (arg instanceof Signal || arg instanceof ROSignal) {
			build.effect(() => apply_attr(el, attr, arg.value));
		} else if (typeof arg === 'function') {
			build.effect(() => apply_attr(el, attr, arg()));
		} else apply_attr(el, attr, arg);
	}
	for (let child of lite.children) construct_child(build, el, ns, child, args);
	return el;
}

/** builder of a ui chunk
 *
 * the `ChunkBuild` is a tree builder for ui, it takes multiple html structure chunks using {@linkcode html} and append them into the target element, possibly with nesting.
 *
 * `ChunkBuild` is a {@linkcode StoreProv} having a specific scope.
 *
 * after a chunk is created, the generated struture can be modify in whatever way as the bindings work on the target elements directly.
 *
 * for the chunk syntax see [chunk reference](../chunk-ref.md)
 * @hideconstructor
 */
export class ChunkBuild extends StoreProv {
	/** the target element of the chunk */
	base_el: Element;
	/** @private */
	__el_stack: Element[];
	constructor(ctx: Context, base_el: Element, slab: SlabID | undefined = undefined) {
		super();
		super.init(ctx, slab);
		this.base_el = base_el;
		this.__el_stack = [base_el];

		// bind methods for distructing ability
		this.html = this.html.bind(this);
		(this.html as any).__add = this.__add.bind(this);
		this.signal = this.signal.bind(this);
		this.effect = this.effect.bind(this);
		this.computed = this.computed.bind(this);
	}

	/** the current element the `ChunkBuild` is working on */
	get cur_el(): Element {
		return this.__el_stack.at(-1)!;
	}

	/** append an html structure at the current element.
	 *
	 * this method is a tagged template that parse the html structure and insert it with the bindings into the current element.
	 *
	 * to enable chunk parsing at runtime import `@neocomp/core/enable_chunk_parsing`.
	 *
	 * for the chunk syntax see [chunk reference](../chunk-ref.md)
	 */
	html(parts: TemplateStringsArray, ...args: any[]) {
		let _parts = parts as any as string[];
		if (chunk_cache.has(_parts)) return this.__add(chunk_cache.get(_parts)!, args);
		let lite = parse(_parts);
		chunk_cache.set(_parts, lite);
		this.__add(lite, args);
	}
	/** @private append parsed chunk */
	__add(lite: LiteElement, args: any[]) {
		for (let child of lite.children) construct_child(this, this.cur_el, '', child, args);
	}
}

/** a {@linkcode ChunkBuild} that can be removed
 *
 * it has its own scope
 */
export class RemovableChunk extends ChunkBuild {
	/** remove the chunk with its own scope */
	remove() {
		this.base_el.remove();
		if (this.slab != undefined) this.store.remove_slab(this.slab);
	}
}

/** show the element based on a boolean.
 *
 * the `value` can be a static boolean, or a dynamic signal or computed expression that returns a boolean.
 *
 * this function is used as a do block and uses the css `display: none` to hide the element.
 */
export function show_if(value: boolean | Signal<boolean> | ROSignal<boolean> | (() => boolean)) {
	return (build: ChunkBuild, el: HTMLElement) => {
		if (value == false) el.style.display = 'none';
		else if (value instanceof Signal || value instanceof ROSignal) {
			build.effect(() => (el.style.display = value.value ? '' : 'none'));
		} else if (typeof value === 'function') {
			build.effect(() => (el.style.display = value() ? '' : 'none'));
		}
	};
}
