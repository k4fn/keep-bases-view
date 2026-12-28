"use strict";

const obsidian = require("obsidian");

const KEEP_VIEW_TYPE = "keep-grid-view";
const HOVER_SOURCE = "keep-bases-view";
const DEBOUNCE_MS = 50;
// Scrolling less than this keeps the mounted cards as they are. The smallest
// overscan is 600px, so no gap can show.
const WINDOW_STEP_PX = 120;
const MEASURE_BATCH = 40;
// Smaller batches keep frames short while no visible card is waiting.
const BACKGROUND_MEASURE_BATCH = 10;
// How many cards below the window are measured while the view is idle.
const IDLE_MEASURE_AHEAD = 300;
// How long the current cards stay up while changed cards are measured.
const UPDATE_WAIT_MS = 300;

function lruSet(cache, key, value, limit) {
	cache.delete(key); cache.set(key, value);
	while (cache.size > limit) cache.delete(cache.keys().next().value);
}

// Keep-style checklists on cards: a small list parser, and the split of a
// list into the items that stay on top and its completed items.
const LIST_QUOTE = /^(?: {0,3}>[ \t]?)*/;
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])(?: +|\t)(?:\[(.)\](?:[ \t]|$))?(.*)$/;
const LIST_RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const LIST_FENCE = /^[ \t]*(`{3,}|~{3,})/;
const HAS_CHECKED_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?: +|\t)\[[^ ]\](?:[ \t]|$)/m;
// Starts a line that extractBodyMarkdownInfo adds for the Completed section,
// followed by H (header), G (ghost parent), C (completed row) or M (the
// "+ N ticked items" line).
const KEEP_ROW = "\u001f";

function listIndentColumns(indent) {
	let cols = 0;
	for (const ch of indent) cols = ch === "\t" ? cols + 4 - (cols % 4) : cols + 1;
	return cols;
}

// The lists of a note body. Lists in blockquotes and callouts are left alone.
function parseChecklists(lines) {
	const lists = [];
	let list = null, listKind = "", listQuoteDepth = 0, stack = [], last = null, blanks = [], fence = null;
	const close = () => {
		if (list) {
			list.endLine = Math.max(...list.items.map(it => it.ownLines[it.ownLines.length - 1]));
			list.hasCheckbox = listQuoteDepth === 0 && list.items.some(it => it.status !== null);
			for (const it of list.items) {
				let boxedAncestor = false;
				for (let p = it.parent; p; p = p.parent) if (p.status !== null) { boxedAncestor = true; break; }
				it.kind = it.status !== null ? "checkbox" : boxedAncestor ? "content" : "plain";
			}
			lists.push(list);
		}
		list = null; stack = []; last = null; blanks = [];
	};
	const flushBlanks = () => { if (last) last.ownLines.push(...blanks); blanks = []; };

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const quote = LIST_QUOTE.exec(line)[0];
		const quoteDepth = quote.split(">").length - 1;
		const rest = line.slice(quote.length);

		if (fence) {
			if (fence.owner) fence.owner.ownLines.push(i);
			const m = LIST_FENCE.exec(rest);
			if (m && m[1][0] === fence.char && m[1].length >= fence.len && rest.trim() === m[1]) fence = null;
			continue;
		}
		if (list && quoteDepth !== listQuoteDepth) close();
		if (rest.trim() === "") { if (list) blanks.push(i); continue; }
		if (LIST_RULE.test(rest)) { close(); continue; }

		const m = LIST_ITEM.exec(rest);
		if (m) {
			const cols = listIndentColumns(m[1]), kind = m[2][m[2].length - 1];
			while (stack.length && stack[stack.length - 1].indentCols >= cols) stack.pop();
			// A different marker at the top level starts a new list (CommonMark).
			if (list && stack.length === 0 && kind !== listKind) close();
			if (!list) {
				// Four or more columns without a parent is an indented code block.
				if (cols > 3) continue;
				list = { items: [], endLine: i, hasCheckbox: false };
				listKind = kind; listQuoteDepth = quoteDepth;
			}
			flushBlanks();
			const parent = stack[stack.length - 1] ?? null;
			const item = { index: list.items.length, ownLines: [i], indent: m[1], indentCols: cols,
				status: m[3] === undefined ? null : m[3][0], text: m[4], kind: "plain", parent };
			list.items.push(item); stack.push(item); last = item;
			continue;
		}

		// Any other text belongs to the innermost open item whose content it is indented to.
		const fenceOpen = LIST_FENCE.exec(rest);
		let owner = null;
		if (list) {
			const cols = listIndentColumns(/^[ \t]*/.exec(rest)[0]);
			while (stack.length && stack[stack.length - 1].indentCols + 2 > cols) stack.pop();
			owner = stack[stack.length - 1] ?? null;
			if (owner) { flushBlanks(); owner.ownLines.push(i); last = owner; }
			else close();
		}
		if (fenceOpen) fence = { char: fenceOpen[1][0], len: fenceOpen[1].length, owner };
	}
	close();
	return lists;
}

// Splits a list into the items that stay on top and the Completed section.
// An item stays on top if it, or anything below it, is unchecked. Completed
// items are listed under ghosts of the ancestors that stay on top.
function partitionChecklist(list) {
	const items = list.items;
	const hasUnchecked = new Array(items.length).fill(false);
	for (let i = items.length - 1; i >= 0; i--) {
		const it = items[i];
		if (it.status === " ") hasUnchecked[i] = true;
		if (hasUnchecked[i] && it.parent) hasUnchecked[it.parent.index] = true;
	}
	const onTop = new Array(items.length).fill(true);
	for (const it of items) {
		if (it.kind === "checkbox") onTop[it.index] = hasUnchecked[it.index];
		else if (it.kind === "content") onTop[it.index] = onTop[it.parent.index];
	}
	const below = new Array(items.length).fill(0);
	for (let i = items.length - 1; i >= 0; i--) {
		const it = items[i];
		if (it.parent) below[it.parent.index] += below[i] + (!onTop[i] && it.kind === "checkbox" ? 1 : 0);
	}
	const result = { top: 0, completed: [], count: 0, hidden: [] };
	for (const it of items) {
		if (onTop[it.index]) {
			result.top++;
			if (below[it.index] > 0) result.completed.push({ item: it, kind: "ghost" });
		} else {
			result.hidden.push(it);
			if (it.kind === "checkbox") result.count++;
			result.completed.push({ item: it, kind: it.kind === "checkbox" ? "item" : "content" });
		}
	}
	return result;
}

// Rewrites a note body for a card: completed items leave their place.
// mode "full": each list is followed by "N Completed items" and its completed
// items under ghost parents. mode "open": completed items are left out; the
// list ends with "+ N ticked items", if the card has room for that line.
function keepChecklistBody(body, mode) {
	const lines = body.split("\n").map(line => line.endsWith("\r") ? line.slice(0, -1) : line);
	const hidden = new Set(), sections = new Map();
	for (const list of parseChecklists(lines)) {
		if (!list.hasCheckbox) continue;
		const part = partitionChecklist(list);
		if (!part.count) continue;
		for (const it of part.hidden) for (const l of it.ownLines) hidden.add(l);
		const plural = part.count === 1 ? "" : "s";
		const rows = [];
		if (mode === "full") {
			rows.push(`${KEEP_ROW}H${part.count} Completed item${plural}`);
			for (const { item, kind } of part.completed) {
				const box = kind === "content" || item.status === null ? "" : kind === "ghost" ? " [ ]" : " [x]";
				rows.push(`${KEEP_ROW}${kind === "ghost" ? "G" : "C"}${item.indent}-${box} ${item.text}`);
			}
		} else rows.push(`${KEEP_ROW}M+ ${part.count} ticked item${plural}`);
		sections.set(list.endLine, rows);
	}
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		if (!hidden.has(i)) out.push(lines[i]);
		if (sections.has(i)) out.push(...sections.get(i));
	}
	return out.join("\n");
}

// Obsidian does not show %%comments%% and <!-- comments -->. Code is matched
// first, so that what looks like a comment inside it stays.
const COMMENT_OR_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\1[`~]*[ \t]*(?=\n|(?![\s\S]))|(?![\s\S]))|(?![\s\S]))|(`+)[^\n]*?[^`\n]\2(?!`)|%%[\s\S]*?%%|<!--[\s\S]*?-->/gm;

function removeComments(body) {
	if (!body.includes("%%") && !body.includes("<!--")) return body;
	return body.replace(COMMENT_OR_CODE, match => match.startsWith("%%") || match.startsWith("<!--") ? "" : match);
}

function extractBodyMarkdownInfo(content, maxLines = 25, maxChars = 1000, checklistMode = "") {
	let body = content;
	if (body.startsWith("---")) {
		const end = body.indexOf("\n---", 3);
		if (end !== -1) body = body.slice(end + 4);
		if (end !== -1) { let first = 0; while (first < body.length && /\s/.test(body[first])) first++; body = body.slice(first); }
	}
	body = removeComments(body);
	if (checklistMode && HAS_CHECKED_ITEM.test(body)) body = keepChecklistBody(body, checklistMode);
	let pos = 0, lines = 1;
	const limit = Math.min(body.length, maxChars);
	while (lines <= maxLines) {
		const next = body.indexOf("\n", pos);
		if (next < 0 || next >= limit) { pos = limit; break; }
		if (lines === maxLines) { pos = next; break; }
		pos = next + 1;
		lines++;
	}
	return { markdown: body.slice(0, pos).trim() || null, truncated: pos < body.length };
}

function extractBodyMarkdown(content, maxLines = 25, maxChars = 1000) {
	return extractBodyMarkdownInfo(content, maxLines, maxChars).markdown;
}

function isNullValue(value) {
	try {
		return value instanceof obsidian.NullValue;
	} catch (_) {
		return false;
	}
}

function valueToString(value) {
	if (!value || isNullValue(value)) return "";
	if (Array.isArray(value)) return value.map(valueToString).filter(Boolean).join(" ");
	return value.toString?.().trim?.() ?? "";
}

// Property values contain links as [[target|label]]; cards show only their text.
function valueToDisplayText(value) {
	return valueToString(value).replace(WIKI_LINK, wikiLinkText);
}

const WIKI_LINK = /\[\[([^\]|]+)(?:\|([^\]]+))?]]/g;

// The text Obsidian shows for a link: its label, or "Note > Heading".
function wikiLinkText(_, target, label) {
	return label || target.replace(/^#\^?/, "").replace(/#\^?/g, " > ");
}

function decodeLinkPath(path) {
	try {
		return decodeURIComponent(path);
	} catch (_) {
		return path;
	}
}

function resolveImageFile(raw, filePath, app) {
	if (!raw || /^https?:\/\//i.test(raw)) return null;

	let linkText = raw.replace(/^!\s*/, "");
	const wiki = linkText.match(/^\[\[([^\]|#]+)(?:[|#][^\]]*)?]]/);
	if (wiki) linkText = wiki[1].trim();
	if (!/\.(png|jpe?g|gif|webp|svg|avif)$/i.test(linkText)) {
		linkText = linkText.split(/\s+/).find(part => /\.(png|jpe?g|gif|webp|svg|avif)$/i.test(part)) ?? linkText;
	}

	// Markdown links are usually URL-encoded: "Pasted%20image.png".
	for (const path of new Set([linkText, decodeLinkPath(linkText)])) {
		const file = app.metadataCache.getFirstLinkpathDest(path, filePath)
			?? app.vault.getAbstractFileByPath(obsidian.normalizePath(path));
		if (file instanceof obsidian.TFile) return file;
	}
	return null;
}

function resolveImageSrc(raw, filePath, app) {
	if (!raw) return null;
	if (/^https?:\/\//i.test(raw)) return raw;
	const file = resolveImageFile(raw, filePath, app);
	return file ? app.vault.getResourcePath(file) : null;
}

function escapeWikiLinkPath(path) {
	return String(path ?? "").replace(/]/g, "\\]");
}

// The original colors. styles.css derives the card background from the theme;
// hex is only the swatch in the color picker.
const DEFAULT_CARD_COLORS = [
	{ id: "red", label: "Red", hex: "#f28b82" },
	{ id: "orange", label: "Orange", hex: "#fbbc04" },
	{ id: "yellow", label: "Yellow", hex: "#fff475" },
	{ id: "green", label: "Green", hex: "#ccff90" },
	{ id: "cyan", label: "Cyan", hex: "#a8f0e0" },
	{ id: "blue", label: "Blue", hex: "#aecbfa" },
	{ id: "purple", label: "Purple", hex: "#d7aefb" },
	{ id: "pink", label: "Pink", hex: "#fdcfe8" },
];

// Google Keep's colors, used as is for the card background.
const KEEP_CARD_COLORS = [
	{ id: "coral", label: "Coral", light: "#faafa8", dark: "#77172e" },
	{ id: "peach", label: "Peach", light: "#f39f76", dark: "#692b17" },
	{ id: "sand", label: "Sand", light: "#fff8b8", dark: "#7c4a03" },
	{ id: "mint", label: "Mint", light: "#e2f6d3", dark: "#264d3b" },
	{ id: "sage", label: "Sage", light: "#b4ddd3", dark: "#0c625d" },
	{ id: "fog", label: "Fog", light: "#d4e4ed", dark: "#256377" },
	{ id: "storm", label: "Storm", light: "#aeccdc", dark: "#284255" },
	{ id: "dusk", label: "Dusk", light: "#d3bfdb", dark: "#472e5b" },
	{ id: "blossom", label: "Blossom", light: "#f6e2dd", dark: "#6c394f" },
	{ id: "clay", label: "Clay", light: "#e9e3d4", dark: "#4b443a" },
	{ id: "chalk", label: "Chalk", light: "#efeff1", dark: "#232427" },
];

// The keep_color value for a custom color's name.
function cardColorId(name) {
	return name.trim().toLowerCase().replace(/\s+/g, "-");
}

// "#rrggbb" for a typed color code, with or without "#"; null if it is not one.
function parseHexColor(text) {
	const match = /^#?([0-9a-f]{6})$/i.exec(text.trim());
	return match && `#${match[1].toLowerCase()}`;
}

// h is 0 to 360, s and v are 0 to 1. Grays have no hue, and black has no
// saturation either; those come from previous.
function hexToHsv(hex, previous = { h: 0, s: 0 }) {
	const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
	const v = Math.max(r, g, b), range = v - Math.min(r, g, b);
	if (!v) return { h: previous.h, s: previous.s, v };
	if (!range) return { h: previous.h, s: 0, v };
	let h;
	if (v === r) h = ((g - b) / range + 6) % 6;
	else if (v === g) h = (b - r) / range + 2;
	else h = (r - g) / range + 4;
	return { h: h * 60, s: range / v, v };
}

function hsvToHex({ h, s, v }) {
	const channel = n => {
		const k = (n + h / 60) % 6;
		const value = v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
		return Math.round(value * 255).toString(16).padStart(2, "0");
	};
	return `#${channel(5)}${channel(3)}${channel(1)}`;
}

function applyCardColor(el, color) {
	el.classList.add("kg-palette-color");
	el.style.setProperty("--kg-color-light", color.light);
	el.style.setProperty("--kg-color-dark", color.dark);
}

const MAX_COLUMNS = 20;
const MIN_COLUMN_WIDTH = 80;
const RESIZE_SETTLE_MS = 150;

// Empty input gives 0 (based on card width); anything but a whole number in range gives null.
function parseColumnCount(value) {
	const text = value.normalize("NFKC").trim();
	if (text === "") return 0;
	const count = /^\d+$/.test(text) ? Number(text) : 0;
	return count >= 1 && count <= MAX_COLUMNS ? count : null;
}

function isMobileLayout() {
	return document.body.classList.contains("is-phone") || document.body.classList.contains("is-mobile");
}

class KeepGridView extends obsidian.BasesView {
	constructor(controller, scrollEl, plugin) {
		super(controller);
		this._controller = controller;
		openNewItemsInPopup(this.app ?? plugin?.app, plugin, controller);
		this.plugin = plugin;
		this.type = KEEP_VIEW_TYPE;
		this.hoverPopover = null;

		this._scrollEl = scrollEl;
		this._scrollEl.addClass("kg-container");
		this._contentEl = scrollEl.createDiv({ cls: "kg-content" });
		this._measureEl = scrollEl.createDiv({ cls: "kg-measure" });

		this._renderSignature = null;
		this._renderToken = 0;
		this._masonryRowHeight = 4;
		this._masonryGap = 8;
		this._previewScrollTicking = false;
		this._lastScrollTop = this._scrollEl.scrollTop || 0;
		this._scrollDirection = 1;
		this._virtual = null;
		this._layoutEpoch = 0;
		this._batchRun = null;
		this._statusEl = scrollEl.createDiv({ cls: "kg-measuring-status" });
		this._statusEl.setAttribute("role", "status");
		this._statusEl.hidden = true;
		plugin._views.add(this);
		this._delegatedHandlers = {};
		for (const type of ["click", "contextmenu", "mouseover"]) {
			const handler = event => {
				const card = event.target.closest?.(".kg-card");
				if (!card || !this._contentEl.contains(card)) return;
				// A card in a .base preview belongs to the view in there, which handles it already.
				if (card.closest(".kg-container") !== this._scrollEl) return;
				if (type === "mouseover" && this._scrolling) return;
				if (type === "mouseover") card._kgEnsureButtons?.();
				const action = type === "click" ? event.target.closest?.("[data-kg-action]") : null;
				if (action) { event.stopPropagation(); void card._kgActions?.[action.dataset.kgAction]?.(event); return; }
				card._kgHandlers?.[type]?.(event);
			};
			this._delegatedHandlers[type] = handler;
			this._contentEl.addEventListener(type, handler);
		}
		this._rememberPointer = event => { this._lastClientX = event.clientX; this._lastClientY = event.clientY; };
		this._scrollEl.addEventListener("pointermove", this._rememberPointer, { passive: true });
		this._scrollEl.addEventListener("wheel", this._rememberPointer, { passive: true });
		this._lastLayoutWidth = 0;
		this._resizeTicking = false;
		this._scrollRestoreKey = null;
		this._lastSavedScrollTop = null;
		this._localScrollTop = null;

		this._imagePropertyId = null;
		this._cardTitlePropertyId = null;
		this._cardWidthPc = 240;
		this._cardWidthTablet = 200;
		this._cardWidthMobile = 150;
		this._showTags = true;
		this._showPinned = true;
		this._imageFit = "cover";
		this._showBasePreview = true;
		this._cardMaxHeight = 320;
		this._basePreviewHeight = 150;

		this._onScroll = () => {
			this._scrolling = true;
			this._scrollEl.addClass("kg-scrolling");
			clearTimeout(this._scrollStopTimer);
			this._scrollStopTimer = setTimeout(() => {
				this._scrolling = false;
				this._scrollEl.removeClass("kg-scrolling");
				this._scheduleIdleMeasure();
				const card = this._scrollEl.ownerDocument.elementFromPoint(this._lastClientX ?? -1, this._lastClientY ?? -1)?.closest?.(".kg-card");
				if (card && this._contentEl.contains(card)) card._kgEnsureButtons?.();
			}, 120);
			if (this._previewScrollTicking) return;
			this._previewScrollTicking = true;
			requestAnimationFrame(() => {
				this._previewScrollTicking = false;
				const scrollTop = this._scrollEl.scrollTop || 0;
				this._scrollDirection = scrollTop >= this._lastScrollTop ? 1 : -1;
				this._lastScrollTop = scrollTop;
				this._saveScrollPosition(scrollTop, false);
				if (this._virtual && Math.abs(scrollTop - (this._virtual.renderedTop ?? Infinity)) >= WINDOW_STEP_PX) {
					this._renderVirtualWindow();
				}
			});
		};
		this._scrollEl.addEventListener("scroll", this._onScroll, { passive: true });


		this._resizeObserver = new ResizeObserver(entries => {
			const width = this._getVirtualContentWidth();
			if (width <= 1) {
				this._lastLayoutWidth = 0;
				return;
			}
			// A desktop window can change orientation through its height alone.
			const fixedColumns = this._getFixedColumns();
			if (Math.abs(width - this._lastLayoutWidth) < 1 && fixedColumns === this._lastFixedColumns) return;
			this._lastLayoutWidth = width;
			this._lastFixedColumns = fixedColumns;
			this._scheduleResizeAnimation();
		});
		this._resizeObserver.observe(this._scrollEl);

		this._debouncedRender = obsidian.debounce(() => {
			try {
				this.render();
			} catch (err) {
				console.error("[KeepBasesView] render error:", err);
			}
		}, DEBOUNCE_MS);
	}

	_perfLog(label, data = {}) {
		if (!this.plugin?.settings?.enablePerformanceLogging) return;
		console.log("[KeepBasesView perf]", label, {
			...data,
			mounted: this._virtual?.mounted.size ?? 0,
			domNodes: this._scrollEl.querySelectorAll("*").length,
		});
	}

	onDataUpdated() {
		this._debouncedRender();
	}

	// Skips clearing the saved scroll position (as opposed to onClose()) to
	// preserve last position on the base view when using 'back'
	// after opening a note with this.plugin.settings.openInPopup=false.
	onunload() {
		this._teardown();
	}

	onClose() {
		this._teardown();
		this._clearSavedScrollPosition();
	}

	_teardown() {
		if (this._tornDown) return;
		this._tornDown = true;
		this._pendingUpdate = null;
		for (const card of this._virtual?.mounted.values() ?? []) this._releaseCard(card);
		this._clearResizeSettle();
		this._renderToken++;
		this._layoutEpoch++;
		this._virtual = null;
		this.plugin._views.delete(this);
		clearTimeout(this._scrollStopTimer);
		this._scrollEl.removeClass("kg-restoring-scroll", "kg-scrolling");
		this._statusEl.remove();
		for (const [type, handler] of Object.entries(this._delegatedHandlers)) this._contentEl.removeEventListener(type, handler);
		this._scrollEl.removeEventListener("pointermove", this._rememberPointer);
		this._scrollEl.removeEventListener("wheel", this._rememberPointer);
		this._debouncedRender.cancel();
		this._resizeObserver.disconnect();
		this._scrollEl.removeEventListener("scroll", this._onScroll);
	}

	loadConfig() {
		const cfg = this.config;
		this._groups = this._readGroups();
		this._imagePropertyId = cfg?.getAsPropertyId("imageProperty") ?? null;
		this._cardTitlePropertyId = cfg?.getAsPropertyId("cardTitleProperty") ?? null;
		this._cardWidthPc = Math.max(150, Math.min(500, Number(cfg?.get("cardWidthPc") ?? 240)));
		this._cardWidthTablet = Math.max(100, Math.min(500, Number(cfg?.get("cardWidthTablet") ?? 200)));
		this._cardWidthMobile = Math.max(100, Math.min(500, Number(cfg?.get("cardWidthMobile") ?? 150)));
		this._showTags = cfg?.get("showTags") !== false;
		this._showPinned = cfg?.get("showPinned") !== false;
		this._imageFit = String(cfg?.get("imageFit") ?? "cover");
		this._showBasePreview = cfg?.get("showBasePreview") !== false;
		this._previewImages = cfg?.get("previewImages") !== false;
		this._cardMaxHeight = Number(cfg?.get("cardMaxHeight") ?? 320);
		this._basePreviewHeight = Number(cfg?.get("basePreviewHeight") ?? 150);
	}

	// The groups set with "Group" in the toolbar, or null.
	_readGroups() {
		const groups = this.data?.groupedData ?? [];
		if (groups.length === 0 || (groups.length === 1 && !groups[0].hasKey())) return null;
		const property = this.config?.groupBy?.property;
		const prefix = property ? `${this._propDisplayName(property)}: ` : "";
		return groups.map(group => ({
			label: `${prefix}${(group.hasKey() && valueToDisplayText(group.key)) || "None"}`,
			entries: group.entries,
		}));
	}

	static getViewOptions() {
		return [
			{
				displayName: "Card title property",
				type: "property",
				key: "cardTitleProperty",
				placeholder: "Default: file name",
			},
			{
				displayName: "Cover image property",
				type: "property",
				key: "imageProperty",
				placeholder: "Optional: property containing the cover image",
			},
			{
				displayName: "Image fit",
				type: "dropdown",
				key: "imageFit",
				default: "cover",
				options: { cover: "Crop to fill (Cover)", contain: "Show full image (Contain)" },
			},
			{
				displayName: "Card width - Desktop (px)",
				type: "slider",
				key: "cardWidthPc",
				default: 240,
				min: 150,
				max: 500,
				step: 5,
			},
			{
				displayName: "Card width - Tablet (px)",
				type: "slider",
				key: "cardWidthTablet",
				default: 200,
				min: 100,
				max: 500,
				step: 5,
			},
			{
				displayName: "Card width - Mobile (px)",
				type: "slider",
				key: "cardWidthMobile",
				default: 150,
				min: 100,
				max: 500,
				step: 5,
			},
			{
				displayName: "Show tags",
				type: "toggle",
				key: "showTags",
				default: true,
			},
			{
				displayName: "Pin important notes to the top",
				type: "toggle",
				key: "showPinned",
				default: true,
			},
			{
				displayName: "Preview .base file contents",
				type: "toggle",
				key: "showBasePreview",
				default: true,
			},
			{
				displayName: "Preview images in cards",
				type: "toggle",
				key: "previewImages",
				default: true,
			},
			{
				displayName: "Card preview max height (px)",
				type: "slider",
				key: "cardMaxHeight",
				default: 320,
				min: 120,
				max: 800,
				step: 10,
			},
			{
				displayName: ".base embed fixed height (px)",
				type: "slider",
				key: "basePreviewHeight",
				default: 150,
				min: 80,
				max: 500,
				step: 10,
			},
		];
	}

	get currentCardWidth() {
		const fixedColumns = this._getFixedColumns();
		if (fixedColumns > 0) {
			const contentWidth = this._getVirtualContentWidth();
			if (contentWidth > 1) return this._getColumnLayout(contentWidth, fixedColumns).cardWidth;
		}
		if (document.body.classList.contains("is-phone")) return this._cardWidthMobile;
		if (document.body.classList.contains("is-tablet")) return this._cardWidthTablet;
		return this._cardWidthPc;
	}

	// "": checklists as written. "full": completed items in a Completed
	// section below their list. "open" (phones): completed items left out.
	_checklistMode() {
		if (this.plugin?.settings?.keepChecklists !== true) return "";
		return document.body.classList.contains("is-phone") ? "open" : "full";
	}

	_isMobileEvenColumns() {
		return isMobileLayout() && this._getFixedColumns() > 0;
	}

	// Fixed column count for the current orientation, or 0 to derive it from the card width.
	_getFixedColumns() {
		return this.plugin?.getFixedColumns(this._isLandscape() ? "Landscape" : "Portrait") ?? 0;
	}

	_isLandscape() {
		const win = this._scrollEl.ownerDocument.defaultView ?? window;
		// On mobile, compare widths only: the on-screen keyboard shrinks the window height, and
		// a narrow split-screen window on a sideways tablet should count as portrait.
		return win.innerWidth > (isMobileLayout() ? Math.min(win.screen.width, win.screen.height) : win.innerHeight);
	}

	// Fixed columns on mobile use the gap as side padding, so call this before reading the content width.
	_syncMobileEvenPadding() {
		const mobileEven = this._isMobileEvenColumns();
		this._scrollEl.classList.toggle("kg-mobile-even", mobileEven);
		if (mobileEven) {
			const scrollbarW = this._scrollEl.offsetWidth - this._scrollEl.clientWidth;
			this._scrollEl.style.setProperty("--kg-scrollbar-width", `${scrollbarW}px`);
		}
	}

	_getColumnLayout(contentWidth, fixedColumns = this._getFixedColumns()) {
		const gap = this._masonryGap;
		if (fixedColumns > 0) {
			// Use fewer columns in a narrow pane rather than cards under the minimum width.
			const columnCount = Math.max(1, Math.min(fixedColumns, Math.floor((contentWidth + gap) / (MIN_COLUMN_WIDTH + gap))));
			return { columnCount, cardWidth: Math.max(1, Math.floor((contentWidth - gap * (columnCount - 1)) / columnCount)) };
		}
		const cardWidth = Math.max(1, Math.min(this.currentCardWidth, contentWidth));
		return { columnCount: Math.max(1, Math.floor((contentWidth + gap - 1) / (cardWidth + gap))), cardWidth };
	}

	render() {
		this.loadConfig();
		const entries = this._groups?.flatMap(group => group.entries) ?? this.data?.data ?? [];

		for (const entry of entries) entry._cachedSignature = this._entrySignature(entry);
		const configSignature = this._getConfigSignature();
		const signature = this._getRenderSignature(entries, configSignature);
		if (this._pendingUpdate?.signature === signature && this._canUpdateEntries(configSignature)) return;
		this._pendingUpdate = null;
		if (this._renderSignature === signature && !this._virtual?.sections.some(section => section.items.some(item => this._isItemStale(item)))) return;
		if (entries.length > 0 && this._canUpdateEntries(configSignature) && this.plugin._scrollPositions.get(this._getScrollKey(entries))?.persist !== true) {
			this._updateEntries(entries, signature).catch(err => console.error("[KeepBasesView] render error:", err));
			return;
		}

		const token = ++this._renderToken;
		this._layoutEpoch++;
		this._statusEl.hidden = true;
		const scrollKey = this._getScrollKey(entries);
		this._scrollRestoreKey = scrollKey;
		const savedRecord = this.plugin?._scrollPositions?.get(scrollKey);
		const savedScrollTop = savedRecord?.persist === true ? savedRecord.top : this._localScrollTop;
		// The results can arrive after a first render without entries.
		if (savedRecord != null && entries.length > 0) this.plugin._scrollPositions.delete(scrollKey);
		const shouldRestoreSavedScroll = savedScrollTop != null && savedScrollTop > 0;
		const previousScrollTop = savedScrollTop ?? this._scrollEl.scrollTop;
		this._renderSignature = signature;
		this._configSignature = configSignature;

		this._scrollEl.classList.toggle("kg-restoring-scroll", shouldRestoreSavedScroll);
		for (const card of this._virtual?.mounted.values() ?? []) this._releaseCard(card);
		this._contentEl.empty();
		this._scrollEl.addClass("kg-no-animations");
		requestAnimationFrame(() => requestAnimationFrame(() => this._scrollEl.removeClass("kg-no-animations")));
		this._scrollEl.style.setProperty("--kg-card-width", `${this.currentCardWidth}px`);
		this._scrollEl.style.setProperty("--kg-masonry-row-height", `${this._masonryRowHeight}px`);
		this._scrollEl.style.setProperty("--kg-masonry-gap", `${this._masonryGap}px`);
		this._scrollEl.style.setProperty("--kg-card-max-height", `${this._cardMaxHeight}px`);
		this._scrollEl.style.setProperty("--kg-card-max-lines", Math.floor(this._cardMaxHeight / 19.5).toString());
		this._scrollEl.style.setProperty("--kg-base-preview-height", `${this._basePreviewHeight}px`);

		if (entries.length === 0) {
			this._virtual = null;
			this._scrollEl.removeClass("kg-restoring-scroll");
			this._contentEl.createDiv({ cls: "kg-empty", text: "No notes found." });
			return;
		}

		this._renderVirtual(entries, token, previousScrollTop, shouldRestoreSavedScroll);
	}

	_isItemStale(item) {
		return item.readFailed || (item.expiresAt && item.expiresAt <= Date.now()) || !this._isImageLocksValid(item.imageLocks, item.entry.file.path);
	}

	// True when only the entries can differ from what is on screen.
	_canUpdateEntries(configSignature) {
		const v = this._virtual;
		return Boolean(v) && this._renderSignature !== null && this._configSignature === configSignature
			&& v.width > 1 && !v.restoring && this._getVirtualContentWidth() > 1;
	}

	_getSections(entries) {
		const { pinned, normal } = this._splitEntries(entries);
		const sections = [];
		if (pinned.length > 0) sections.push({ label: "Pinned", entries: pinned });
		if (this._groups) {
			const unpinned = new Set(normal);
			for (const group of this._groups) {
				const groupEntries = group.entries.filter(entry => unpinned.has(entry));
				if (groupEntries.length > 0) sections.push({ label: group.label, entries: groupEntries });
			}
			return sections;
		}
		if (normal.length > 0) sections.push({ label: pinned.length > 0 ? "Others" : null, entries: normal });
		return sections;
	}

	_createItem(sectionId, entry, index) {
		return {
			entry, fm: entry._cachedFm, cache: entry._cachedCache, index,
			key: `${sectionId}:${entry.file.path}`, entrySignature: entry._cachedSignature ?? this._entrySignature(entry),
			estimatedHeight: this._estimateCardHeight(entry, entry._cachedFm, entry._cachedCache), measured: false,
		};
	}

	// Applies changed, added, removed or reordered entries and keeps the cards
	// that did not change. Changed cards are measured first, so that nothing on
	// screen has to disappear while its replacement is measured.
	async _updateEntries(entries, signature) {
		const v = this._virtual, update = { signature };
		this._pendingUpdate = update;
		const sections = this._getSections(entries);
		const oldItems = new Map();
		for (const section of v.sections) for (const item of section.items) oldItems.set(item.key, item);
		const isKept = (sectionId, entry) => {
			const old = oldItems.get(`${sectionId}:${entry.file.path}`);
			return old && old.entrySignature === entry._cachedSignature && !this._isItemStale(old) ? old : null;
		};

		const changed = [];
		for (let id = 0; id < sections.length; id++) {
			const old = v.sections[id], measured = (old?.measuredPrefixEnd ?? -1) + 1;
			// A card added to the end of a finished section counts too: the cards of
			// the next section wait for it.
			const end = measured === old?.items.length ? Infinity : measured;
			for (let index = 0; index < Math.min(end, sections[id].entries.length); index++) {
				const entry = sections[id].entries[index];
				if (isKept(id, entry)) continue;
				const item = this._createItem(id, entry, index);
				if (!this._getLayoutCache(item)) changed.push(item);
			}
		}
		if (changed.length > 0 && changed.length <= MEASURE_BATCH && !this._resizeSettleTimer) {
			const epoch = this._layoutEpoch;
			const valid = () => this._pendingUpdate === update && this._virtual === v && this._layoutEpoch === epoch;
			// The measured heights reach the new items through the layout cache.
			const measured = this._measureItems(changed, valid).then(
				cards => { for (const card of cards ?? []) card.remove(); },
				err => console.error("[KeepBasesView] measure error:", err));
			await Promise.race([measured, new Promise(resolve => setTimeout(resolve, UPDATE_WAIT_MS))]);
			// A newer update, a full render or closing the view replaces this one.
			if (this._pendingUpdate !== update) return;
			if (this._virtual !== v || !this._canUpdateEntries(this._configSignature)) {
				this._pendingUpdate = null;
				this._debouncedRender();
				return;
			}
		}
		this._pendingUpdate = null;
		this._renderSignature = signature;
		this._scrollRestoreKey = this._getScrollKey(entries);
		v.token = ++this._renderToken;
		this._layoutEpoch++;
		const scrollTop = this._scrollEl.scrollTop;

		const labels = list => JSON.stringify(list.map(section => section.label));
		if (labels(v.sections) !== labels(sections)) {
			for (const card of [...v.mounted.values()]) this._unmountVirtualCard(card);
			this._contentEl.empty();
			this._createSections(sections);
			oldItems.clear();
		}
		const kept = new Set();
		for (const section of v.sections) {
			section.entries = sections[section.id].entries;
			section.items = section.entries.map((entry, index) => {
				const old = isKept(section.id, entry);
				if (!old) return this._createItem(section.id, entry, index);
				kept.add(old);
				if (old.mountedEl) old.mountedEl._keepEntry = entry;
				return Object.assign(old, { entry, fm: entry._cachedFm, cache: entry._cachedCache, index });
			});
		}
		for (const card of [...v.mounted.values()]) if (!kept.has(card._kgVirtualItem)) this._unmountVirtualCard(card);
		this._layoutVirtualSections();
		this._scrollEl.scrollTop = scrollTop;
		this._renderVirtualWindow();
	}

	_renderVirtual(entries, token, targetScrollTop, restoring) {
		this._renderStartedAt = performance.now();
		this._frameStats = null;
		this._layoutPasses = 0;
		this._virtual = {
			token,
			sections: [],
			mounted: new Map(),
			width: 0,
			cardWidth: this.currentCardWidth,
			columnCount: 1,
		};
		this._createSections(this._getSections(entries));

		this._virtual.targetScrollTop = targetScrollTop || 0;
		this._virtual.restoring = restoring;
		this._layoutVirtualSections();
		this._scrollEl.scrollTop = Math.min(targetScrollTop || 0, Math.max(0, this._scrollEl.scrollHeight - this._scrollEl.clientHeight));
		this._renderVirtualWindow();
		if (this._virtual.width <= 1) this._scheduleVirtualRelayoutChecks();
	}

	_createSections(sections) {
		this._virtual.sections = [];
		for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex++) {
			const sectionEl = this._contentEl.createDiv({ cls: "kg-section kg-virtual-section" });
			if (sections[sectionIndex].label) sectionEl.createDiv({ cls: "kg-section-label", text: sections[sectionIndex].label });
			const gridEl = sectionEl.createDiv({ cls: "kg-virtual-grid" });
			this._virtual.sections.push({
				id: sectionIndex,
				label: sections[sectionIndex].label,
				entries: sections[sectionIndex].entries,
				sectionEl,
				gridEl,
				freeSlots: [],
				items: [],
				height: 0,
			});
		}
	}

	_layoutVirtualSections() {
		if (!this._virtual) return;
		this._clearResizeSettle();
		this._layoutPasses++;
		this._syncMobileEvenPadding();
		const contentWidth = this._getVirtualContentWidth();
		if (contentWidth <= 1) {
			this._scrollEl.addClass("kg-layout-pending");
			return;
		}
		const gap = this._masonryGap;
		const { columnCount, cardWidth } = this._getColumnLayout(contentWidth);
		const shouldHideUntilPositioned = this._virtual.columnCount <= 1 && columnCount > 1;
		if (shouldHideUntilPositioned) this._scrollEl.addClass("kg-layout-pending");
		this._virtual.width = contentWidth;
		this._virtual.cardWidth = cardWidth;
		this._virtual.columnCount = columnCount;
		this._virtual.landscape = this._isLandscape();
		this._scrollEl.style.setProperty("--kg-card-width", `${cardWidth}px`);

		const configKey = [cardWidth, this._cardTitlePropertyId, this._imagePropertyId, this._imageFit,
			this._cardMaxHeight, this._basePreviewHeight, this._showTags, this._showPinned,
			this._showBasePreview, this._previewImages, this._getVirtualPreviewLines(), this._checklistMode(),
			(this.data?.properties ?? []).join("\u001e"), this.plugin._cssGeneration,
			window.devicePixelRatio, getComputedStyle(this._scrollEl).fontSize].join("\u001f");
		const changed = this._layoutConfigKey !== configKey;
		if (changed) { this._layoutConfigKey = configKey; this._layoutEpoch++; }
		for (const section of this._virtual.sections) {
			if (!section.items.length) section.items = section.entries.map((entry, index) => this._createItem(section.id, entry, index));
			const columns = Array(columnCount).fill(0);
			section.columns = Array.from({ length: columnCount }, () => []);
			section.measuredPrefixEnd = -1;
			for (const item of section.items) {
				if (changed || item.height == null) {
					item.preparedEl = null;
					const cached = this._getLayoutCache(item);
					Object.assign(item, cached ?? { height: item.estimatedHeight, measured: false, imageLocks: [] });
					if (changed && item.mountedEl) {
						this._unmountVirtualCard(item.mountedEl);
					}
				}
				if (item.measured && item.index === section.measuredPrefixEnd + 1) section.measuredPrefixEnd++;
				let column = 0;
				for (let i = 1; i < columns.length; i++) if (columns[i] < columns[column]) column = i;
				item.column = column; item.x = column * (cardWidth + gap); item.y = columns[column];
				columns[column] += item.height + gap;
				section.columns[column].push(item);
			}
			section.height = Math.max(0, ...columns) - gap;
			section.gridEl.style.height = `${Math.max(0, section.height)}px`;
			section.gridEl.style.setProperty("--kg-card-width", `${cardWidth}px`);
		}
		// Read section offsets once after all layout writes, never in the scroll loop.
		for (const section of this._virtual.sections) {
			section.top = section.gridEl.offsetTop;
			for (const item of section.items) if (item.mountedEl?.isConnected) this._positionVirtualCard(item.mountedEl, item);
		}
		this._scrollEl.removeClass("kg-layout-pending");
	}

	_getVirtualContentWidth() {
		const rectWidth = this._contentEl?.getBoundingClientRect?.().width ?? 0;
		const clientWidth = this._contentEl?.clientWidth ?? 0;
		const contentWidth = Math.max(rectWidth, clientWidth);
		if (contentWidth > 1) return contentWidth;

		const styles = window.getComputedStyle(this._scrollEl);
		const paddingLeft = parseFloat(styles.paddingLeft) || 0;
		const paddingRight = parseFloat(styles.paddingRight) || 0;
		const scrollClientWidth = this._scrollEl?.clientWidth ?? 0;
		const fallbackWidth = scrollClientWidth - paddingLeft - paddingRight;
		return fallbackWidth > 1 ? fallbackWidth : 0;
	}

	_ensureVirtualLayoutFresh() {
		if (!this._virtual) return;
		this._syncMobileEvenPadding();
		const width = this._getVirtualContentWidth();
		if (width <= 1) return;
		const { columnCount, cardWidth } = this._getColumnLayout(width);
		const wasSingleColumn = this._virtual.columnCount <= 1 && columnCount > 1;
		if (wasSingleColumn || Math.abs(width - this._virtual.width) > 1 || Math.abs(cardWidth - this._virtual.cardWidth) > 1) {
			this._layoutVirtualSections();
		}
	}

	_scheduleVirtualRelayoutChecks() {
		const token = this._renderToken;
		const check = () => {
			if (this._renderToken !== token || !this._virtual) return;
			this._ensureVirtualLayoutFresh();
			this._renderVirtualWindow();
		};
		queueMicrotask(check);
		requestAnimationFrame(check);
		setTimeout(check, 80);
		setTimeout(check, 300);
	}

	_renderVirtualWindow() {
		if (!this._virtual || this._renderToken !== this._virtual.token || this._virtual.width <= 1) return;
		const started = performance.now();
		const v = this._virtual;
		const top = v.restoring ? v.targetScrollTop : this._scrollEl.scrollTop;
		const bottom = top + this._scrollEl.clientHeight;
		v.renderedTop = top;
		const overscan = Math.max(600, Math.min(1200, Math.round(2200 / Math.sqrt(v.columnCount))));
		const keep = new Set();
		let precedingComplete = true, waiting = false, visibleWaiting = false;
		for (const section of v.sections) {
			const minY = top - overscan - section.top, maxY = bottom + overscan - section.top;
			if (precedingComplete) for (const column of section.columns) {
				let lo = 0, hi = column.length;
				while (lo < hi) { const mid = (lo + hi) >>> 1; if (column[mid].y + column[mid].height < minY) lo = mid + 1; else hi = mid; }
				for (let i = lo; i < column.length && column[i].y <= maxY; i++) {
					const item = column[i];
					if (item.index > section.measuredPrefixEnd) { waiting = true; if (item.y + section.top <= bottom && item.y + section.top + item.height >= top) visibleWaiting = true; continue; }
					keep.add(item.key);
					if (!v.mounted.has(item.key)) this._mountVirtualCard(section, item, top, bottom);
				}
			}
			const first = section.items[section.measuredPrefixEnd + 1];
			if (!precedingComplete && section.top <= bottom && section.top + section.height >= top) visibleWaiting = true;
			if (first && section.top + first.y <= bottom + (this._scrollDirection >= 0 ? 2000 : 800)) waiting = true;
			precedingComplete &&= !first;
		}
		for (const [key, card] of v.mounted) if (!keep.has(key)) this._unmountVirtualCard(card);
		for (const item of v.preparedItems ?? []) {
			if (item.preparedEl) { item.preparedEl.remove(); item.preparedEl = null; }
		}
		v.preparedItems = [];
		this._statusEl.hidden = !(visibleWaiting || (v.restoring && waiting));
		if (waiting) {
			const done = v.sections.reduce((n, section) => n + section.measuredPrefixEnd + 1, 0);
			this._statusEl.textContent = `Measuring cards... (${done} / ${v.sections.reduce((n, section) => n + section.items.length, 0)})`;
			void this._processMeasureQueue(visibleWaiting || v.restoring ? MEASURE_BATCH : BACKGROUND_MEASURE_BATCH);
		} else if (v.restoring) {
			this._scrollEl.scrollTop = v.targetScrollTop;
			v.restoring = false;
			this._scrollEl.removeClass("kg-restoring-scroll");
			this._perfLog("scrollRestore", { elapsed: performance.now() - this._renderStartedAt, target: v.targetScrollTop, layoutPasses: this._layoutPasses });
		}
		if (!waiting) this._scheduleIdleMeasure();
		if (!v.firstVisible && !visibleWaiting && v.mounted.size) {
			v.firstVisible = true;
			this._perfLog("firstVisible", { elapsed: performance.now() - this._renderStartedAt, layoutPasses: this._layoutPasses });
		}
		if (this.plugin.settings.enablePerformanceLogging) {
			const elapsed = performance.now() - started;
			const stats = this._frameStats ??= { count: 0, total: 0, max: 0 };
			stats.count++; stats.total += elapsed; stats.max = Math.max(stats.max, elapsed);
			this._perfLog("virtualWindow", { elapsed, average: stats.total / stats.count, max: stats.max, layoutPasses: this._layoutPasses });
		}
	}

	// Takes the visible range because reading it here would force a reflow for every mounted card.
	_mountVirtualCard(section, item, top, bottom) {
		const cardEl = item.preparedEl ?? this._buildMeasuredCard(item);
		item.preparedEl = null;
		cardEl.removeClass("kg-virtual-measuring");
		cardEl.addClass("kg-virtual-card");
		cardEl._kgVirtualItem = item;
		this._positionVirtualCard(cardEl, item);
		// Each card gets a slot of its own, and empty slots are reused. Obsidian's
		// stylesheet has sibling selectors, so adding or removing a direct child of
		// the grid makes the browser recalculate the styles of every mounted card.
		const slotEl = section.freeSlots.pop() ?? section.gridEl.createDiv({ cls: "kg-virtual-slot" });
		slotEl._kgSection = section;
		slotEl.appendChild(cardEl);
		this._virtual.mounted.set(item.key, cardEl);
		item.mountedEl = cardEl;
		const origin = item._kgResizeOrigin;
		delete item._kgResizeOrigin;
		if (origin && origin.epoch === this._layoutEpoch && this.plugin.settings.enableAnimation !== false) {
			const newTop = section.top + item.y;
			if ((origin.top + origin.height >= top && origin.top <= bottom) || (newTop + item.height >= top && newTop <= bottom)) {
				const from = `translate3d(${origin.x}px, ${origin.top - section.top}px, 0)`;
				const to = cardEl._kgVirtualTransform;
				if (from !== to) {
					const anim = cardEl.animate([{ transform: from }, { transform: to }], { duration: 220, easing: "ease", fill: "none" });
				cardEl._kgReflowAnimation = anim;
				const done = () => { if (cardEl._kgReflowAnimation === anim) cardEl._kgReflowAnimation = null; };
					anim.onfinish = done;
					anim.oncancel = done;
				}
			}
		}
		if (item.fm?.keep_pinned === true || item.fm?.keep_pinned === "true") cardEl._kgEnsureButtons?.(false);
		if (item.entry.file.extension === "base" && this._showBasePreview) void this._loadCardBody(cardEl, this._renderToken, { mode: "upgrade" });
		return cardEl;
	}

	_unmountVirtualCard(cardEl) {
		const item = cardEl._kgVirtualItem, slotEl = cardEl.parentElement;
		cardEl.remove();
		this._releaseCard(cardEl);
		if (slotEl?._kgSection) slotEl._kgSection.freeSlots.push(slotEl);
		item.mountedEl = null;
		this._virtual.mounted.delete(item.key);
	}

	// Stops the embedded .base view of a card that is taken off the page. It
	// would otherwise keep updating in the background until the view closes.
	_releaseCard(cardEl) {
		if (!cardEl._kgComponent) return;
		this.removeChild(cardEl._kgComponent);
		cardEl._kgComponent = null;
	}

	// Measures cards further down while nothing else is going on, so that they
	// are ready when the user scrolls to them.
	_scheduleIdleMeasure() {
		if (this._idleMeasureScheduled) return;
		this._idleMeasureScheduled = true;
		const run = () => {
			this._idleMeasureScheduled = false;
			const v = this._virtual;
			// The end of a scroll and the end of a batch schedule this again.
			if (!v || v.width <= 1 || this._scrolling || this._batchRun || v.idleBlocked) return;
			if (!v.sections.some(section => section.measuredPrefixEnd + 1 < section.items.length)) return;
			let measuredAhead = 0;
			for (const section of v.sections) {
				const lastMounted = section.items.findLastIndex(item => item.mountedEl);
				if (lastMounted >= 0) measuredAhead = 0;
				measuredAhead += section.measuredPrefixEnd - lastMounted;
				if (section.measuredPrefixEnd + 1 < section.items.length) break;
			}
			if (measuredAhead >= IDLE_MEASURE_AHEAD) return;
			void this._processMeasureQueue(BACKGROUND_MEASURE_BATCH, true);
		};
		if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 1000 });
		else setTimeout(run, 50);
	}

	async _processMeasureQueue(batchSize = MEASURE_BATCH, idle = false) {
		// Stretched cards have a temporary width; heights are measured once resizing settles.
		if (this._batchRun || this._resizeSettleTimer) return;
		this._measurePaused = false;
		const token = this._renderToken, epoch = this._layoutEpoch, v = this._virtual;
		const run = {}; this._batchRun = run;
		const valid = () => token === this._renderToken && epoch === this._layoutEpoch && v === this._virtual;
		let cards = null;
		const started = performance.now();
		try {
			// Groups can be small, so a batch may span several sections.
			const items = [];
			for (const section of v.sections) {
				const start = section.measuredPrefixEnd + 1;
				items.push(...section.items.slice(start, start + batchSize - items.length));
				if (items.length >= batchSize) break;
			}
			if (items.length === 0) return;
			cards = await this._measureItems(items, valid, idle);
			if (!cards) return;
			items.forEach((item, i) => { item.preparedEl = cards[i]; });
			v.preparedItems = items;
			this._layoutVirtualSections();
			this._renderVirtualWindow();
			this._perfLog("measureBatch", { elapsed: performance.now() - started, count: items.length, layoutPasses: this._layoutPasses });
		} finally {
			for (const card of cards ?? []) if (card.parentElement === this._measureEl) card.remove();
			if (this._batchRun === run) this._batchRun = null;
			if (this._virtual && this._renderToken === this._virtual.token && !this._measurePaused) requestAnimationFrame(() => this._renderVirtualWindow());
		}
	}

	// Renders the cards offscreen and stores their heights in the items and the
	// layout cache. Returns the cards, still in the measuring box, or null when
	// they could not be measured.
	async _measureItems(items, valid, idle = false) {
		const v = this._virtual, epoch = this._layoutEpoch;
		const results = await Promise.all(items.map(async item => {
			try {
				const source = /^(md|txt)$/.test(item.entry.file.extension) ? await this._getPreviewSource(item.entry.file, 25, 1000) : { markdown: null };
				if (!valid()) return { item, source, imageLocks: [] };
				const parsedBlocks = this._parsePreviewBlocks(source.markdown ?? "", item.entry);
				const images = this._previewImages ? parsedBlocks.filter(block => block.type === "image").map(block => block.value) : [];
				// Do not download images from the web for cards the user may never reach.
				if (idle && images.some(image => /^https?:/i.test(image.src ?? "") && !this.plugin._imageDimensionCache.has(image.imageCacheKey))) {
					v.idleBlocked = true;
					return { item, source, imageLocks: [] };
				}
				const locks = await Promise.all(images.map(async image => ({ ...image, ...await this._probeImageDimensions(image) })));
				return { item, source, parsedBlocks, imageLocks: locks };
			} catch (_) { return { item, source: { markdown: null }, imageLocks: [], readFailed: true }; }
		}));
		if (!valid() || (idle && v.idleBlocked)) return null;
		v.idleBlocked = false;
		const cards = [];
		let done = false;
		try {
			this._measureEl.style.width = `${v.cardWidth}px`;
			const fragment = document.createDocumentFragment();
			for (const result of results) {
				let card;
				try {
					result.parsedBlocks ??= [];
					card = this._buildMeasuredCard({ ...result.item, ...result });
				} catch (_) {
					result.source = { markdown: null }; result.parsedBlocks = []; result.readFailed = true;
					card = this._buildMeasuredCard({ ...result.item, ...result });
				}
				card.addClass("kg-virtual-measuring"); card.style.width = `${v.cardWidth}px`;
				fragment.appendChild(card); cards.push(card);
			}
			this._measureEl.appendChild(fragment);
			const readings = cards.map(card => ({
				height: Math.ceil(card.getBoundingClientRect().height),
				clipped: card._keepBodyEl?.scrollHeight > card._keepBodyEl?.clientHeight + 1 || card._keepBodyEl?.dataset.keepTruncated === "true",
				wrapHeights: [...card.querySelectorAll(".kg-lite-image-wrap")].map(wrap => wrap.getBoundingClientRect().height),
			}));
			if (!valid()) return null;
			if (readings.some(reading => reading.height === 0)) { this._measurePaused = true; return null; }
			for (let i = 0; i < results.length; i++) {
				const { item, ...result } = results[i];
				Object.assign(item, result, { height: Math.max(1, readings[i].height), clipped: readings[i].clipped, measured: true, measuredEpoch: epoch });
				cards[i].classList.toggle("kg-body-clipped", item.clipped);
				item.imageLocks.forEach((lock, index) => { lock.wrapHeight = readings[i].wrapHeights[index]; });
				const failed = item.imageLocks.filter(lock => lock.expiresAt);
				item.expiresAt = failed.length ? Math.min(...failed.map(lock => lock.expiresAt)) : null;
				if (!item.readFailed) lruSet(this.plugin._cardLayoutCache, this._layoutCacheKey(item), {
					height: item.height, measured: true, clipped: item.clipped, parsedBlocks: item.parsedBlocks, source: item.source, imageLocks: item.imageLocks, expiresAt: item.expiresAt,
				}, 10000);
			}
			done = true;
			return cards;
		} finally {
			if (!done) for (const card of cards) card.remove();
		}
	}

	_buildMeasuredCard(item) {
		const card = this._createCard(item.entry, item.fm, item.cache);
		card._kgVirtualItem = item;
		card.style.setProperty("--kg-preview-lines", String(this._getVirtualPreviewLines()));
		const body = card._keepBodyEl;
		if (item.entry.file.extension === "base" && this._showBasePreview) {
			body.style.display = ""; body.addClass("kg-card-body-base");
			body.createDiv({ cls: "kg-base-placeholder", text: item.entry.file.path });
		} else if (item.source?.markdown) {
			body.style.display = ""; body.addClass("kg-lite-rendered");
			const preview = this._renderLightweightPreview(body, item.source.markdown, card);
			body.dataset.keepTruncated = item.source.truncated || preview.truncated ? "true" : "false";
			if (!preview.renderedLines) { body.remove(); card.addClass("kg-no-preview"); }
		} else { body.remove(); card.addClass("kg-no-preview"); }
		card.classList.toggle("kg-body-clipped", Boolean(item.clipped));
		return card;
	}

	_layoutCacheKey(item) { return `${item.entrySignature}\u001f${this._layoutConfigKey}`; }

	_getLayoutCache(item) {
		const cache = this.plugin._cardLayoutCache, key = this._layoutCacheKey(item);
		const value = cache.get(key);
		if (!value) return null;
		if ((value.expiresAt && Date.now() >= value.expiresAt) || !this._isImageLocksValid(value.imageLocks, item.entry.file.path)) { cache.delete(key); return null; }
		lruSet(cache, key, value, 10000); return value;
	}

	_entrySignature(entry) {
		const cache = this.app.metadataCache.getFileCache(entry.file) ?? {}, fm = cache.frontmatter ?? {};
		const props = [...new Set([...(this.data?.properties ?? []), this._cardTitlePropertyId, this._imagePropertyId].filter(Boolean))];
		return JSON.stringify([entry.file.path, entry.file.stat, fm, cache.tags,
			props.map(id => [id, valueToString(entry.getValue(id))]),
			(cache.embeds ?? []).map(embed => this._imageSpec(embed.link, entry.file.path).imageCacheKey),
			this._imagePropertyId ? this._imageSpec(valueToString(entry.getValue(this._imagePropertyId)), entry.file.path).imageCacheKey : ""]);
	}

	_imageSpec(raw, path) {
		const src = resolveImageSrc(raw, path, this.app);
		const file = resolveImageFile(raw, path, this.app);
		return { raw, label: raw, src, imageCacheKey: file instanceof obsidian.TFile ? `file:${file.path}\u001f${file.stat?.mtime ?? 0}\u001f${file.stat?.size ?? 0}` : src ? `url:${raw}` : `missing:${raw}` };
	}

	_isImageLocksValid(locks = [], path) { return locks.every(lock => this._imageSpec(lock.raw, path).imageCacheKey === lock.imageCacheKey); }

	_probeImageDimensions(spec) { return this.plugin._probeImageDimensions(spec); }

	_getVirtualPreviewLines() {
		return Math.max(1, Math.floor(this._cardMaxHeight / 19.5));
	}

	_positionVirtualCard(cardEl, item) {
		const width = `${this._virtual.cardWidth}px`;
		const height = `${Math.max(1, Math.ceil(item.height))}px`;
		const transform = `translate3d(${Math.round(item.x)}px, ${Math.round(item.y)}px, 0)`;
		const widthChanged = cardEl._kgVirtualWidth !== width;
		if (widthChanged) {
			cardEl._kgVirtualWidth = width;
			cardEl.style.width = width;
		}
		if (widthChanged || !cardEl._kgVirtualHeight) {
			cardEl._kgVirtualHeight = height;
			cardEl.style.height = height;
		}
		if (cardEl._kgVirtualTransform !== transform) {
			// Cancel any in-progress reflow animation so the new position takes effect immediately
			if (cardEl._kgReflowAnimation) {
				cardEl._kgReflowAnimation.cancel();
				cardEl._kgReflowAnimation = null;
			}
			cardEl._kgVirtualTransform = transform;
			cardEl.style.transform = transform;
		}
	}

	_estimateCardHeight(entry, fm, cache) {
		const title = this._cardTitlePropertyId ? valueToString(entry.getValue(this._cardTitlePropertyId)) : entry.file.basename;
		const titleLines = Math.max(1, Math.min(3, Math.ceil((title.length || 12) / 24)));
		let height = 24 + titleLines * 20;

		if (this._imagePropertyId && valueToString(entry.getValue(this._imagePropertyId))) height += 145;

		const props = this.data?.properties ?? [];
		let propCount = 0;
		for (const propId of props) {
			if (propId === this._cardTitlePropertyId) continue;
			if (propId === "file.name" || propId === "file.basename" || propId === "file.fullname") continue;
			if (valueToString(entry.getValue(propId))) propCount++;
		}
		if (propCount > 0) height += 12 + Math.min(4, propCount) * 20;

		if (entry.file.extension === "base" && this._showBasePreview) height += this._basePreviewHeight + 8;
		else if (entry.file.extension === "md" || entry.file.extension === "txt") height += Math.min(this._cardMaxHeight, 145);

		const fmTags = fm?.tags ?? fm?.tag ?? [];
		const tagCount = (Array.isArray(fmTags) ? fmTags.length : typeof fmTags === "string" && fmTags ? 1 : 0) + (cache?.tags?.length ?? 0);
		if (this._showTags && tagCount > 0) height += tagCount > 2 ? 48 : 26;

		return Math.max(54, Math.min(height, this._cardMaxHeight + 230));
	}

	_splitEntries(entries) {
		const pinned = [];
		const normal = [];

		for (const entry of entries) {
			const cache = this.app?.metadataCache.getFileCache(entry.file) ?? {};
			const fm = cache.frontmatter ?? {};
			entry._cachedFm = fm;
			entry._cachedCache = cache;

			if (this._showPinned && (fm.keep_pinned === true || fm.keep_pinned === "true")) {
				pinned.push(entry);
			} else {
				normal.push(entry);
			}
		}

		return { pinned, normal };
	}

	_scheduleResizeAnimation() {
		if (this._resizeTicking) return;
		this._resizeTicking = true;
		requestAnimationFrame(() => {
			this._resizeTicking = false;
			this._animateResizeLayout();
		});
	}

	// With fixed columns every resize step changes the card width, and so every card height.
	// Remeasuring at each step is too slow, so only stretch the cards sideways and keep their
	// heights and columns until resizing settles. Returns false when a full layout is needed.
	_stretchFixedColumns() {
		const v = this._virtual;
		const fixedColumns = this._getFixedColumns();
		if (fixedColumns <= 0 || !v?.mounted.size || v.landscape !== this._isLandscape()) return false;
		const contentWidth = this._getVirtualContentWidth();
		if (contentWidth <= 1) return false;
		const { columnCount, cardWidth } = this._getColumnLayout(contentWidth, fixedColumns);
		if (columnCount !== v.columnCount || (cardWidth === v.cardWidth && !this._resizeSettleTimer)) return false;

		this._layoutEpoch++; // Discard a measurement batch started at the previous width.
		v.width = contentWidth;
		v.cardWidth = cardWidth;
		for (const section of v.sections) for (const item of section.items) item.x = item.column * (cardWidth + this._masonryGap);
		for (const [, cardEl] of v.mounted) this._positionVirtualCard(cardEl, cardEl._kgVirtualItem);
		this._clearResizeSettle();
		this._scheduleResizeSettle();
		return true;
	}

	_scheduleResizeSettle() {
		this._resizeSettleTimer = setTimeout(() => {
			// The pointer often pauses while dragging a sidebar edge. Wait until it is released.
			if (this.plugin._pointerDown) { this._scheduleResizeSettle(); return; }
			this._resizeSettleTimer = null;
			this._animateResizeLayout(true);
		}, RESIZE_SETTLE_MS);
	}

	_clearResizeSettle() {
		clearTimeout(this._resizeSettleTimer);
		this._resizeSettleTimer = null;
	}

	_animateResizeLayout(settled = false) {
		if (!settled && this._stretchFixedColumns()) return;
		const t0 = performance.now();
		if (this._virtual) {
			this._scrollEl.style.setProperty("--kg-card-width", `${this.currentCardWidth}px`);
			const animEnabled = this.plugin?.settings?.enableAnimation !== false;

			if (animEnabled) {
				// Step 1: Capture each card's current logical position (= last layout target)
				// Using _kgVirtualTransform avoids reading mid-animation style.transform values.
				const oldTransforms = new Map();
				const resizeOrigins = new Map();
				// Measurement can span several resize frames. Preserve pending origins
				// even when their old DOM has already been removed. Include measured
				// overscan cards that may enter the viewport after the reflow.
				for (const section of this._virtual.sections) {
					for (const item of section.items) {
						if (item._kgResizeOrigin) resizeOrigins.set(item, item._kgResizeOrigin);
						else if (item.measured) resizeOrigins.set(item, { x: item.x, top: section.top + item.y, height: item.height });
					}
				}
				for (const [, cardEl] of this._virtual.mounted) {
					if (!cardEl.isConnected) continue;
					const item = cardEl._kgVirtualItem;
					cardEl._kgOldTop = item.y + this._virtual.sections.find(section => section.items[item.index] === item).top;
					resizeOrigins.set(item, { x: item.x, top: cardEl._kgOldTop, height: item.height });
					oldTransforms.set(cardEl, cardEl._kgVirtualTransform ?? cardEl.style.transform);
				}

				// Step 2: Apply new layout (updates _kgVirtualTransform + style.transform for all cards)
				this._layoutVirtualSections();
				// Width-dependent measurement may replace the DOM. Carry the old
				// position to the replacement once its new height is confirmed.
				for (const [item, origin] of resizeOrigins) {
					if (!item.mountedEl?.isConnected) item._kgResizeOrigin = { ...origin, epoch: this._layoutEpoch };
				}
				this._renderVirtualWindow();

				// Step 3: For each card whose position changed, start a Web Animation.
				// Web Animations API is atomic: no rAF gap, no CSS transition timing issues.
				for (const [cardEl, oldTransform] of oldTransforms) {
					if (!cardEl.isConnected) continue;
					const newTransform = cardEl._kgVirtualTransform ?? cardEl.style.transform;
					if (oldTransform === newTransform) continue;
					const item = cardEl._kgVirtualItem;
					const section = this._virtual.sections.find(section => section.items[item.index] === item);
					const top = this._scrollEl.scrollTop, bottom = top + this._scrollEl.clientHeight;
					const overlaps = y => y + item.height >= top && y <= bottom;
					if (!overlaps(cardEl._kgOldTop) && !overlaps(section.top + item.y)) continue;

					// Cancel previous animation (if column count changed twice rapidly)
					cardEl._kgReflowAnimation?.cancel();

					// Animate from old logical position to new logical position
					const anim = cardEl.animate(
						[{ transform: oldTransform }, { transform: newTransform }],
						{ duration: 220, easing: "ease", fill: "none" }
					);
					cardEl._kgReflowAnimation = anim;
					const done = () => { if (cardEl._kgReflowAnimation === anim) cardEl._kgReflowAnimation = null; };
					anim.onfinish = done;
					anim.oncancel = done;
				}
			} else {
				this._layoutVirtualSections();
				this._renderVirtualWindow();
			}

			const elapsed = performance.now() - t0;
			this._perfLog("resizeLayout", { elapsed, virtual: true });
			return;
		}
	}

	_getConfigSignature() {
		const config = [
			this._imagePropertyId,
			this._cardTitlePropertyId,
			this._cardWidthPc,
			this._cardWidthTablet,
			this._cardWidthMobile,
			this._showTags,
			this._showPinned,
			this._imageFit,
			this._showBasePreview,
			this._previewImages,
			this._cardMaxHeight,
			this._basePreviewHeight,
			...(this.data?.properties ?? []),
		];

		config.push(this.plugin._cssGeneration, this._checklistMode(), (this.data?.properties ?? []).map(id => this._propDisplayName(id)));
		return JSON.stringify(config);
	}

	_getRenderSignature(entries, configSignature = this._getConfigSignature()) {
		const groups = JSON.stringify(this._groups?.map(group => [group.label, group.entries.length]) ?? null);
		return [configSignature, groups, ...entries.map(entry => entry._cachedSignature ?? this._entrySignature(entry))].join("\u001e");
	}

	_getScrollKey(entries) {
		// The key must not depend on the order of the cards: editing a note moves
		// its card in a view sorted by modified time. Several embedded views can
		// share a note, so only the view of an opened .base file gets this key.
		let own = null;
		this.app?.workspace?.iterateAllLeaves?.(leaf => {
			if (leaf.view?.getViewType?.() === "bases" && leaf.view.containerEl?.contains(this._scrollEl)) own = leaf;
		});
		// The same file can be open in several tabs, each with its own position.
		if (own?.view.file?.path) return `leaf:${[own.id, own.view.file.path, this.config?.name].join("\u001f")}`;

		const candidates = [
			this._controller?.file?.path,
			this._controller?.sourceFile?.path,
			this._controller?.view?.file?.path,
			this.data?.file?.path,
			this.data?.sourceFile?.path,
			this.data?.path,
		];
		const directKey = candidates.find(value => typeof value === "string" && value.length > 0);
		if (directKey) return `file:${directKey}`;

		const paths = entries
			.map(entry => entry.file?.path)
			.filter(Boolean)
			.slice(0, 200);
		return `entries:${entries.length}:${paths.join("\u001f")}`;
	}

	_saveScrollPosition(scrollTop = null, persist = false) {
		const nextScrollTop = scrollTop ?? this._scrollEl.scrollTop ?? 0;
		if (this._lastSavedScrollTop !== nextScrollTop) {
			this._lastSavedScrollTop = nextScrollTop;
			this._localScrollTop = nextScrollTop;
		}
		if (!persist || !this.plugin?._scrollPositions) return;
		const key = this._scrollRestoreKey ?? this._getScrollKey(this.data?.data ?? []);
		this.plugin._scrollPositions.set(key, { top: nextScrollTop, persist: true });
	}

	_clearSavedScrollPosition() {
		if (!this.plugin?._scrollPositions) return;
		const key = this._scrollRestoreKey ?? this._getScrollKey(this.data?.data ?? []);
		this.plugin._scrollPositions.delete(key);
		this._lastSavedScrollTop = null;
	}

	_createCard(entry, fm, cache) {
		const file = entry.file;
		const cardEl = document.createElement("div");
		cardEl.className = "kg-card";
		cardEl.setAttribute("data-path", file.path);
		if (fm?.keep_color) {
			cardEl.dataset.keepColor = fm.keep_color;
			const color = this.plugin.findCardColor(fm.keep_color);
			if (color?.light) applyCardColor(cardEl, color);
		}

		const isPinned = fm?.keep_pinned === true || fm?.keep_pinned === "true";
		if (obsidian.Platform.isMobile && isPinned) {
			const pinEl = cardEl.createDiv({ cls: "kg-card-pin" });
			obsidian.setIcon(pinEl, "pin");
		}

		// An unexpected value costs only its part of the card, not the whole view.
		const renderPart = render => {
			try {
				return render();
			} catch (err) {
				console.error(`[KeepBasesView] Failed to render part of the card for "${file.path}":`, err);
				return null;
			}
		};

		if (this._imagePropertyId) renderPart(() => this._renderCover(cardEl, entry, file.path));

		const titleEl = cardEl.createDiv({ cls: "kg-card-title" });
		renderPart(() => this._renderTitle(titleEl, entry));
		renderPart(() => this._renderProperties(cardEl, entry));

		const bodyEl = cardEl.createDiv({ cls: "kg-card-body markdown-rendered" });
		bodyEl.style.display = "none";
		cardEl._keepEntry = entry;
		cardEl._keepBodyEl = bodyEl;

		const hasTags = this._showTags && renderPart(() => this._renderTags(cardEl, fm, cache?.tags));
		if (!hasTags) cardEl.addClass("kg-no-tags");

		this._attachCardActions(cardEl, entry, fm, isPinned);
		return cardEl;
	}

	_setActionIcon(button, name) {
		this.plugin._iconTemplates ??= new Map();
		let template = this.plugin._iconTemplates.get(name);
		if (!template) {
			template = document.createElement("span"); obsidian.setIcon(template, name);
			this.plugin._iconTemplates.set(name, template);
		}
		for (const child of template.childNodes) button.appendChild(child.cloneNode(true));
	}

	_attachCardActions(cardEl, entry, fm, isPinned) {
		const file = entry.file;
		// Fails on notes whose properties are not valid YAML.
		const updateFrontmatter = async update => {
			try {
				await this.app.fileManager.processFrontMatter(file, update);
			} catch (err) {
				console.error("[KeepBasesView] Failed to update properties:", err);
				new obsidian.Notice(`Could not change "${file.basename}". Check that its properties are valid.`);
			}
		};

		const handlePin = async () => {
			if (file.extension !== "md") {
				new obsidian.Notice("Pinning is only supported for Markdown (.md) files.");
				return;
			}
			await updateFrontmatter(frontmatter => {
				frontmatter.keep_pinned = !isPinned;
			});
		};

		const handleColorChange = event => {
			event?.stopPropagation?.();
			// The view can be in a separate window with a document of its own.
			const doc = this._scrollEl.ownerDocument, win = doc.defaultView;
			doc.querySelectorAll(".kg-color-palette").forEach(el => el.remove());

			if (file.extension !== "md") {
				new obsidian.Notice("Color change is only supported for Markdown (.md) files.");
				return;
			}

			const currentColor = String(fm?.keep_color ?? "default");
			const colors = [{ id: "default", label: "Default" }, ...this.plugin.getCardPalette()];

			const palette = doc.createElement("div");
			palette.className = "kg-color-palette";
			for (const color of colors) {
				const btn = palette.createEl("button", { cls: "kg-color-swatch" });
				btn.setAttribute("aria-label", color.label);
				btn.setAttribute("title", color.label);
				if (color.light) {
					applyCardColor(btn, color);
				} else if (color.hex) {
					btn.style.backgroundColor = color.hex;
				} else {
					btn.classList.add("kg-color-swatch-default");
				}
				if (color.id === currentColor) {
					btn.classList.add("kg-color-swatch-active");
					const check = btn.createEl("span", { cls: "kg-color-check" });
					obsidian.setIcon(check, "check");
				}
				btn.addEventListener("click", async ev => {
					ev.stopPropagation();
					palette.remove();
					await updateFrontmatter(nextFm => {
						if (color.id === "default") delete nextFm.keep_color;
						else nextFm.keep_color = color.id;
					});
				});
			}

			const rect = event?.target?.closest?.(".kg-action-btn, .kg-pin-btn")?.getBoundingClientRect?.()
				?? { bottom: event?.clientY ?? 0, left: event?.clientX ?? 0, top: event?.clientY ?? 0 };
			doc.body.appendChild(palette);
			const pw = palette.offsetWidth;
			const ph = palette.offsetHeight;
			let top = rect.bottom + 6;
			let left = rect.left;
			const margin = obsidian.Platform.isMobile ? 12 : 8;
			if (left + pw > win.innerWidth - margin) left = win.innerWidth - pw - margin;
			if (left < margin) left = margin;
			if (top + ph > win.innerHeight - margin) top = (rect.top || rect.bottom) - ph - 6;
			if (top < margin) top = margin;
			palette.style.top = `${top}px`;
			palette.style.left = `${left}px`;

			const close = ev => {
				if (!palette.contains(ev.target)) {
					palette.remove();
					doc.removeEventListener("click", close, true);
				}
			};
			setTimeout(() => doc.addEventListener("click", close, true), 0);
		};

		const handleDelete = async () => {
			new ConfirmModal(this.app, `Delete "${file.name}"? This follows the "Deleted files" setting in Obsidian.`, async () => {
				await this.app.fileManager.trashFile(file);
			}).open();
		};

		cardEl._kgActions = { pin: handlePin, color: handleColorChange, delete: handleDelete };
		cardEl._kgEnsureButtons = (full = true) => {
			if (obsidian.Platform.isMobile || cardEl._kgButtonsReady) return;
			if (!cardEl._kgPinReady) {
			cardEl._kgPinReady = true;
			const pinBtn = cardEl.createEl("button", {
				cls: `kg-pin-btn clickable-icon${isPinned ? " is-pinned" : ""}`,
				attr: { "aria-label": isPinned ? "Unpin" : "Pin" },
			});
			this._setActionIcon(pinBtn, isPinned ? "pin-off" : "pin");
			pinBtn.dataset.kgAction = "pin";
			}
			if (!full) return;
			cardEl._kgButtonsReady = true;

			const actionsEl = cardEl.createDiv({ cls: "kg-card-actions" });
			const colorBtn = actionsEl.createEl("button", { cls: "kg-action-btn clickable-icon", attr: { "aria-label": "Change color" } });
			this._setActionIcon(colorBtn, "palette");
			colorBtn.dataset.kgAction = "color";

			const deleteBtn = actionsEl.createEl("button", { cls: "kg-action-btn clickable-icon", attr: { "aria-label": "Delete" } });
			this._setActionIcon(deleteBtn, "trash");
			deleteBtn.dataset.kgAction = "delete";
		};
		cardEl._kgHandlers = {};
		cardEl._kgHandlers.contextmenu = event => {
			event.preventDefault();
			const menu = new obsidian.Menu();
			menu.addItem(item => {
				item.setTitle("Open in new tab")
					.setIcon("file-plus")
					.onClick(() => {
						const leaf = this.app.workspace.getLeaf("tab");
						void leaf.openFile(file);
					});
			});
			menu.addSeparator();
			menu.addItem(item => {
				item.setTitle(isPinned ? "Unpin" : "Pin")
					.setIcon(isPinned ? "pin-off" : "pin")
					.onClick(handlePin);
			});
			menu.addItem(item => {
				item.setTitle("Change color")
					.setIcon("palette")
					.onClick(() => handleColorChange(event));
			});
			menu.addItem(item => {
				item.setTitle("Delete")
					.setIcon("trash")
					.onClick(handleDelete);
			});
			menu.showAtMouseEvent(event);
		};

		cardEl._kgHandlers.click = event => {
			// Separate windows have their own Element class, so instanceof does not work there.
			if (event.target.closest?.("a, .kg-action-btn, .kg-pin-btn")) return;
			if (!this.app?.workspace) return;

			const newLeaf = obsidian.Keymap.isModEvent(event);
			if (!newLeaf && this.plugin?.settings?.[popupSettingKey()] !== false) {
				new KeepEditModal(this.app, file, this.plugin).open();
			} else {
				const leaf = this.app.workspace.getLeaf(newLeaf);
				// Only for coming back to this view. When the note opens in another tab,
				// this view stays, and its next update would jump to the saved position.
				if (leaf.containerEl?.contains(this._scrollEl)) this._saveScrollPosition(null, true);
				void leaf.openFile(file);
			}
		};

		cardEl._kgHandlers.mouseover = event => {
			if (event.relatedTarget && cardEl.contains(event.relatedTarget)) return;
			if (event.target.closest?.("a")) return;
			this.app?.workspace.trigger("hover-link", {
				event,
				source: HOVER_SOURCE,
				hoverParent: this,
				targetEl: cardEl,
				linktext: file.path,
				sourcePath: "",
			});
		};
	}

	async _loadCardBody(cardEl, token, options = {}) {
		const t0 = performance.now();
		const entry = cardEl._keepEntry;
		const bodyEl = cardEl._keepBodyEl;
		const file = entry?.file;
		if (!this.app || !file || !bodyEl) return false;
		const mode = options.mode ?? "full";

		try {
			bodyEl.removeClass("kg-card-body-base");
			bodyEl.removeClass("kg-markdown-rendered");
			bodyEl.removeClass("kg-lite-rendered");

			if (file.extension === "base") {
				if (!this._showBasePreview) return false;
				bodyEl.style.display = "";
				bodyEl.addClass("kg-card-body-base");
				bodyEl.addClass("kg-markdown-rendered");
				bodyEl.empty();
				bodyEl.dataset.keepTruncated = "false";
				if (mode === "layout" || mode === "shell") {
					cardEl._kgNeedsMarkdownUpgrade = true;
					bodyEl.createDiv({ cls: "kg-base-placeholder", text: file.path });
					return true;
				}
				this._releaseCard(cardEl);
				cardEl._kgComponent = this.addChild(new obsidian.Component());
				if (typeof obsidian.MarkdownRenderer.render === "function") {
					await obsidian.MarkdownRenderer.render(this.app, `![[${file.path}]]`, bodyEl, file.path, cardEl._kgComponent);
				} else {
					await this._renderMarkdown(`![[${escapeWikiLinkPath(file.path)}]]`, bodyEl, file.path, cardEl._kgComponent);
				}
				cardEl._kgNeedsMarkdownUpgrade = false;
				return true;
			}

			if (file.extension !== "md" && file.extension !== "txt") return false;
			if (mode === "shell") {
				cardEl._kgNeedsMarkdownUpgrade = true;
				bodyEl.style.display = "none";
				bodyEl.empty();
				bodyEl.dataset.keepTruncated = "false";
				return true;
			}

			const maxLines = 25;
			const maxChars = 1000;
			const previewSource = await this._getPreviewSource(file, maxLines, maxChars);
			if (this._renderToken !== token) return false;
			bodyEl.style.display = "";
			if (!previewSource.markdown) return false;

			cardEl._kgNeedsMarkdownUpgrade = false;
			bodyEl.addClass("kg-lite-rendered");
			const preview = this._renderLightweightPreview(bodyEl, previewSource.markdown, cardEl);
			bodyEl.dataset.keepTruncated = previewSource.truncated || preview.truncated ? "true" : "false";
			if (preview.renderedLines === 0) {
				bodyEl.style.display = "none";
				bodyEl.empty();
				return false;
			}
			return true;
		} catch (_) {
			// Card previews are best-effort; failed previews should not break the view.
			return false;
		} finally {
			const elapsed = performance.now() - t0;
			if (elapsed > 24) {
				this._perfLog("loadCardBody", {
					elapsed: Math.round(elapsed),
					mode,
					ext: file?.extension,
					path: file?.path,
				});
			}
		}
	}

	_parsePreviewBlocks(markdown, entry) {
		const lines = markdown.split("\n").map(line => line.trimEnd());
		const blocks = [];
		for (let i = 0; i < lines.length; i++) {
			let line = lines[i];
			if (!line.trim()) continue;
			if (line[0] === KEEP_ROW) {
				// A row of a checklist's Completed section; cut-off rows are dropped.
				const kind = line[1], rest = line.slice(2);
				const row = kind === "H" || kind === "M" ? null : rest.match(/^(\s*)-(?: (\[[ x]\]))?(?: (.*))?$/);
				if ((kind === "H" || kind === "M") && rest) blocks.push({ type: kind === "H" ? "completed" : "more", text: rest, count: 1 });
				else if (row && (kind === "G" || kind === "C")) blocks.push({ type: row[2] ? "task" : "bullet", text: this._cleanPreviewText(row[3] ?? ""),
					indent: row[1], checked: row[2] === "[x]", row: kind === "G" ? "ghost" : "done", count: 1 });
				continue;
			}
			const code = this._readCodeBlock(lines, i);
			if (code) { blocks.push({ type: "code", value: code, count: Math.max(1, code.lines.length) }); i = code.endIndex; continue; }
			const table = this._readMarkdownTable(lines, i);
			if (table) { blocks.push({ type: "table", value: table, count: table.rows.length + 1 }); i = table.endIndex; continue; }
			const callout = this._readCallout(lines, i);
			if (callout) { blocks.push({ type: "callout", value: callout, count: callout.lines.length + 1 }); i = callout.endIndex; continue; }
			for (let image; (image = this._readPreviewImage(line, { _keepEntry: entry }));) {
				blocks.push({ type: "image", value: image.spec, text: image.text, count: 1 });
				line = line.slice(image.text.length).trimStart();
			}
			if (!line || LIST_RULE.test(line)) continue;
			// Like Obsidian, any mark other than a space counts as checked.
			const task = line.match(/^(\s*)(?:[-*+]|\d{1,9}[.)])\s+\[(.)](?:\s+(.*))?$/);
			const heading = line.match(/^#{1,6}\s+(.*)$/);
			const bullet = line.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/);
			const text = this._cleanPreviewText(task ? task[3] ?? "" : heading ? heading[1] : bullet ? bullet[3] : line);
			if (!text && !task) continue;
			blocks.push({ type: task ? "task" : heading ? "heading" : bullet ? "bullet" : "line", text,
				indent: task?.[1] ?? bullet?.[1], checked: Boolean(task) && task[2] !== " ",
				marker: /^\d/.test(bullet?.[2] ?? "") ? bullet[2] : "-", count: 1 });
		}
		return blocks;
	}

	_renderLightweightPreview(bodyEl, markdown, cardEl) {
		bodyEl.empty();
		const maxLines = Math.max(1, Number(cardEl?.style.getPropertyValue("--kg-preview-lines") || 8));
		const item = cardEl?._kgVirtualItem;
		const blocks = item?.parsedBlocks ?? this._parsePreviewBlocks(markdown, cardEl?._keepEntry);
		let renderedLines = 0, renderableLines = 0;
		for (const block of blocks) {
			renderableLines += block.count;
			if (renderedLines >= maxLines) continue;
			const remaining = maxLines - renderedLines;
			if (block.type === "code") this._renderPreviewCodeBlock(bodyEl, block.value, remaining);
			else if (block.type === "table") this._renderPreviewTable(bodyEl, block.value, remaining);
			else if (block.type === "callout") this._renderPreviewCallout(bodyEl, block.value, remaining);
			else if (block.type === "image") {
				if (this._previewImages) this._renderPreviewImage(bodyEl, item?.imageLocks?.find(lock => lock.raw === block.value.raw) ?? block.value);
				else bodyEl.createDiv({ cls: "kg-lite-line", text: block.text });
			} else if (block.type === "task") {
				const row = bodyEl.createDiv({ cls: block.row ? `kg-lite-task kg-lite-${block.row}` : "kg-lite-task" }); this._applyPreviewIndent(row, block.indent);
				const checkbox = row.createEl("input", { type: "checkbox" }); checkbox.checked = block.checked; checkbox.disabled = true;
				if (block.text) row.createSpan({ text: block.text });
			} else if (block.type === "bullet") {
				const row = bodyEl.createDiv({ cls: block.row ? `kg-lite-bullet kg-lite-${block.row}` : "kg-lite-bullet" }); this._applyPreviewIndent(row, block.indent);
				row.createSpan({ cls: "kg-lite-bullet-dot", text: block.marker ?? "-" }); row.createSpan({ text: block.text });
			} else bodyEl.createDiv({ cls: `kg-lite-${block.type}`, text: block.text });
			renderedLines += Math.min(block.count, remaining);
		}
		return { renderedLines, truncated: renderableLines > renderedLines };
	}

	_applyPreviewIndent(row, indent) {
		const depth = Math.floor((indent ?? "").replace(/\t/g, "    ").length / 2);
		if (depth > 0) row.style.marginLeft = `${Math.min(28, depth * 10)}px`;
	}

	_readMarkdownTable(lines, startIndex) {
		if (startIndex + 1 >= lines.length) return null;
		const headerLine = lines[startIndex];
		const separatorLine = lines[startIndex + 1];
		if (!headerLine.includes("|") || !separatorLine.includes("|")) return null;

		const separatorCells = this._splitTableRow(separatorLine);
		if (separatorCells.length === 0 || separatorCells.some(cell => !/^:?-{3,}:?$/.test(cell.trim()))) return null;

		const headers = this._splitTableRow(headerLine).map(cell => this._cleanPreviewText(cell));
		if (headers.length === 0 || headers.every(cell => !cell)) return null;

		const rows = [];
		let index = startIndex + 2;
		while (index < lines.length && lines[index].includes("|")) {
			const cells = this._splitTableRow(lines[index]).map(cell => this._cleanPreviewText(cell));
			if (cells.length === 0 || cells.every(cell => !cell)) break;
			rows.push(cells);
			index++;
		}

		return {
			headers,
			rows,
			endIndex: index - 1,
		};
	}

	_splitTableRow(line) {
		return line
			.trim()
			.replace(/^\|/, "")
			.replace(/\|$/, "")
			.split("|")
			.map(cell => cell.trim());
	}

	_renderPreviewTable(bodyEl, table, maxRows) {
		if (maxRows <= 0) return 0;

		const wrapEl = bodyEl.createDiv({ cls: "kg-lite-table-wrap" });
		const tableEl = wrapEl.createEl("table", { cls: "kg-lite-table" });
		const thead = tableEl.createEl("thead");
		const headRow = thead.createEl("tr");
		for (const header of table.headers) headRow.createEl("th", { text: header });

		let renderedRows = 1;
		const tbody = tableEl.createEl("tbody");
		for (const row of table.rows.slice(0, Math.max(0, maxRows - 1))) {
			const rowEl = tbody.createEl("tr");
			for (let index = 0; index < table.headers.length; index++) {
				rowEl.createEl("td", { text: row[index] ?? "" });
			}
			renderedRows++;
		}

		return renderedRows;
	}

	_readCodeBlock(lines, startIndex) {
		// The info string of a backtick fence has no backticks; ```code``` is inline code.
		const fence = lines[startIndex].match(/^(\s*)(?:(`{3,})([^`]*)|(~{3,})(.*))$/);
		if (!fence) return null;

		const marker = fence[2] ?? fence[4];
		const isEnd = line => {
			const text = line.trim();
			return text.length >= marker.length && text === marker[0].repeat(text.length);
		};
		const codeLines = [];
		let index = startIndex + 1;
		while (index < lines.length && !isEnd(lines[index])) {
			// Code in a list item is indented as far as its fence.
			let line = lines[index];
			for (let i = 0; i < fence[1].length && /^\s/.test(line); i++) line = line.slice(1);
			codeLines.push(line);
			index++;
		}

		return {
			language: (fence[3] ?? fence[5]).trim(),
			lines: codeLines,
			endIndex: Math.min(index, lines.length - 1),
		};
	}

	_renderPreviewCodeBlock(bodyEl, codeBlock, maxRows) {
		const pre = bodyEl.createEl("pre", { cls: "kg-lite-code" });
		const code = pre.createEl("code");
		if (codeBlock.language) code.setAttribute("data-language", codeBlock.language);
		code.textContent = codeBlock.lines.slice(0, Math.max(1, maxRows)).join("\n") || " ";
	}

	_readCallout(lines, startIndex) {
		const first = lines[startIndex].match(/^>\s*\[!([^\]]+)]\s*(.*)$/);
		if (!first) return null;

		const bodyLines = [];
		let index = startIndex + 1;
		while (index < lines.length && /^>/.test(lines[index])) {
			bodyLines.push(lines[index].replace(/^>\s?/, ""));
			index++;
		}

		return {
			type: first[1].trim(),
			title: first[2].trim(),
			lines: bodyLines,
			endIndex: index - 1,
		};
	}

	_renderPreviewCallout(bodyEl, callout, maxRows) {
		const calloutEl = bodyEl.createDiv({ cls: "kg-lite-callout" });
		const title = callout.title || callout.type.charAt(0).toUpperCase() + callout.type.slice(1).toLowerCase();
		calloutEl.createDiv({ cls: "kg-lite-callout-title", text: title });
		const contentEl = calloutEl.createDiv({ cls: "kg-lite-callout-content" });
		for (const line of callout.lines.slice(0, Math.max(0, maxRows - 1))) {
			const text = this._cleanPreviewText(line);
			if (text) contentEl.createDiv({ text });
		}
	}

	_readPreviewImage(line, cardEl) {
		const wiki = line.match(/^!\[\[([^\]]+)]]/);
		// ![alt](path), ![alt](<path with spaces>) or ![alt](path "title")
		const markdown = line.match(/^!\[[^\]]*]\(\s*(?:<([^>]+)>|((?:[^()]|\([^()]*\))+?))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/);
		const raw = wiki ? wiki[1].split("|", 1)[0].split("#", 1)[0].trim() : markdown?.[1] ?? markdown?.[2];
		if (!raw) return null;

		const filePath = cardEl?._keepEntry?.file?.path ?? "";
		return { spec: this._imageSpec(raw, filePath), text: (wiki ?? markdown)[0] };
	}

	_renderPreviewImage(bodyEl, image) {
		const wrap = bodyEl.createDiv({ cls: "kg-lite-image-wrap" });
		if (image.src && image.status !== "failed") {
			if (image.naturalWidth) wrap.style.aspectRatio = `${image.naturalWidth} / ${image.naturalHeight}`;
			wrap.createEl("img", { cls: "kg-lite-image", attr: { src: image.src, alt: "", loading: "lazy", decoding: "async" } });
		} else {
			wrap.createDiv({ cls: "kg-lite-image-missing", text: image.label });
		}
	}

	async _renderMarkdown(markdown, el, sourcePath, component) {
		if (typeof obsidian.MarkdownRenderer.renderMarkdown === "function") {
			await obsidian.MarkdownRenderer.renderMarkdown(markdown, el, sourcePath, component);
			return;
		}

		if (typeof obsidian.MarkdownRenderer.render === "function") {
			await obsidian.MarkdownRenderer.render(this.app, markdown, el, sourcePath, component);
		}
	}

	async _getPreviewSource(file, maxLines, maxChars) {
		const checklistMode = this._checklistMode();
		const cacheKey = `${file.path}\u001f${file.stat?.mtime ?? 0}\u001f${file.stat?.size ?? 0}\u001f${maxLines}\u001f${maxChars}\u001f${checklistMode}`;
		const cache = this.plugin?._previewSourceCache;
		if (cache?.has(cacheKey)) { const value = cache.get(cacheKey); lruSet(cache, cacheKey, value, 3000); return value; }

		const content = await this.app.vault.cachedRead(file);
		const preview = extractBodyMarkdownInfo(content, maxLines, maxChars, checklistMode);
		if (cache) lruSet(cache, cacheKey, preview, 3000);
		return preview;
	}

	_updateBodyFade(cardEl) {
		const bodyEl = cardEl?._keepBodyEl;
		if (!bodyEl || bodyEl.style.display === "none") {
			cardEl?.removeClass?.("kg-body-clipped");
			return;
		}

		const clippedByHeight = bodyEl.scrollHeight > bodyEl.clientHeight + 1;
		const clippedByPreviewLimit = bodyEl.dataset.keepTruncated === "true";
		cardEl.classList.toggle("kg-body-clipped", clippedByHeight || clippedByPreviewLimit);
	}

	_cleanPreviewText(text) {
		// Inline code and escaped characters are set aside, so that they stay as they are.
		const kept = [];
		const keep = value => `\uE000${kept.push(value) - 1}\uE001`;
		let result = text
			.replace(/(`+)(.*?[^`])\1(?!`)/g, (_, ticks, code) => keep(code.trim()))
			.replace(/\\([!-/:-@[-`{-~])/g, (_, char) => keep(char))
			.replace(/^\s*(?:>\s?)+/, "")
			.replace(/!\[\[([^\]|]+)[^\]]*]]/g, "$1")
			.replace(WIKI_LINK, wikiLinkText)
			.replace(/!?\[([^\]]*)]\((?:[^()]|\([^()]*\))+\)/g, "$1");
		// Only pairs of marks are formatting: snake_case, C# and 5 > 3 are text.
		for (let previous; previous !== result;) {
			previous = result;
			result = result
				.replace(/(\*{1,3})(?=[^\s*])(.*?[^\s*])\1/g, "$2")
				.replace(/(^|[^\p{L}\p{N}_])(_{1,3})(?=[^\s_])(.*?[^\s_])\2(?![\p{L}\p{N}_])/gu, "$1$3")
				.replace(/(~~|==)(?=\S)(.*?\S)\1/g, "$2");
		}
		return result.replace(/\uE000(\d+)\uE001/g, (_, index) => kept[index]).trim();
	}

	_renderCover(cardEl, entry, filePath) {
		const raw = valueToString(entry.getValue(this._imagePropertyId));
		if (!raw) return;

		const coverEl = cardEl.createDiv({ cls: `kg-card-cover kg-card-cover--${this._imageFit}` });
		this._applyCoverImage(coverEl, raw, filePath, 0);
	}

	_applyCoverImage(coverEl, raw, filePath, attempt) {
		const src = resolveImageSrc(raw, filePath, this.app);
		if (src) {
			coverEl.empty();
			coverEl.removeClass("kg-card-cover-loading");
			coverEl.createEl("img", { attr: { src, alt: "", loading: "lazy", decoding: "async" } });
			return;
		}

		coverEl.addClass("kg-card-cover-loading");
		if (attempt < 6) {
			setTimeout(() => this._applyCoverImage(coverEl, raw, filePath, attempt + 1), 250 * (attempt + 1));
		}
	}

	_renderTitle(titleEl, entry) {
		let rendered = false;
		if (this._cardTitlePropertyId) {
			const str = valueToDisplayText(entry.getValue(this._cardTitlePropertyId));
			if (str) {
				titleEl.textContent = str;
				rendered = true;
			}
		}

		if (!rendered) {
			titleEl.textContent = entry.file.extension !== "md" ? entry.file.name : entry.file.basename;
		} else if (entry.file.extension !== "md") {
			const ext = `.${entry.file.extension}`;
			if (!titleEl.textContent.endsWith(ext)) titleEl.appendChild(document.createTextNode(ext));
		}
	}

	_renderProperties(cardEl, entry) {
		const props = this.data?.properties ?? [];
		const shown = [];

		for (const propId of props) {
			if (propId === this._cardTitlePropertyId) continue;
			if (propId === "file.name" || propId === "file.basename" || propId === "file.fullname") continue;

			const text = valueToDisplayText(entry.getValue(propId));
			if (!text || text === "null") continue;
			shown.push({ propId, text });
		}

		if (shown.length === 0) return;
		const propsEl = cardEl.createDiv({ cls: "kg-card-props" });
		for (const { propId, text } of shown) {
			const rowEl = propsEl.createDiv({ cls: "kg-prop" });
			rowEl.createSpan({ cls: "kg-prop-label", text: this._propDisplayName(propId) });
			rowEl.createSpan({ cls: "kg-prop-value", text });
		}
	}

	_renderTags(cardEl, fm, inlineTags) {
		const seen = new Set();
		const tags = [];
		const fmRaw = fm?.tags ?? fm?.tag ?? [];
		const fmList = typeof fmRaw === "string" ? fmRaw.split(/[,\s]+/) : [fmRaw].flat();

		for (const raw of fmList) {
			// "tags:" lists can have empty items, and YAML reads 2024 as a number.
			const name = typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
			if (!name) continue;
			const tag = name.startsWith("#") ? name : `#${name}`;
			if (!seen.has(tag)) {
				seen.add(tag);
				tags.push(tag);
			}
		}
		for (const item of inlineTags ?? []) {
			const tag = item.tag ?? item;
			if (!seen.has(tag)) {
				seen.add(tag);
				tags.push(tag);
			}
		}

		if (tags.length === 0) return false;
		const tagsEl = cardEl.createDiv({ cls: "kg-card-tags" });
		for (const tag of tags.slice(0, 5)) tagsEl.createSpan({ cls: "kg-tag", text: tag });
		return true;
	}

	_propDisplayName(propId) {
		try {
			const displayName = this.config?.getDisplayName?.(propId);
			if (displayName) return displayName;
			const parsed = obsidian.parsePropertyId(propId);
			if (parsed?.name) return parsed.name;
		} catch (_) {}
		return propId.charAt(0).toUpperCase() + propId.slice(1);
	}
}

class ConfirmModal extends obsidian.Modal {
	constructor(app, message, onConfirm) {
		super(app);
		this.message = message;
		this.onConfirm = onConfirm;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.createEl("h3", { text: "Confirm" });
		contentEl.createEl("p", { text: this.message });

		const btnContainer = contentEl.createDiv({ cls: "modal-button-container" });
		const cancelBtn = btnContainer.createEl("button", { text: "Cancel" });
		cancelBtn.addEventListener("click", () => this.close());

		const confirmBtn = btnContainer.createEl("button", { text: "Delete", cls: "mod-warning" });
		confirmBtn.addEventListener("click", () => {
			this.onConfirm();
			this.close();
		});
	}

	onClose() {
		this.contentEl.empty();
	}
}

// Picks a color from a saturation/brightness square, three sliders or a color
// code. All of them show the same color, this.hsv.
// The choice takes effect right away: onPick runs after each tap, drag, key or valid code.
class ColorPickerModal extends obsidian.Modal {
	constructor(app, title, hex, onPick) {
		super(app);
		this.title = title;
		this.picked = hex;
		this.hsv = hexToHsv(hex);
		this.onPick = onPick;
	}

	onOpen() {
		const { contentEl, hsv } = this;
		this.modalEl.addClass("kg-color-modal");
		this.titleEl.setText(this.title);

		this.squareEl = this._addArea(contentEl, "kg-color-square", "Saturation and brightness",
			() => [hsv.s, 1 - hsv.v],
			(x, y) => { hsv.s = x; hsv.v = 1 - y; });
		const slidersEl = contentEl.createDiv({ cls: "kg-color-sliders" });
		const addSlider = (key, label, max) => {
			slidersEl.createSpan({ text: label });
			return this._addArea(slidersEl, `kg-color-slider kg-color-slider-${key}`, label,
				() => [hsv[key] / max],
				x => { hsv[key] = x * max; });
		};
		this.sliderEls = {
			h: addSlider("h", "Hue", 360),
			s: addSlider("s", "Saturation", 1),
			v: addSlider("v", "Brightness", 1),
		};

		const codeEl = contentEl.createDiv({ cls: "kg-color-code" });
		this.previewEl = codeEl.createDiv({ cls: "kg-color-preview" });
		this.inputEl = codeEl.createEl("input", {
			type: "text",
			attr: { "aria-label": "Color code", placeholder: "#RRGGBB", maxlength: "7", spellcheck: "false", autocapitalize: "off", autocomplete: "off" },
		});
		this.inputEl.addEventListener("input", () => {
			const hex = parseHexColor(this.inputEl.value);
			this.inputEl.classList.toggle("kg-invalid", !hex);
			if (!hex || hex === this.shown) return;
			Object.assign(hsv, hexToHsv(hex, hsv));
			this._show(hex);
			this._pick(hex);
		});
		// An unfinished code goes back to the current color.
		this.inputEl.addEventListener("blur", () => this._showCode());
		this.inputEl.addEventListener("keydown", event => {
			if (event.key === "Enter" && !event.isComposing) this.inputEl.blur();
		});

		this._show(this.picked);
		this._showCode();
	}

	onClose() {
		this.contentEl.empty();
	}

	// A surface that is tapped, dragged or moved with the arrow keys. Positions
	// are 0 to 1; a slider has only x.
	_addArea(parentEl, cls, label, getPosition, setPosition) {
		const el = parentEl.createDiv({ cls, attr: { tabindex: "0", role: "slider", "aria-label": label, "data-ignore-swipe": "true" } });
		el.createDiv({ cls: "kg-color-thumb" });
		const clamp = value => Math.min(1, Math.max(0, value));
		const move = (x, y) => {
			setPosition(clamp(x), clamp(y));
			this._show(hsvToHex(this.hsv));
			this._showCode();
		};
		const moveTo = event => {
			const rect = el.getBoundingClientRect();
			move((event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height);
		};
		let pointer = null;
		el.addEventListener("pointerdown", event => {
			if (pointer !== null || event.button !== 0) return;
			pointer = event.pointerId;
			el.setPointerCapture(pointer);
			moveTo(event);
		});
		el.addEventListener("pointermove", event => { if (event.pointerId === pointer) moveTo(event); });
		for (const type of ["pointerup", "pointercancel"]) el.addEventListener(type, event => {
			if (event.pointerId !== pointer) return;
			pointer = null;
			this._pick(this.shown);
		});
		el.addEventListener("keydown", event => {
			const step = { ArrowLeft: [-0.01, 0], ArrowRight: [0.01, 0], ArrowUp: [0, -0.01], ArrowDown: [0, 0.01] }[event.key];
			if (!step) return;
			event.preventDefault();
			const [x, y] = getPosition();
			if (y === undefined) move(x + step[0] - step[1], 0);
			else move(x + step[0], y + step[1]);
			this._pick(this.shown);
		});
		return el;
	}

	_show(hex) {
		const { h, s, v } = this.hsv;
		this.shown = hex;
		const { style } = this.contentEl;
		style.setProperty("--kg-picker-hue", `hsl(${h}, 100%, 50%)`);
		style.setProperty("--kg-picker-color", hex);
		style.setProperty("--kg-picker-h", String(h / 360));
		style.setProperty("--kg-picker-s", String(s));
		style.setProperty("--kg-picker-v", String(v));
		// The ends of the saturation and brightness sliders.
		style.setProperty("--kg-picker-gray", hsvToHex({ h, s: 0, v }));
		style.setProperty("--kg-picker-saturated", hsvToHex({ h, s: 1, v }));
		style.setProperty("--kg-picker-bright", hsvToHex({ h, s, v: 1 }));
		const percent = value => `${Math.round(value * 100)}%`;
		this.squareEl.setAttribute("aria-valuetext", `Saturation ${percent(s)}, brightness ${percent(v)}`);
		this.sliderEls.h.setAttribute("aria-valuetext", `${Math.round(h)}°`);
		this.sliderEls.s.setAttribute("aria-valuetext", percent(s));
		this.sliderEls.v.setAttribute("aria-valuetext", percent(v));
	}

	_showCode() {
		this.inputEl.value = this.shown;
		this.inputEl.classList.remove("kg-invalid");
	}

	_pick(hex) {
		if (hex === this.picked) return;
		this.picked = hex;
		this.onPick(hex);
	}
}

// Settings may be synced between devices, so phones keep their own value.
function popupSettingKey() {
	return obsidian.Platform.isPhone ? "openInPopupOnPhone" : "openInPopup";
}

// Commands whose hotkeys work in the popup: those that act on the open note, plus the
// command palette. Others, such as "Close tab", would act on the tabs behind the popup.
// That includes "Save current file", and the popup saves on its own.
const POPUP_COMMANDS = new Set(["command-palette:open", "insert-template", "insert-current-date", "insert-current-time"]);
function isPopupCommand(command) {
	return !!(command.editorCallback || command.editorCheckCallback)
		|| /^(editor|markdown):(?!save-file$)/.test(command.id)
		|| POPUP_COMMANDS.has(command.id);
}

// The "+" of a base opens the new note in a new tab on phones, and in a small popover
// elsewhere. Both are hidden behind the popup when the base is in one, so open the note
// in a popup there.
function openNewItemsInPopup(app, plugin, controller) {
	const menu = controller?.newItemMenu;
	if (!menu?.containerEl || typeof menu.open !== "function" || !app?.workspace || menu.app !== app) return;
	const { workspace } = app, { open } = menu;
	const isInPopup = () => !!menu.containerEl.closest(".kg-edit-modal");
	const openPopup = (file, eState = { rename: "all" }) => new KeepEditModal(app, file, plugin, { eState }).open();
	// The menu gets its own view of the app, so that nothing else is affected.
	const getLeaf = (...args) => isInPopup() ? { openFile: async (file, state) => openPopup(file, state?.eState) } : workspace.getLeaf(...args);
	menu.app = Object.create(app, { workspace: { value: Object.create(workspace, { getLeaf: { value: getLeaf } }) } });
	menu.open = async (...args) => {
		await open.apply(menu, args);
		const file = menu.newlyCreatedFile;
		if (!file || !isInPopup()) return;
		menu.close();
		openPopup(file);
	};
}

class KeepEditModal extends obsidian.Modal {
	constructor(app, file, plugin, openState) {
		super(app);
		this.file = file;
		this.plugin = plugin;
		this.openState = openState;
		this.leaf = null;
		this._restores = [];

		// "Find in note" puts its keys, such as Escape and F3, in the view's scope, which
		// Obsidian uses only for the active tab. Without its parent, that scope does not
		// reach the hotkeys that act on the tabs behind the popup.
		const { scope } = this, handleKey = scope.handleKey;
		scope.handleKey = (event, context) => {
			const viewScope = this.leaf?.view?.scope;
			if (viewScope?.handleKey) {
				viewScope.parent = null;
				const result = viewScope.handleKey(event, context);
				if (result !== undefined) return result;
				// Older Obsidian versions return nothing when Escape closes the find bar.
				if (this.leaf?.view?.scope !== viewScope) return false;
			}
			return handleKey.call(scope, event, context);
		};
	}

	async onOpen() {
		const { contentEl } = this;
		this.modalEl.addClass("kg-edit-modal");
		const width = this.plugin?.settings?.popupWidth || 800;
		this.modalEl.style.setProperty("max-width", `${width}px`, "important");
		contentEl.empty();

		try {
			// Not from getLeaf(): that opens an empty tab when the current tab is pinned.
			this.leaf = new obsidian.WorkspaceLeaf(this.app);
			contentEl.appendChild(this.leaf.containerEl);
			this._registerHotkeys();
			this._keepNativeToolbar();
			this._showToolbarForHeader();
			this._keepNavigationStill();
			this._startAtTop();
			await this.leaf.openFile(this.file, this.openState);
			if (!this.leaf) return; // Closed while the note was loading.
			openNewItemsInPopup(this.app, this.plugin, this.leaf.view?.controller);
			this._setActiveEditor();
			// Opening another tab, or editing an embedded note, makes something else active.
			this.leaf.containerEl.addEventListener("focusin", event => {
				if (!event.target.closest?.(".internal-embed")) this._setActiveEditor();
			});
			this._keepCursorVisible();
		} catch (err) {
			console.error("[KeepBasesView] Failed to mount detached leaf:", err);
			contentEl.createEl("p", { text: "Failed to load the standard editor." });
		}
	}

	onClose() {
		this._resizeObserver?.disconnect();
		for (const restore of this._restores.splice(0)) restore();
		if (this.leaf) {
			const { workspace } = this.app;
			if (workspace._activeEditor === this.leaf.view) {
				// The note in the popup that this one was opened from, if any.
				workspace._activeEditor = this._previousEditor?.containerEl?.isConnected ? this._previousEditor : null;
			}
			this.leaf.detach();
			this.leaf = null;
		}
		this.contentEl.empty();
	}

	// Editor commands and the mobile toolbar act on workspace.activeEditor. Its public
	// setter ignores a MarkdownView, because Obsidian expects one to be in the active tab,
	// but this one is outside the workspace. Without the private field they do nothing.
	_setActiveEditor() {
		const { workspace } = this.app, view = this.leaf?.view;
		if (!("_activeEditor" in workspace) || !(view instanceof obsidian.MarkdownView)) return;
		if (this._previousEditor === undefined) this._previousEditor = workspace._activeEditor;
		workspace._activeEditor = view;
	}

	// On Android phones and iPhones the app draws the editing toolbar natively from messages
	// that Obsidian sends, and those leave it out while any modal is open. Put it back while
	// the popup is on top. If that is not possible, styles.css shows Obsidian's own toolbar.
	_keepNativeToolbar() {
		const chrome = this.app.nativeChrome;
		if (!chrome) return;
		if (typeof chrome.send !== "function" || typeof chrome.getToolbar !== "function"
			|| (obsidian.Platform.isAndroidApp && typeof chrome.getAndroidEditingToolbar !== "function")) {
			this.modalEl.addClass("kg-web-toolbar");
			return;
		}
		this._wrapMethod(chrome, "send", (send, message) => {
			try {
				if (this._isOnTop()) message = this._withEditingToolbar(chrome, message);
			} catch (err) {
				console.error("[KeepBasesView] Failed to keep the editing toolbar:", err);
			}
			return send(message);
		});
	}

	// Scrolling a note on a phone hides or shows the status bar and the header of the tab.
	// Behind the popup, that makes the tab's title slide in and out.
	_keepNavigationStill() {
		this._wrapMethod(this.app.mobileNavbar, "onScroll", (onScroll, scrollEl) => {
			if (!this.contentEl.contains(scrollEl)) return onScroll(scrollEl);
		});
	}

	// Obsidian can scroll a note past the space for the close button while opening it, so
	// that the first line ends up under the button. Undo that until the first input.
	_startAtTop() {
		if (!obsidian.Platform.isPhone) return;
		const input = new AbortController(), { signal } = input;
		this.leaf.containerEl.addEventListener("scroll", ({ target }) => {
			if (target.scrollTop > 0 && target.matches(".cm-scroller, .markdown-preview-view")) target.scrollTop = 0;
		}, { capture: true, signal });
		for (const type of ["pointerdown", "touchstart", "wheel", "keydown"]) window.addEventListener(type, () => input.abort(), { capture: true, passive: true, signal });
		this._restores.push(() => input.abort());
	}

	// Until the popup closes. A popup can open another one, so wrappers can be nested.
	_wrapMethod(object, name, wrapper) {
		const original = object?.[name];
		if (typeof original !== "function") return;
		const wasOwn = Object.hasOwn(object, name);
		let active = true;
		const wrapped = (...args) => active ? wrapper((...rest) => original.apply(object, rest), ...args) : original.apply(object, args);
		object[name] = wrapped;
		this._restores.push(() => {
			active = false;
			if (object[name] !== wrapped) return;
			if (wasOwn) object[name] = original;
			else delete object[name];
		});
	}

	// While the title or a property is edited, the native toolbar shows undo and other buttons
	// for them. Obsidian looks for those fields only in the active tab.
	_showToolbarForHeader() {
		const { mobileToolbar, nativeChrome } = this.app;
		const getField = () => {
			const view = this.leaf?.view, el = document.activeElement;
			if (!(view instanceof obsidian.MarkdownView) || !nativeChrome?.isShown?.() || !this._isOnTop()) return null;
			if (!el?.isContentEditable && !el?.matches('textarea, input:is(:not([type]), [type="text"], [type="number"])')) return null;
			return view.inlineTitleEl?.contains(el) || view.metadataEditor?.containerEl?.contains(el) ? el : null;
		};
		this._wrapMethod(mobileToolbar, "getNoteHeaderField", original => original() ?? getField());
		this._wrapMethod(mobileToolbar, "getNoteTitleView", original => {
			const field = getField();
			return field && field === this.leaf.view.inlineTitleEl ? this.leaf.view : original();
		});
	}

	_isOnTop() {
		const overlays = [...document.body.children].filter(el => el.matches(".modal-container, .menu") && !el.matches(".is-closing, .mod-native-alert"));
		return overlays.at(-1) === this.containerEl;
	}

	_withEditingToolbar(chrome, message) {
		if (message.bars) { // Android
			const editing = chrome.getAndroidEditingToolbar(false);
			// The dimming and the touch block for modals cover all native bars, so lift them
			// for the editing toolbar and leave out the header, which would show over the popup.
			return editing ? { ...message, bars: { ...message.bars, editing, header: null, dim: null, interactive: true } } : message;
		}
		if ("toolbar" in message) return { ...message, toolbar: chrome.getToolbar(false) };
		return message;
	}

	// The popup shrinks when the on-screen keyboard opens, which can hide the tapped line.
	_keepCursorVisible() {
		if (!obsidian.Platform.isMobile) return;
		let height = 0;
		this._resizeObserver = new ResizeObserver(([{ contentRect }]) => {
			const editor = this.leaf?.view?.editor, shrunk = contentRect.height < height;
			height = contentRect.height;
			if (shrunk && editor?.hasFocus()) editor.scrollIntoView({ from: editor.getCursor("head"), to: editor.getCursor("head") });
		});
		this._resizeObserver.observe(this.leaf.containerEl);
	}

	// Obsidian turns all command hotkeys off while a modal is open.
	_registerHotkeys() {
		const { commands, hotkeyManager } = this.app;
		if (!commands?.commands || !hotkeyManager?.getHotkeys || !hotkeyManager.getDefaultHotkeys) return;
		// A scope runs only the first handler of a key, so commands sharing one go together.
		const byKey = new Map();
		for (const command of Object.values(commands.commands)) {
			if (!isPopupCommand(command)) continue;
			for (const { modifiers, key } of hotkeyManager.getHotkeys(command.id) || hotkeyManager.getDefaultHotkeys(command.id) || []) {
				if (!key) continue;
				const id = [...modifiers].sort().join() + " " + key.toLowerCase();
				if (!byKey.has(id)) byKey.set(id, { modifiers, key, commands: [] });
				byKey.get(id).commands.push(command);
			}
		}
		for (const { modifiers, key, commands: candidates } of byKey.values()) {
			this.scope.register(modifiers, key, event => {
				for (const command of candidates) {
					if (event.repeat && !command.repeatable) continue;
					if (commands.executeCommandById(command.id)) return false;
				}
			});
		}
	}
}

class KeepBasesViewSettingTab extends obsidian.PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl("h2", { text: "Keep Bases View Settings" });

		new obsidian.Setting(containerEl)
			.setName("Specific .base file path")
			.setDesc("Path to the .base file opened by the \"Open specific .base file\" command.")
			.addText(text => text
				.setPlaceholder("path/to/file.base")
				.setValue(this.plugin.settings.specificBaseFilePath || "")
				.onChange(async value => {
					this.plugin.settings.specificBaseFilePath = value.trim();
					await this.plugin.saveSettings();
				}));

		new obsidian.Setting(containerEl)
			.setName("Open in popup")
			.setDesc(`Open cards in a Google Keep-like popup modal for quick editing. ${obsidian.Platform.isPhone
				? "This applies to phones only."
				: "Phones have their own setting, which is off by default."}`)
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings[popupSettingKey()] !== false)
				.onChange(async value => {
					this.plugin.settings[popupSettingKey()] = value;
					await this.plugin.saveSettings();
				}));

		new obsidian.Setting(containerEl)
			.setName("Popup max width (px)")
			.setDesc("Set the maximum width of the edit popup in pixels. Default is 800.")
			.addText(text => text
				.setPlaceholder("800")
				.setValue(String(this.plugin.settings.popupWidth || 800))
				.onChange(async value => {
					const parsed = parseInt(value, 10);
					if (!Number.isNaN(parsed) && parsed > 0) {
						this.plugin.settings.popupWidth = parsed;
						await this.plugin.saveSettings();
					}
				}));

		new obsidian.Setting(containerEl)
			.setName("Keep-style checklists on cards")
			.setDesc("Cards show a checklist's unchecked items first. Checked items follow under \"Completed items\"; on phones they are left out.")
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.keepChecklists === true)
				.onChange(async value => {
					this.plugin.settings.keepChecklists = value;
					await this.plugin.saveSettings();
					this.plugin._refreshViews();
				}));

		new obsidian.Setting(containerEl)
			.setName("Card move animation")
			.setDesc("Animate cards sliding to their new positions when the column count changes due to a window or sidebar resize.")
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.enableAnimation !== false)
				.onChange(async value => {
					this.plugin.settings.enableAnimation = value;
					await this.plugin.saveSettings();
				}));

		this._addColumnsSetting("Portrait");
		this._addColumnsSetting("Landscape");

		new obsidian.Setting(containerEl)
			.setName("Enable performance logging")
			.setDesc("Log slow Keep Bases View operations to the developer console for performance analysis.")
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.enablePerformanceLogging === true)
				.onChange(async value => {
					this.plugin.settings.enablePerformanceLogging = value;
					await this.plugin.saveSettings();
				}));

		this._displayCardColors(containerEl.createDiv());
	}

	_displayCardColors(sectionEl) {
		const { settings } = this.plugin;
		const save = async () => {
			await this.plugin.saveSettings();
			this.plugin._refreshViews();
		};
		const redraw = () => this._displayCardColors(sectionEl);
		sectionEl.empty();

		new obsidian.Setting(sectionEl).setName("Card colors").setHeading();

		new obsidian.Setting(sectionEl)
			.setName("Color palette")
			.setDesc("Colors offered by \"Change color\". Cards that already have a color from another palette keep it.")
			.addDropdown(dropdown => dropdown
				.addOption("default", "Default")
				.addOption("keep", "Google Keep")
				.addOption("custom", "Custom")
				.setValue(settings.cardPalette ?? "default")
				.onChange(async value => {
					settings.cardPalette = value;
					redraw();
					await save();
				}));

		if (settings.cardPalette !== "custom") return;

		const colors = settings.customCardColors ??= KEEP_CARD_COLORS.map(color => ({ ...color }));
		const addPickers = (setting, color, onChange) => {
			for (const [mode, label] of [["light", "Light"], ["dark", "Dark"]]) {
				setting.controlEl.createSpan({ cls: "kg-color-mode-label", text: label });
				const name = `${color.label || "New color"} (${label.toLowerCase()})`;
				const button = setting.controlEl.createEl("button", { cls: "kg-color-button", attr: { "aria-label": name } });
				button.style.backgroundColor = color[mode];
				button.addEventListener("click", () => {
					new ColorPickerModal(this.app, name, color[mode], hex => {
						color[mode] = hex;
						button.style.backgroundColor = hex;
						void onChange?.();
					}).open();
				});
			}
			return setting;
		};

		for (const color of colors) {
			addPickers(new obsidian.Setting(sectionEl).setName(color.label), color, save)
				.addExtraButton(button => button
					.setIcon("trash")
					.setTooltip(`Remove ${color.label}`)
					.onClick(async () => {
						colors.splice(colors.indexOf(color), 1);
						redraw();
						await save();
					}));
		}

		const added = { label: "", light: "#ffffff", dark: "#333333" };
		const addSetting = new obsidian.Setting(sectionEl)
			.setName("Add color")
			.setDesc("Leave the name empty for \"Color 1\", \"Color 2\" and so on. It is saved in the note's keep_color property.")
			.setClass("kg-add-color")
			.addText(text => text
				.setPlaceholder("Name (optional)")
				.onChange(value => { added.label = value.trim(); }));
		addPickers(addSetting, added)
			.addButton(button => button
				.setButtonText("Add")
				.onClick(async () => {
					if (!this.plugin.addCustomColor(added)) {
						new obsidian.Notice(`There is already a color named "${added.label}".`);
						return;
					}
					redraw();
					await save();
				}));
	}

	_addColumnsSetting(orientation) {
		new obsidian.Setting(this.containerEl)
			.setName(`Columns in ${orientation.toLowerCase()}`)
			.setDesc(`1–${MAX_COLUMNS}. Leave empty to use card width.`)
			.addText(text => {
				const key = `columns${orientation}`;
				const shown = () => String(this.plugin.getFixedColumns(orientation) || "");
				text.setPlaceholder("Based on card width").setValue(shown());
				text.inputEl.inputMode = "numeric";
				// Typing 25 passes through a valid 2, so invalid input goes back to the value before editing.
				let before = this.plugin.settings[key];
				text.inputEl.addEventListener("focus", () => { before = this.plugin.settings[key]; });
				text.inputEl.addEventListener("blur", () => { text.setValue(shown()); });
				text.onChange(async value => {
					const count = parseColumnCount(value) ?? before;
					if (count === this.plugin.settings[key]) return;
					this.plugin.settings[key] = count;
					await this.plugin.saveSettings();
					for (const view of this.plugin._views) view._scheduleResizeAnimation();
				});
			});
	}
}

class BaseFileSuggester extends obsidian.FuzzySuggestModal {
	constructor(app, files) {
		super(app);
		this.files = files;
		this.setPlaceholder("Select a .base file to open");
	}

	getItems() {
		return this.files;
	}

	getItemText(item) {
		return item.path;
	}

	onChooseItem(item) {
		const leaf = this.app.workspace.getLeaf(false);
		void leaf.openFile(item);
	}
}

class KeepBasesViewPlugin extends obsidian.Plugin {
	async onload() {
		await this.loadSettings();
		this._scrollPositions = new Map();
		this._previewSourceCache = new Map();
		this._cardLayoutCache = new Map();
		this._imageDimensionCache = new Map();
		this._inFlightImageProbes = new Map();
		this._imageProbeQueue = [];
		this._activeImageProbes = 0;
		this._maxConcurrentImageProbes = 8;
		this._cssGeneration = 0;
		this._views = new Set();
		this.registerEvent(this.app.workspace.on("css-change", () => { this._cssGeneration++; this._refreshViews(); }));
		this.app.workspace.onLayoutReady(() => {
			for (const event of ["create", "modify", "delete", "rename"]) this.registerEvent(this.app.vault.on(event, (file, oldPath) => {
				if (!/\.(png|jpe?g|gif|webp|svg|avif)$/i.test(file.path) && !/\.(png|jpe?g|gif|webp|svg|avif)$/i.test(oldPath ?? "")) return;
				// Entry and image keys contain the path, time and size of image files, so
				// a normal render finds the cards to replace. Failed probes are retried.
				for (const [key, value] of this._imageDimensionCache) if (value.expiresAt) this._imageDimensionCache.delete(key);
				for (const view of this._views) view._debouncedRender();
			}));
		});
		this.addSettingTab(new KeepBasesViewSettingTab(this.app, this));
		this._pointerDown = false;
		const trackPointer = event => { this._pointerDown = event.buttons !== 0; };
		for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
			this.registerDomEvent(document, type, trackPointer, { capture: true, passive: true });
		}

		this.registerHoverLinkSource(HOVER_SOURCE, {
			display: "Keep Bases View",
			defaultMod: true,
		});

		this.registerBasesView(KEEP_VIEW_TYPE, {
			name: "Keep Bases View",
			icon: "layout-dashboard",
			factory: (controller, scrollEl) => new KeepGridView(controller, scrollEl, this),
			options: KeepGridView.getViewOptions,
		});

		this.addCommand({
			id: "open-base-file-suggester",
			name: "Open a .base file",
			callback: () => {
				const files = this.app.vault.getFiles().filter(file => file.extension === "base");
				if (files.length === 0) {
					new obsidian.Notice("No .base files found.");
					return;
				}
				new BaseFileSuggester(this.app, files).open();
			},
		});

		this.addCommand({
			id: "open-specific-base-file",
			name: "Open specific .base file",
			callback: () => {
				const path = this.settings.specificBaseFilePath?.trim();
				if (!path) {
					new obsidian.Notice("No specific .base file path configured in settings.");
					return;
				}
				const file = this.app.vault.getAbstractFileByPath(path);
				if (file instanceof obsidian.TFile) {
					void this.app.workspace.getLeaf(false).openFile(file);
				} else {
					new obsidian.Notice(`File not found: "${path}"`);
				}
			},
		});
	}

	// The colors offered by "Change color".
	getCardPalette() {
		if (this.settings.cardPalette === "keep") return KEEP_CARD_COLORS;
		if (this.settings.cardPalette === "custom") return this.settings.customCardColors ?? KEEP_CARD_COLORS;
		return DEFAULT_CARD_COLORS;
	}

	// The color for a keep_color value. The active palette comes first; the
	// others follow, so changing the palette does not uncolor existing cards.
	findCardColor(value) {
		const id = String(value);
		return [this.getCardPalette(), DEFAULT_CARD_COLORS, this.settings.customCardColors ?? [], KEEP_CARD_COLORS]
			.flat().find(color => color.id === id);
	}

	// Adds a color to the custom palette; false if its name is taken. Without a
	// name it becomes "Color 1", "Color 2" and so on. The highest number so far is
	// remembered, so a new color never shows up on cards of a removed one.
	addCustomColor({ label, light, dark }) {
		const { settings } = this;
		const colors = settings.customCardColors;
		const isTaken = id => id === "default" || colors.some(color => color.id === id);
		if (!label) {
			let number = settings.lastColorNumber ?? 0;
			do label = `Color ${++number}`; while (isTaken(cardColorId(label)));
		}
		const id = cardColorId(label);
		if (isTaken(id)) return false;
		colors.push({ id, label, light, dark });
		const number = /^color-(\d{1,6})$/.exec(id)?.[1];
		if (number) settings.lastColorNumber = Math.max(settings.lastColorNumber ?? 0, Number(number));
		return true;
	}

	_probeImageDimensions(spec) {
		const key = spec.imageCacheKey, cache = this._imageDimensionCache;
		const cached = cache.get(key);
		if (cached && (!cached.expiresAt || cached.expiresAt > Date.now())) { lruSet(cache, key, cached, 2000); return Promise.resolve(cached); }
		cache.delete(key);
		if (this._inFlightImageProbes.has(key)) return this._inFlightImageProbes.get(key);
		const promise = new Promise(resolve => {
			this._imageProbeQueue.push(() => {
				const img = new Image(); img.decoding = "async"; let finished = false;
				const finish = ok => {
					if (finished) return; finished = true; clearTimeout(timer);
					img.onload = img.onerror = null;
					const result = ok && img.naturalWidth > 0 && img.naturalHeight > 0 ? { status: "ok", naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight } : { status: "failed", expiresAt: Date.now() + 60000 };
					if (result.status === "failed") img.src = "";
					result.imageCacheKey = key;
					lruSet(cache, key, result, 2000); this._inFlightImageProbes.delete(key);
					this._activeImageProbes--; resolve(result); this._drainImageProbes();
				};
				const timer = setTimeout(() => finish(false), 3000);
				img.onload = () => finish(true); img.onerror = () => finish(false);
				if (spec.src) { img.src = spec.src; if (img.complete) finish(img.naturalWidth > 0); } else finish(false);
			});
		});
		this._inFlightImageProbes.set(key, promise); this._drainImageProbes(); return promise;
	}

	_drainImageProbes() {
		while (this._activeImageProbes < this._maxConcurrentImageProbes && this._imageProbeQueue.length) {
			this._activeImageProbes++; this._imageProbeQueue.shift()();
		}
	}

	_refreshViews() {
		for (const view of this._views) { view._renderSignature = null; view._debouncedRender(); }
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			{ specificBaseFilePath: "", openInPopup: true, openInPopupOnPhone: false, popupWidth: 800, enablePerformanceLogging: false, enableAnimation: true, mobileEvenColumns: false, keepChecklists: false },
			await this.loadData()
		);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	// Column count for "Portrait" or "Landscape"; 0 means based on card width.
	getFixedColumns(orientation) {
		// Until a value is chosen, honor the mobile-only "even 2-column layout" toggle these settings replaced.
		return this.settings[`columns${orientation}`] ?? (this.settings.mobileEvenColumns === true && isMobileLayout() ? 2 : 0);
	}
}

module.exports = KeepBasesViewPlugin;
