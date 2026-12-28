const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

function harness() {
  const dom = new JSDOM('<body><div id="scroll"></div></body>');
  const { window } = dom;
  const frames = [];
  const proto = window.HTMLElement.prototype;
  proto.addClass = function (...names) { this.classList.add(...names); };
  proto.removeClass = function (...names) { this.classList.remove(...names); };
  proto.empty = function () { this.replaceChildren(); };
  proto.createEl = function (tag, options = {}) {
    const el = window.document.createElement(tag);
    if (options.cls) el.className = options.cls;
    if (options.text) el.textContent = options.text;
    if (options.type) el.type = options.type;
    for (const [key, value] of Object.entries(options.attr ?? {})) el.setAttribute(key, value);
    this.appendChild(el);
    return el;
  };
  proto.createDiv = function (o) { return this.createEl('div', o); };
  proto.createSpan = function (o) { return this.createEl('span', o); };
  // jsdom has no layout engine. Deterministic geometry tests the state machine;
  // actual pixel heights and timings must be checked in Obsidian.
  proto.getBoundingClientRect = function () {
    const height = this.classList.contains('kg-card') ? 60 + (this.querySelectorAll('.kg-lite-line').length * 20) : 0;
    return { width: 1000, height, top: 0, bottom: height, left: 0, right: 1000 };
  };
  Object.defineProperty(proto, 'offsetTop', { get() {
    if (!this.classList.contains('kg-virtual-grid')) return 0;
    let top = 24;
    for (const section of this.parentElement.parentElement.children) {
      if (section === this.parentElement) break;
      top += Number.parseFloat(section.querySelector('.kg-virtual-grid')?.style.height || 0) + 56;
    }
    return top;
  } });
  class TFile {
    constructor(path) { this.path = path; this.name = path; this.basename = path.split('.')[0]; this.extension = path.split('.').at(-1); this.stat = { mtime: 1, size: 10 }; }
  }
  const files = new Map(), contents = new Map(), metadata = new Map();
  let reads = 0;
  const app = {
    metadataCache: { getFileCache: f => metadata.get(f.path) ?? {}, getFirstLinkpathDest: p => files.get(p) },
    vault: { getAbstractFileByPath: p => files.get(p), getResourcePath: f => `resource:${f.path}`,
      cachedRead: async f => { reads++; const text = contents.get(f.path); if (text instanceof Error) throw text; return text ?? 'body'; } },
    workspace: { trigger() {} },
  };
  const obsidian = {
    BasesView: class { constructor() { this.app = app; } }, Plugin: class {}, Modal: class {}, PluginSettingTab: class {}, FuzzySuggestModal: class {},
    TFile, NullValue: class {}, Platform: { isMobile: false }, normalizePath: x => x,
    debounce: fn => Object.assign(fn, { cancel() {} }), setIcon: (el, icon) => el.createSpan({ text: icon }),
    Keymap: { isModEvent: () => false },
  };
  const context = vm.createContext({ require: () => obsidian, module: { exports: {} }, window,
    document: window.document, Element: window.Element, getComputedStyle: window.getComputedStyle.bind(window),
    performance, console, setTimeout, clearTimeout, queueMicrotask, ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => frames.push(fn), Image: class {},
  });
  vm.runInContext(fs.readFileSync('main.js', 'utf8') + '\nglobalThis.API = { KeepGridView, KeepBasesViewPlugin, extractBodyMarkdownInfo, extractBodyMarkdown, lruSet, parseHexColor, hexToHsv, hsvToHex, KeepEditModal, openNewItemsInPopup };', context);
  const plugin = Object.assign(new context.API.KeepBasesViewPlugin(), {
    settings: {}, _views: new Set(), _cssGeneration: 0, _cardLayoutCache: new Map(), _previewSourceCache: new Map(),
    _imageDimensionCache: new Map(), _inFlightImageProbes: new Map(), _imageProbeQueue: [], _activeImageProbes: 0, _maxConcurrentImageProbes: 8,
  });
  const scroll = window.document.getElementById('scroll');
  Object.defineProperty(scroll, 'clientHeight', { value: 600 });
  Object.defineProperty(scroll, 'scrollHeight', { value: 1000000 });
  const view = new context.API.KeepGridView({}, scroll, plugin);
  view.data = { properties: [], data: [] };
  view._previewImages = true;
  function entries(count, prefix = 'note') {
    return Array.from({ length: count }, (_, i) => {
      const file = new TFile(`${prefix}${i}.md`); files.set(file.path, file);
      return { file, getValue: () => '' };
    });
  }
  async function settle() {
    for (let i = 0; i < 1000; i++) {
      await new Promise(resolve => setImmediate(resolve));
      const frame = frames.splice(0); frame.forEach(fn => fn());
      if (!frames.length && !view._batchRun) return;
    }
    throw Error('View did not settle');
  }
  return { ...context.API, context, obsidian, plugin, view, files, contents, metadata, entries, settle, frames, window, reads: () => reads };
}

test('bounded extraction matches existing preview semantics', () => {
  const h = harness();
  for (const body of ['', 'one', 'a\nb\nc\n', '---\ntitle: x\n---\n\nbody', 'x'.repeat(100000)]) {
    let legacy = body;
    if (legacy.startsWith('---')) { const end = legacy.indexOf('\n---', 3); if (end !== -1) legacy = legacy.slice(end + 4).trimStart(); }
    const lines = legacy.split('\n'), kept = lines.slice(0, 2).join('\n');
    const expected = { markdown: kept.slice(0, 5).trim() || null, truncated: lines.length > 2 || kept.length > 5 };
    assert.deepEqual(JSON.parse(JSON.stringify(h.extractBodyMarkdownInfo(body, 2, 5))), expected);
  }
});

test('strict prefix, pinned dependency, isolated read failure, stable positions', async () => {
  const h = harness(), entries = h.entries(240);
  h.metadata.set(entries[0].file.path, { frontmatter: { keep_pinned: true } });
  h.contents.set(entries[1].file.path, Error('unreadable'));
  h.view._renderToken = 1;
  h.view._renderVirtual(entries, 1, 0, false);
  await h.settle();
  const v = h.view._virtual;
  assert.equal(v.sections[0].measuredPrefixEnd, 0);
  const failed = v.sections[1].items[0];
  assert.equal(failed.measured, true);
  assert.equal(failed.readFailed, true);
  assert.equal(h.plugin._cardLayoutCache.has(h.view._layoutCacheKey(failed)), false);
  const positions = new Map([...v.mounted].map(([key, card]) => [key, card.style.transform]));
  const sameItem = v.sections[1].items[1];
  h.plugin._cardLayoutCache.clear();
  h.view._scrollEl.scrollTop = 2500;
  h.view._renderVirtualWindow();
  await h.settle();
  h.view._scrollEl.scrollTop = 0; h.view._renderVirtualWindow();
  assert.equal(v.sections[1].items[1], sameItem);
  for (const [key, transform] of positions) if (v.mounted.has(key)) assert.equal(v.mounted.get(key).style.transform, transform);
  for (const section of v.sections) for (const card of section.gridEl.querySelectorAll('.kg-virtual-card')) assert.ok(card._kgVirtualItem.index <= section.measuredPrefixEnd);
  assert.equal(h.view._measureEl.childElementCount, 0);
});

test('card colors come from the active palette, then from the other palettes', () => {
  const h = harness(), [entry] = h.entries(1);
  const custom = { id: 'my-lime', label: 'My lime', light: '#ddffaa', dark: '#334400' };
  const bg = value => {
    const card = h.view._createCard(entry, { keep_color: value }, {});
    assert.equal(card.dataset.keepColor, String(value));
    return card.classList.contains('kg-palette-color') ? card.style.getPropertyValue('--kg-color-light') : null;
  };
  // Without settings the original colors stay with styles.css.
  assert.equal(h.plugin.getCardPalette()[0].id, 'red');
  assert.equal(bg('red'), null);
  assert.equal(bg('coral'), '#faafa8');
  assert.equal(bg('unknown'), null);

  h.plugin.settings = { cardPalette: 'keep', customCardColors: [custom, { ...custom, id: '2024' }] };
  assert.equal(h.plugin.getCardPalette()[0].id, 'coral');
  assert.equal(bg('red'), null);
  assert.equal(bg('my-lime'), '#ddffaa');
  assert.equal(bg(2024), '#ddffaa');

  // A custom color wins over a built-in one with the same name.
  h.plugin.settings = { cardPalette: 'custom', customCardColors: [{ ...custom, id: 'red' }] };
  assert.equal(h.plugin.getCardPalette().length, 1);
  assert.equal(bg('red'), '#ddffaa');
  assert.equal(bg('coral'), '#faafa8');
});

test('column counts follow the orientation on every device', () => {
  const h = harness(), { view, plugin, window } = h, { classList } = window.document.body;
  Object.defineProperty(window, 'screen', { value: { width: 400, height: 800 } });
  const at = (width, height) => {
    window.innerWidth = width; window.innerHeight = height;
    return view._getFixedColumns();
  };
  plugin.settings = { columnsPortrait: 1, columnsLandscape: 4 };
  assert.equal(at(390, 350), 4, 'desktop uses the window shape');
  assert.equal(at(1000, 1200), 1);
  assert.equal(view._isMobileEvenColumns(), false);
  classList.add('is-mobile', 'is-phone');
  assert.equal(at(400, 800), 1);
  assert.equal(at(400, 350), 1, 'the keyboard does not switch to landscape');
  assert.equal(at(800, 400), 4);
  assert.equal(at(390, 350), 1, 'half of a split screen counts as portrait');
  classList.replace('is-phone', 'is-tablet');
  assert.equal(at(800, 400), 4);
});

test('the former even 2-column toggle carries over on mobile only', () => {
  const { plugin, window } = harness();
  const both = () => [plugin.getFixedColumns('Portrait'), plugin.getFixedColumns('Landscape')];
  plugin.settings = { mobileEvenColumns: true };
  assert.deepEqual(both(), [0, 0], 'desktop keeps the card width');
  window.document.body.classList.add('is-mobile');
  assert.deepEqual(both(), [2, 2]);
  plugin.settings.columnsPortrait = 0;
  assert.deepEqual(both(), [0, 2], 'a new choice wins');
  plugin.settings = { mobileEvenColumns: false };
  assert.deepEqual(both(), [0, 0]);
});

test('resizing with fixed columns stretches mounted cards and remeasures once it settles', async () => {
  const h = harness(), { view, plugin, window } = h, entries = h.entries(60);
  Object.assign(window, { innerWidth: 1200, innerHeight: 800 });
  plugin.settings = { columnsLandscape: 4 };
  let width = 1000; view._getVirtualContentWidth = () => width;
  view._renderToken = 1; view._renderVirtual(entries, 1, 0, false); await h.settle();
  const mounted = [...view._virtual.mounted.values()];
  let built = 0; const build = view._buildMeasuredCard;
  view._buildMeasuredCard = function (...args) { built++; return build.apply(this, args); };
  const item = view._virtual.sections[0].items[1], height = item.height;

  for (width of [990, 950, 900]) view._animateResizeLayout();
  view._renderVirtualWindow(); await h.settle();
  assert.equal(built, 0);
  assert.ok(mounted.every(card => card.isConnected && card.style.width === '219px'));
  assert.equal(item.height, height);
  assert.equal(item.x, 227);

  plugin._pointerDown = true;
  await new Promise(resolve => setTimeout(resolve, 200)); await h.settle();
  assert.equal(built, 0, 'a pause while dragging does not remeasure');
  plugin._pointerDown = false;
  await new Promise(resolve => setTimeout(resolve, 200)); await h.settle();
  assert.ok(built > 0 && built <= entries.length);
  assert.ok([...view._virtual.mounted.values()].every(card => card.style.width === '219px'));
  assert.equal(view._resizeSettleTimer, null);

  width = 850; view._animateResizeLayout();
  assert.ok(view._resizeSettleTimer);
  Object.assign(window, { innerWidth: 700 }); plugin.settings.columnsPortrait = 4;
  width = 600; view._animateResizeLayout();
  assert.equal(view._resizeSettleTimer, null, 'an orientation change lays out at once');
  width = 580; view._animateResizeLayout(); view._teardown();
  assert.equal(view._resizeSettleTimer, null);
});

test('column input accepts whole numbers from 1 to 20 or empty', () => {
  const { parseColumnCount } = harness().context;
  for (const [text, count] of [['', 0], [' ', 0], ['1', 1], [' 7 ', 7], ['20', 20], ['３', 3]]) assert.equal(parseColumnCount(text), count, text);
  for (const text of ['0', '21', '2.5', '-1', '1e1', 'abc']) assert.equal(parseColumnCount(text), null, text);
});

test('fixed columns fill the width and drop columns in a narrow pane', () => {
  const { view } = harness();
  const layout = (width, columns) => ({ ...view._getColumnLayout(width, columns) });
  assert.deepEqual(layout(384, 1), { columnCount: 1, cardWidth: 384 });
  assert.deepEqual(layout(384, 2), { columnCount: 2, cardWidth: 188 });
  assert.deepEqual(layout(784, 4), { columnCount: 4, cardWidth: 190 });
  assert.deepEqual(layout(300, 5), { columnCount: 3, cardWidth: 94 });
  assert.deepEqual(layout(384, 20), { columnCount: 4, cardWidth: 90 });
});

test('color codes are validated and survive the picker', () => {
  const h = harness();
  const { parseHexColor, hexToHsv, hsvToHex, KeepEditModal, openNewItemsInPopup } = h;
  assert.equal(parseHexColor(' #E9E3D4 '), '#e9e3d4');
  assert.equal(parseHexColor('e9e3d4'), '#e9e3d4');
  for (const bad of ['', '#', '#fff', '#12345', '#1234567', '#gggggg', 'red', '##12345']) assert.equal(parseHexColor(bad), null);
  for (const hex of ['#000000', '#ffffff', '#808080', '#ff0000', '#00ff00', '#0000ff', '#faafa8', '#77172e', '#0c625d', '#d3bfdb', '#010203'])
    assert.equal(hsvToHex(hexToHsv(hex)), hex);
  assert.equal(hsvToHex({ h: 360, s: 1, v: 1 }), '#ff0000');
  // Grays keep the previous hue, black also the saturation.
  const plain = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(hexToHsv('#ffffff', { h: 200, s: 0.5 })), { h: 200, s: 0, v: 1 });
  assert.deepEqual(plain(hexToHsv('#000000', { h: 200, s: 0.5 })), { h: 200, s: 0.5, v: 0 });
});

test('unnamed custom colors get a number that is never reused', () => {
  const h = harness(), { plugin } = h;
  plugin.settings = { customCardColors: [] };
  const add = label => plugin.addCustomColor({ label, light: '#ffffff', dark: '#333333' });
  const ids = () => plugin.settings.customCardColors.map(color => color.id).join();
  assert.equal(add(''), true); assert.equal(add(''), true);
  assert.equal(ids(), 'color-1,color-2');
  assert.equal(plugin.settings.customCardColors[1].label, 'Color 2');
  plugin.settings.customCardColors.pop(); add('');
  assert.equal(ids(), 'color-1,color-3');
  // A number typed as a name counts too, also after it was removed.
  assert.equal(add('color 3'), false); assert.equal(add('Default'), false);
  add('Color 7'); plugin.settings.customCardColors.pop(); add('');
  assert.equal(ids(), 'color-1,color-3,color-8');
  add('My lime');
  assert.equal(plugin.settings.lastColorNumber, 8);
  // Existing numbers are skipped when none is remembered yet.
  delete plugin.settings.lastColorNumber; add('');
  assert.equal(ids(), 'color-1,color-3,color-8,my-lime,color-2');
});

test('warm restoration needs no file reads or measurement', async () => {
  const h = harness(), entries = h.entries(200);
  h.view._renderToken = 1; h.view._renderVirtual(entries, 1, 1800, true); await h.settle();
  const reads = h.reads();
  h.view._contentEl.empty(); h.view._renderToken = 2;
  h.view._renderVirtual(entries, 2, 1800, true); await h.settle();
  assert.equal(h.reads(), reads);
  assert.equal(h.view._virtual.restoring, false);
  assert.equal(h.view._scrollEl.scrollTop, 1800);
});

test('expired image failures stay frozen until a new render; missing local images invalidate', async () => {
  const h = harness(), entries = h.entries(2);
  h.contents.set(entries[0].file.path, '![](missing.png)');
  await h.plugin._probeImageDimensions({ imageCacheKey: 'missing:missing.png', src: null });
  h.view._renderToken = 1; h.view._renderVirtual(entries, 1, 0, false); await h.settle();
  const item = h.view._virtual.sections[0].items[0];
  assert.equal(item.imageLocks[0].status, 'failed');
  item.expiresAt = Date.now() - 1;
  const height = item.height;
  h.view._renderVirtualWindow(); await h.settle();
  assert.equal(item.height, height); assert.equal(item.measured, true);
  const image = entries[1].file; h.files.set('missing.png', image);
  assert.equal(h.view._isImageLocksValid(item.imageLocks, item.entry.file.path), false);
});

test('epoch changes abort asynchronous measurement without committing stale heights', async () => {
  const h = harness(), entries = h.entries(5);
  let release;
  h.view._getPreviewSource = () => new Promise(resolve => { release = resolve; });
  h.view._renderToken = 1; h.view._renderVirtual(entries.slice(0, 1), 1, 0, false);
  h.view._layoutEpoch++; release({ markdown: 'old body' }); await h.view._batchRun;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.view._virtual.sections[0].items[0].measured, false);
  assert.equal(h.plugin._cardLayoutCache.size, 0);
  h.view.onClose();
});

test('image probes share in-flight work, respect concurrency and cache success/failure', async () => {
  const h = harness(), pending = [];
  h.context.Image = class {
    constructor() { this.naturalWidth = 400; this.naturalHeight = 800; }
    set src(src) { if (src) pending.push(this); }
  };
  const spec = { imageCacheKey: 'url:one', src: 'https://one' };
  const a = h.plugin._probeImageDimensions(spec), b = h.plugin._probeImageDimensions(spec);
  assert.equal(a, b);
  const more = Array.from({ length: 20 }, (_, i) => h.plugin._probeImageDimensions({ imageCacheKey: `url:${i}`, src: `https://${i}` }));
  assert.equal(h.plugin._activeImageProbes, 8);
  while (pending.length) pending.shift().onload();
  await Promise.all([a, ...more]);
  assert.equal(h.plugin._activeImageProbes, 0);
  assert.equal((await h.plugin._probeImageDimensions(spec)).naturalHeight, 800);
  const failed = await h.plugin._probeImageDimensions({ imageCacheKey: 'missing:x', src: null });
  assert.equal(failed.status, 'failed'); assert.ok(failed.expiresAt > Date.now());
  assert.equal(h.plugin._inFlightImageProbes.size, 0);
});

test('LRU evicts oldest access and keeps the requested bound', () => {
  const h = harness(), cache = new Map();
  h.lruSet(cache, 'a', 1, 2); h.lruSet(cache, 'b', 2, 2); h.lruSet(cache, 'a', 3, 2); h.lruSet(cache, 'c', 4, 2);
  assert.deepEqual([...cache.keys()], ['a', 'c']);
});

test('more than 10,000 measured items retain heights after all layout cache entries are evicted', async () => {
  const h = harness(), entries = h.entries(10020);
  h.view._renderToken = 1;
  h.view._renderVirtual(entries.slice(0, 1), 1, 0, false); await h.settle();
  const section = h.view._virtual.sections[0], template = section.items[0];
  section.entries = entries;
  section.items = entries.map((entry, index) => ({ ...template, entry, index,
    key: `0:${entry.file.path}`, measured: true, height: 77 + (index % 5), mountedEl: null, preparedEl: null }));
  h.plugin._cardLayoutCache.clear();
  const identity = section.items;
  h.view._layoutVirtualSections();
  assert.equal(section.items, identity);
  assert.equal(section.measuredPrefixEnd, 10019);
  for (const item of section.items) assert.equal(item.height, 77 + (item.index % 5));
});

test('timeout failures are shared without waiting again, then retried after TTL', async () => {
  const h = harness(), timers = [];
  let images = 0;
  h.context.setTimeout = fn => { timers.push(fn); return timers.length; };
  h.context.clearTimeout = () => {};
  h.context.Image = class {
    constructor() { images++; }
    set src(value) { this.value = value; }
  };
  const spec = { imageCacheKey: 'url:timeout', src: 'https://timeout' };
  const first = h.plugin._probeImageDimensions(spec);
  timers.shift()();
  const result = await first;
  assert.equal(result.status, 'failed');
  assert.equal(await h.plugin._probeImageDimensions(spec), result);
  assert.equal(images, 1);
  result.expiresAt = Date.now() - 1;
  const retry = h.plugin._probeImageDimensions(spec);
  assert.equal(images, 2); timers.shift()(); await retry;
});

test('known image dimensions reserve natural aspect ratio and failed images never create img elements', () => {
  const h = harness(), body = h.window.document.createElement('div');
  h.view._renderPreviewImage(body, { src: 'https://portrait', naturalWidth: 400, naturalHeight: 900, status: 'ok' });
  assert.equal(body.firstChild.style.aspectRatio, '400 / 900');
  h.view._renderPreviewImage(body, { src: 'https://timeout', label: 'timeout', status: 'failed' });
  assert.equal(body.lastChild.querySelector('img'), null);
  assert.ok(body.lastChild.querySelector('.kg-lite-image-missing'));
});

test('delegated click/context actions remain active while scrolling; stationary pointer restores hover buttons', async () => {
  const h = harness(), entries = h.entries(3);
  h.view._renderToken = 1; h.view._renderVirtual(entries, 1, 0, false); await h.settle();
  const card = [...h.view._virtual.mounted.values()][0];
  assert.equal(card.querySelector('button'), null);
  let clicks = 0, contexts = 0;
  card._kgHandlers.click = () => clicks++;
  card._kgHandlers.contextmenu = () => contexts++;
  h.view._onScroll();
  card.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  card.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true }));
  card.dispatchEvent(new h.window.MouseEvent('mouseover', { bubbles: true }));
  assert.equal(clicks, 1); assert.equal(contexts, 1);
  assert.equal(card.querySelector('button'), null);
  h.window.document.elementFromPoint = () => card;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(card.querySelectorAll('button').length, 3);
  let pins = 0;
  card._kgActions.pin = () => pins++;
  card.querySelector('.kg-pin-btn').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(pins, 1); assert.equal(clicks, 1);
  h.view.onClose();
});

test('all image vault events and CSS changes invalidate open views', async () => {
  const h = harness(), handlers = new Map();
  const app = h.view.app;
  app.workspace.on = (event, handler) => { handlers.set(event, handler); };
  app.workspace.onLayoutReady = fn => fn();
  app.vault.on = (event, handler) => { handlers.set(event, handler); };
  Object.assign(h.plugin, { app, loadSettings: async () => {}, registerEvent() {}, registerDomEvent() {}, addSettingTab() {},
    registerHoverLinkSource() {}, registerBasesView() {}, addCommand() {} });
  await h.plugin.onload();
  let refreshed = 0;
  h.plugin._views.add({ _renderSignature: 'old', _debouncedRender: () => refreshed++ });
  for (const event of ['create', 'modify', 'delete', 'rename']) handlers.get(event)({ path: 'image.png' });
  assert.equal(refreshed, 4);
  handlers.get('rename')({ path: 'new.txt' }, 'old.png');
  assert.equal(refreshed, 5);
  handlers.get('css-change')();
  assert.equal(h.plugin._cssGeneration, 1); assert.equal(refreshed, 6);
});

function zeroWhenNotRendered(h, hidden = () => false) {
  const proto = h.window.HTMLElement.prototype, rect = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function () {
    if (!this.isConnected || hidden(this)) return { width: 0, height: 0, top: 0, bottom: 0, left: 0, right: 0 };
    return rect.call(this);
  };
}

test('onunload tears the view down but keeps a scroll position saved for navigating back', async () => {
  const h = harness(), entries = h.entries(80);
  h.plugin._scrollPositions = new Map();
  h.view._renderToken = 1; h.view._renderVirtual(entries, 1, 0, false); await h.settle();
  h.view._scrollEl.scrollTop = 1200;
  h.view._saveScrollPosition(null, true);
  assert.equal(h.plugin._views.has(h.view), true);
  h.view.onunload();
  assert.equal(h.plugin._views.has(h.view), false);
  assert.equal(h.view._virtual, null);
  assert.equal(h.plugin._scrollPositions.size, 1);
  h.view._scrollEl.dispatchEvent(new h.window.Event('scroll'));
  assert.equal(h.frames.length, 0);
  h.view.onunload();
  assert.equal(h.plugin._scrollPositions.size, 1);
  h.view.onClose();
  assert.equal(h.plugin._scrollPositions.size, 0);
});

test('a view whose container was cleared stops measuring and never caches 0px heights', async () => {
  const h = harness(), entries = h.entries(200);
  zeroWhenNotRendered(h);
  h.view._renderToken = 1; h.view._renderVirtual(entries, 1, 0, false); await h.settle();
  h.plugin._cardLayoutCache.clear();
  const measuredBefore = h.view._virtual.sections[0].measuredPrefixEnd;
  h.view._scrollEl.replaceChildren();
  h.view._scrollEl.scrollTop = 3000;
  h.view._renderVirtualWindow(); await h.settle();
  assert.equal(h.plugin._cardLayoutCache.size, 0);
  assert.equal(h.view._virtual.sections[0].measuredPrefixEnd, measuredBefore);
  assert.equal(h.frames.length, 0);
});

test('a measuring box that is not rendered pauses measurement and resumes later', async () => {
  const h = harness(), entries = h.entries(60);
  let hidden = true;
  zeroWhenNotRendered(h, el => hidden && el.closest?.('.kg-measure'));
  h.view._renderToken = 1; h.view._renderVirtual(entries, 1, 0, false); await h.settle();
  assert.equal(h.plugin._cardLayoutCache.size, 0);
  assert.equal(h.view._virtual.sections[0].items.some(item => item.measured), false);
  assert.equal(h.frames.length, 0);
  hidden = false;
  h.view._renderVirtualWindow(); await h.settle();
  const measured = h.view._virtual.sections[0].items.filter(item => item.measured);
  assert.ok(measured.length > 0);
  assert.ok(measured.every(item => item.height > 1));
  h.view.onClose();
});

// Keep-style checklists. \u001f starts a row that the extraction adds:
// H header, G ghost parent, C completed row, M the "+ N ticked items" line.
const R = '\u001f';
const checklist = checked => ['A', ' A1', ' A2', 'B', ' B1', ' B2', ' B3', 'C', ' C1', '  C1a', '  C1b', ' C2', 'D', ' D1']
  .map(name => `${'\t'.repeat(name.length - name.trimStart().length)}- [${checked.includes(name.trim()) ? 'x' : ' '}] ${name.trim()}`).join('\n');
const card = (h, body, mode = 'full', lines = 25) => h.extractBodyMarkdownInfo(body, lines, 1000, mode).markdown.split('\n');
const names = rows => rows.map(row => row.replace(/^(\u001f.)?\s*- (\[.\] )?/, (_, kind, box) => `${kind?.[1] ?? ''}${box === '[x] ' ? 'x' : ''}:`));

test('checklists: completed items follow the list under ghost parents', () => {
  const h = harness();
  // A subtree and B2 checked.
  assert.deepEqual(names(card(h, checklist(['A', 'A1', 'A2', 'B2']))), [':B', ':B1', ':B3', ':C', ':C1', ':C1a', ':C1b', ':C2', ':D', ':D1',
    `${R}H4 Completed items`, 'Cx:A', 'Cx:A1', 'Cx:A2', 'G:B', 'Cx:B2']);
  // All children of B checked, B stays on top.
  assert.deepEqual(names(card(h, checklist(['B1', 'B2', 'B3']))).slice(0, 3), [':A', ':A1', ':A2']);
  assert.deepEqual(names(card(h, checklist(['B1', 'B2', 'B3']))).slice(11), [`${R}H3 Completed items`, 'G:B', 'Cx:B1', 'Cx:B2', 'Cx:B3']);
  // One ghost C shared, ghost chain for the third level.
  assert.deepEqual(names(card(h, checklist(['C1a', 'C2']))).slice(12), [`${R}H2 Completed items`, 'G:C', 'G:C1', 'Cx:C1a', 'Cx:C2']);
  // A checked item with an unchecked item below it stays on top.
  assert.deepEqual(card(h, checklist(['D'])), checklist(['D']).split('\n'));
  // Rows keep their indentation; any status character counts as checked.
  assert.deepEqual(card(h, '- [ ] B\n\t- [/] B2'), ['- [ ] B', `${R}H1 Completed item`, `${R}G- [ ] B`, `${R}C\t- [x] B2`]);
});

test('checklists: plain items, content, several lists, text around lists', () => {
  const h = harness();
  assert.deepEqual(card(h, '- Groceries\n\t- [ ] Milk\n\t- [x] Bread'),
    ['- Groceries', '\t- [ ] Milk', `${R}H1 Completed item`, `${R}G- Groceries`, `${R}C\t- [x] Bread`]);
  // A plain item and wrapped text under a checked item go with it.
  assert.deepEqual(card(h, '- [x] Done\n  more\n\t- note\n- [ ] Open'), ['- [ ] Open', `${R}H1 Completed item`, `${R}C- [x] Done`, `${R}C\t- note`]);
  // Each list has its own section, directly after it.
  assert.deepEqual(card(h, 'Intro\n- [x] a\n- [ ] b\n\nText\n\n- [x] c\n- [ ] d\nEnd'),
    ['Intro', '- [ ] b', `${R}H1 Completed item`, `${R}C- [x] a`, '', 'Text', '', '- [ ] d', `${R}H1 Completed item`, `${R}C- [x] c`, 'End']);
  // Frontmatter, code blocks and blockquotes are left alone.
  const untouched = '```\n- [x] code\n```\n> - [x] quoted\n> - [ ] quoted';
  assert.deepEqual(card(h, `---\ntitle: x\n---\n${untouched}`), untouched.split('\n'));
});

test('checklists: phones leave completed items out', () => {
  const h = harness();
  assert.deepEqual(names(card(h, checklist(['A', 'A1', 'A2', 'B2']), 'open')), [':B', ':B1', ':B3', ':C', ':C1', ':C1a', ':C1b', ':C2', ':D', ':D1', `${R}M+ 4 ticked items`]);
  assert.deepEqual(card(h, 'Text\n- [x] a\n\t- [x] b\nEnd', 'open'), ['Text', `${R}M+ 2 ticked items`, 'End']);
});

test('checklists: the line limit applies after completed items have left their place', () => {
  const h = harness();
  const body = Array.from({ length: 60 }, (_, i) => `- [${i < 50 ? 'x' : ' '}] item ${i}`).join('\n');
  const info = h.extractBodyMarkdownInfo(body, 25, 1000, 'full'), rows = info.markdown.split('\n');
  assert.deepEqual(rows.slice(0, 12), [...Array.from({ length: 10 }, (_, i) => `- [ ] item ${50 + i}`), `${R}H50 Completed items`, `${R}C- [x] item 0`]);
  assert.equal(rows.length, 25); assert.equal(info.truncated, true);
});

test('checklists: off, and notes without checked items, are extracted as before', () => {
  const h = harness();
  for (const body of [checklist(['A', 'B2']), '- [ ] a\n- [ ] b', 'text [x] text', '---\ntitle: x\n---\n\n- [x] a']) {
    assert.equal(JSON.stringify(h.extractBodyMarkdownInfo(body, 25, 1000, '')), JSON.stringify(h.extractBodyMarkdownInfo(body, 25, 1000)));
    assert.equal(h.view._parsePreviewBlocks(h.extractBodyMarkdown(body)).filter(block => block.row || block.type === 'completed').length, 0);
  }
  for (const mode of ['full', 'open']) assert.equal(JSON.stringify(h.extractBodyMarkdownInfo('- [ ] a\n- [ ] b\ntext [x]', 25, 1000, mode)), JSON.stringify(h.extractBodyMarkdownInfo('- [ ] a\n- [ ] b\ntext [x]')));
});

test('checklists: card rows, and the card line limit', async () => {
  const h = harness(), [entry] = h.entries(1);
  h.contents.set(entry.file.path, checklist(['A', 'A1', 'A2', 'B2', 'C', 'C1', 'C1a', 'C1b', 'C2']));
  h.plugin.settings.keepChecklists = true;
  h.view._cardMaxHeight = 200; // 10 lines
  h.view._renderToken = 1; h.view._renderVirtual([entry], 1, 0, false); await h.settle();
  const rows = () => [...h.view._virtual.mounted.values()][0]._keepBodyEl.children;
  const describe = row => `${row.className.replace(/kg-lite-/g, '')}|${row.querySelector('input')?.checked ?? ''}|${row.textContent}|${row.style.marginLeft}`;
  assert.deepEqual([...rows()].map(describe), [
    'task|false|B|', 'task|false|B1|20px', 'task|false|B3|20px', 'task|false|D|', 'task|false|D1|20px',
    'completed||9 Completed items|', 'task done|true|A|', 'task done|true|A1|20px', 'task done|true|A2|20px',
    'task ghost|false|B|']);
  assert.equal([...h.view._virtual.mounted.values()][0]._keepBodyEl.dataset.keepTruncated, 'true');
});

test('checklists: changing the setting or the device class re-measures the cards', async () => {
  const h = harness(), [entry] = h.entries(1);
  h.contents.set(entry.file.path, '- [x] a\n- [ ] b');
  const render = async token => { h.view._contentEl?.empty(); h.view._renderToken = token; h.view._renderVirtual([entry], token, 0, false); await h.settle(); };
  const shown = () => [...[...h.view._virtual.mounted.values()][0]._keepBodyEl.children].map(row => row.textContent);
  // Off by default.
  await render(1);
  assert.deepEqual(shown(), ['a', 'b']);
  h.plugin.settings.keepChecklists = true;
  await render(1.5);
  const signature = h.view._getRenderSignature([entry]), key = h.view._layoutConfigKey;
  assert.deepEqual(shown(), ['b', '1 Completed item', 'a']);
  h.plugin.settings.keepChecklists = false;
  assert.notEqual(h.view._getRenderSignature([entry]), signature);
  await render(2);
  assert.notEqual(h.view._layoutConfigKey, key);
  assert.deepEqual(shown(), ['a', 'b']);
  h.plugin.settings.keepChecklists = true; h.window.document.body.classList.add('is-phone');
  await render(3);
  assert.deepEqual(shown(), ['b', '+ 1 ticked item']);
  h.window.document.body.classList.remove('is-phone');
  const reads = h.reads();
  await render(4);
  assert.deepEqual(shown(), ['b', '1 Completed item', 'a']);
  assert.equal(h.reads(), reads);
});

test('scrolling reuses card slots instead of changing the children of the grid', async () => {
  const h = harness(), { view } = h;
  view._renderToken = 1;
  view._renderVirtual(h.entries(200), 1, 0, false);
  await h.settle();
  const [section] = view._virtual.sections;
  const scrollTo = async top => { view._scrollEl.scrollTop = top; view._renderVirtualWindow(); await h.settle(); };
  const tour = [1500, 0, 1500, 3000];
  for (const top of [...tour, ...tour]) await scrollTo(top);
  const slots = [...section.gridEl.children];
  for (const top of tour) {
    await scrollTo(top);
    assert.equal(section.gridEl.childElementCount, slots.length);
    assert.ok(slots.every((slot, i) => section.gridEl.children[i] === slot));
    assert.ok(slots.every(slot => slot.childElementCount <= 1));
    assert.equal(section.gridEl.querySelectorAll('.kg-virtual-card').length, view._virtual.mounted.size);
    assert.equal(section.freeSlots.length, slots.length - view._virtual.mounted.size);
  }
});

test('small scroll steps keep the mounted window', async () => {
  const h = harness(), { view } = h;
  view._renderToken = 1;
  view._renderVirtual(h.entries(50), 1, 0, false);
  await h.settle();
  let renders = 0;
  const render = view._renderVirtualWindow;
  view._renderVirtualWindow = function () { renders++; return render.call(this); };
  const scrollTo = top => { view._scrollEl.scrollTop = top; view._onScroll(); h.frames.splice(0).forEach(fn => fn()); };
  scrollTo(60); scrollTo(110);
  assert.equal(renders, 0);
  scrollTo(130);
  assert.equal(renders, 1);
  clearTimeout(view._scrollStopTimer);
});

test('idle measuring stays a limited distance ahead and never fetches web images', async () => {
  const run = async (count, setup) => {
    const h = harness(), { view } = h, entries = h.entries(count);
    const idle = [], probed = [];
    h.window.requestIdleCallback = fn => idle.push(fn);
    h.plugin._probeImageDimensions = async spec => { probed.push(spec.src); return { status: 'ok', naturalWidth: 4, naturalHeight: 3, imageCacheKey: spec.imageCacheKey }; };
    setup?.(h, entries);
    view._renderToken = 1;
    view._renderVirtual(entries, 1, 0, false);
    await h.settle();
    const onDemand = view._virtual.sections[0].measuredPrefixEnd;
    for (let i = 0; i < 200 && idle.length; i++) { idle.splice(0).forEach(fn => fn()); await h.settle(); }
    assert.equal(idle.length, 0);
    const [section] = view._virtual.sections;
    return { onDemand, measured: section.measuredPrefixEnd, mounted: view._virtual.mounted.size, probed };
  };
  const long = await run(900);
  assert.ok(long.measured > long.onDemand);
  assert.ok(long.measured >= long.mounted - 1 + 300 && long.measured < long.mounted + 310);
  assert.equal((await run(150)).measured, 149);
  const web = await run(150, (h, entries) => h.contents.set(entries[140].file.path, '![x](https://example.com/a.png)'));
  assert.ok(web.measured < 140);
  assert.deepEqual(web.probed, []);
});

function liveView(count) {
  const h = harness(), { view } = h;
  view.config = { get: () => undefined, getAsPropertyId: () => null };
  view.data.data = h.entries(count);
  h.plugin._scrollPositions = new Map();
  const cards = () => new Map([...view._virtual.mounted].map(([key, card]) => [key.slice(2), card]));
  const layout = () => view._virtual.sections.map(section => section.items.map(item => [item.key, item.x, item.y, item.height, item.measured]));
  const edit = (index, text) => {
    const { file } = view.data.data[index];
    h.contents.set(file.path, text);
    file.stat = { mtime: file.stat.mtime + 1, size: text.length };
  };
  const update = async () => { view.render(); await h.settle(); await new Promise(resolve => setTimeout(resolve, 5)); await h.settle(); };
  return { h, view, cards, layout, edit, update };
}

test('editing, adding, removing and reordering notes keeps the cards that did not change', async () => {
  const { h, view, cards, layout, edit, update } = liveView(30);
  await update();
  const full = async () => {
    const updated = layout();
    view._renderSignature = null;
    await update();
    assert.deepEqual(layout(), updated);
  };
  const changes = [
    () => edit(3, 'a\nb\nc'),
    () => { view.data.data.splice(5, 1); },
    () => { view.data.data.unshift(...h.entries(1, 'added')); },
    () => { view.data.data.reverse(); },
  ];
  for (const change of changes) {
    const before = cards(), signatures = new Map(view.data.data.map(entry => [entry.file.path, view._entrySignature(entry)]));
    change();
    await update();
    const after = cards();
    assert.equal(after.size, view.data.data.length);
    for (const entry of view.data.data) {
      const { path } = entry.file;
      assert.equal(after.get(path) === before.get(path), signatures.get(path) === view._entrySignature(entry), path);
    }
    await full();
  }
});

test('an edited card stays on screen until its replacement is measured, and the last edit wins', async () => {
  const { h, view, cards, edit, update } = liveView(10);
  await update();
  const old = cards().get('note2.md');
  const reads = [], { vault } = h.view.app, read = vault.cachedRead;
  vault.cachedRead = file => new Promise(resolve => reads.push(async () => resolve(await read(file))));
  edit(2, 'first'); view.render();
  assert.equal(cards().size, 10);
  assert.equal(cards().get('note2.md'), old);
  edit(2, 'second'); view.render();
  vault.cachedRead = read;
  for (const finish of reads) await finish();
  await update();
  assert.equal(cards().get('note2.md')._keepBodyEl.textContent, 'second');
  assert.equal(view._measureEl.childElementCount, 0);
});

test('emptying a view and filling it again starts over', async () => {
  const { view, cards, update } = liveView(5);
  await update();
  const entries = view.data.data;
  view.data.data = [];
  await update();
  assert.equal(view._contentEl.textContent, 'No notes found.');
  view.data.data = entries;
  await update();
  assert.equal(cards().size, 5);
  assert.ok([...cards().values()].every(card => card.isConnected));
});

test('unusual tags and failing properties never hide the cards', async () => {
  const { h, view, cards, update } = liveView(5);
  const tags = [[null, 2024, ' x ', { a: 1 }], 'one, two', 7, null];
  tags.forEach((value, i) => h.metadata.set(`note${i}.md`, { frontmatter: { tags: value } }));
  view._renderProperties = (cardEl, entry) => { if (entry.file.path === 'note4.md') throw Error('unexpected value'); };
  h.context.console = { ...console, error() {} };
  await update();
  const shown = path => [...cards().get(path).querySelectorAll('.kg-tag')].map(el => el.textContent);
  assert.equal(cards().size, 5);
  assert.deepEqual(shown('note0.md'), ['#2024', '#x']);
  assert.deepEqual(shown('note1.md'), ['#one', '#two']);
  assert.deepEqual(shown('note2.md'), ['#7']);
  assert.deepEqual(shown('note3.md'), []);
  assert.equal(cards().get('note4.md')._keepBodyEl.textContent, 'body');
});

test('the scroll position is saved only when the note replaces the view', async () => {
  const { h, view, cards, update } = liveView(3);
  await update();
  const leaf = { containerEl: h.window.document.createElement('div'), openFile() {} };
  view.app.workspace.getLeaf = () => leaf;
  h.plugin.settings.openInPopup = false;
  const click = () => cards().get('note1.md').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  click();
  assert.equal(h.plugin._scrollPositions.size, 0);
  leaf.containerEl = h.window.document.body;
  click();
  assert.equal(h.plugin._scrollPositions.size, 1);
});

test('a saved scroll position is found again after an edit reorders the cards, per tab and view', () => {
  const { h, view } = liveView(80);
  const leaf = (id, type, path, containerEl) => ({ id, view: { getViewType: () => type, file: { path }, containerEl } });
  const other = leaf('b', 'bases', 'Cards.base', h.window.document.createElement('div'));
  let own = leaf('a', 'bases', 'Cards.base', h.window.document.body);
  view.app.workspace.iterateAllLeaves = fn => { fn(own); fn(other); };
  view.config.name = 'Keep';
  const entries = view.data.data, key = view._getScrollKey(entries);
  view._scrollEl.scrollTop = 1200;
  view._saveScrollPosition(null, true);

  view._localScrollTop = null;
  view.data.data = [];
  view.render();
  assert.equal(h.plugin._scrollPositions.size, 1);

  const restored = [];
  view._renderVirtual = (list, token, top, restoring) => restored.push(top, restoring);
  view.data.data = [entries[40], ...entries.filter((_, i) => i !== 40)];
  view.render();
  assert.deepEqual(restored, [1200, true]);
  assert.equal(h.plugin._scrollPositions.size, 0);

  view.config.name = 'Second';
  assert.notEqual(view._getScrollKey(entries), key);
  view.config.name = 'Keep';
  own = leaf('c', 'bases', 'Cards.base', h.window.document.body);
  assert.notEqual(view._getScrollKey(entries), key);
  // Embedded views in one note are told apart by their entries.
  own = leaf('a', 'markdown', 'Note.md', h.window.document.body);
  assert.notEqual(view._getScrollKey(entries), view._getScrollKey(entries.slice(1)));
});

test('body images: encoded paths, angle brackets, titles and text on the same line', () => {
  const h = harness(), [entry] = h.entries(1);
  for (const path of ['img/my pic (1).png', '100%25.png']) h.files.set(path, Object.assign(new h.obsidian.TFile(path)));
  const sources = markdown => h.view._parsePreviewBlocks(markdown, entry).map(block => block.type === 'image' ? block.value.src : block.text);
  const pic = 'resource:img/my pic (1).png';
  assert.deepEqual([...sources('![a](img/my%20pic%20(1).png)')], [pic]);
  assert.deepEqual([...sources('![a](<img/my pic (1).png>)')], [pic]);
  assert.deepEqual([...sources('![a](img/my%20pic%20(1).png "A title")')], [pic]);
  assert.deepEqual([...sources('![a](100%25.png)')], ['resource:100%25.png']);
  assert.deepEqual([...sources('![[img/my pic (1).png|100]] ![b](https://e.com/b.png) after')], [pic, 'https://e.com/b.png', 'after']);
  assert.deepEqual([...sources('![a](bad%zz.png)')], [null]);
});

test('preview text keeps characters that are not formatting', () => {
  const h = harness();
  const cases = {
    'snake_case_name, C# and F#': 'snake_case_name, C# and F#',
    '5 > 3, 2 * 3 * 4, ~/path a~b #tag': '5 > 3, 2 * 3 * 4, ~/path a~b #tag',
    '**bold *both* x** _it_ __b__ ~~s~~ ==h== ***bi***': 'bold both x it b s h bi',
    '`a_b *c*` and ``x`y``': 'a_b *c* and x`y',
    '\\*not italic\\* 1\\. x': '*not italic* 1. x',
    '> > quoted': 'quoted',
    '[[Note#Part one]] [[a_b_c|la_be_l]] [web](https://e.com/a_(b)) ![[p.png|100]]': 'Note > Part one la_be_l web p.png',
  };
  for (const [text, expected] of Object.entries(cases)) assert.equal(h.view._cleanPreviewText(text), expected);
});

test('comments are hidden, except inside code', () => {
  const h = harness();
  const text = body => h.extractBodyMarkdown(body);
  assert.equal(text('a %%x%% b\n%%\nlong\n%%\nc <!-- y --> d'), 'a  b\n\nc  d');
  assert.equal(text('```\n%%x%%\n```\n`%%y%%` z\n~~~\n<!-- k -->'), '```\n%%x%%\n```\n`%%y%%` z\n~~~\n<!-- k -->');
  assert.equal(text('100%% unclosed'), '100%% unclosed');
});

test('preview blocks: task and list markers, code fences, rules', () => {
  const h = harness(), [entry] = h.entries(1);
  const parse = markdown => JSON.parse(JSON.stringify(h.view._parsePreviewBlocks(markdown, entry)));
  assert.deepEqual(parse('1. [ ] a\n+ [x] b\n- [/] c\n- [ ]\n- [a](b)').map(b => [b.type, b.text, b.checked]),
    [['task', 'a', false], ['task', 'b', true], ['task', 'c', true], ['task', '', false], ['bullet', 'a', false]]);
  assert.deepEqual(parse('1. a\n   2) b\n+ c').map(b => [b.type, b.marker, b.indent, b.text]),
    [['bullet', '1.', '', 'a'], ['bullet', '2)', '   ', 'b'], ['bullet', '-', '', 'c']]);
  assert.deepEqual(parse('~~~js\na\n\n  b\n```\n~~~\n- x\n  ````\n  # c\n  ```\n  ````\nz').map(b => b.value ? [b.value.language, b.value.lines] : b.text),
    [['js', ['a', '', '  b', '```']], 'x', ['', ['# c', '```']], 'z']);
  assert.deepEqual(parse('a\n---\n***\n```inline``` b').map(b => b.text), ['a', 'inline b']);
});

test('groups become sections below the pinned notes, with display names and link text', async () => {
  const { h, view, cards, update } = liveView(6);
  const entries = view.data.data;
  h.metadata.set('note1.md', { frontmatter: { keep_pinned: true } });
  h.metadata.set('note5.md', { frontmatter: { keep_pinned: true } });
  const group = (key, list) => ({ key, entries: list, hasKey: () => key !== undefined });
  view.config.getDisplayName = id => id === 'note.status' ? 'State' : id;
  const labels = () => [...view._contentEl.querySelectorAll('.kg-section-label')].map(el => el.textContent);
  view.data.groupedData = [group(undefined, entries)];
  await update();
  assert.deepEqual(labels(), ['Pinned', 'Others']);

  // Same entries in the same order, now grouped.
  view.config.groupBy = { property: 'note.status' };
  view.data.groupedData = [group('[[a|Open]]', entries.slice(0, 3)), group('done', entries.slice(3, 5)), group(undefined, entries.slice(5))];
  await update();
  assert.deepEqual(labels(), ['Pinned', 'State: Open', 'State: done']);
  assert.deepEqual(JSON.parse(JSON.stringify(view._virtual.sections.map(s => s.items.map(i => i.entry.file.path)))),
    [['note1.md', 'note5.md'], ['note0.md', 'note2.md'], ['note3.md', 'note4.md']]);

  h.metadata.set('note5.md', {});
  await update();
  assert.deepEqual(labels(), ['Pinned', 'State: Open', 'State: done', 'State: None']);
  assert.equal(cards().size, 6);
});

test('one measuring batch covers several small groups', async () => {
  const { h, view, update } = liveView(60);
  const entries = view.data.data;
  view.data.groupedData = entries.map((entry, i) => ({ key: `g${i}`, entries: [entry], hasKey: () => true }));
  let batches = 0;
  const measure = view._measureItems;
  view._measureItems = function (...args) { batches++; return measure.apply(this, args); };
  await update();
  assert.ok(view._virtual.sections.filter(section => section.measuredPrefixEnd === 0).length >= 10);
  assert.ok(batches <= 6, `${batches} batches`);
});

test('properties show their display name and the text of links', async () => {
  const { view, cards, update } = liveView(1);
  view.data.properties = ['note.rel'];
  let name = 'Related';
  view.config.getDisplayName = () => name;
  view.data.data[0].getValue = () => '[[a/b#c|Label]], [[Other#Part]]';
  const props = () => cards().get('note0.md').querySelector('.kg-prop').textContent;
  await update();
  assert.equal(props(), 'RelatedLabel, Other > Part');
  name = 'Renamed';
  await update();
  assert.equal(props(), 'RenamedLabel, Other > Part');
});

test('a failed property change is reported', async () => {
  const { h, view, cards, update } = liveView(1);
  const notices = [];
  h.obsidian.Notice = class { constructor(text) { notices.push(text); } };
  h.context.console = { ...console, error() {} };
  view.app.fileManager = { processFrontMatter: async () => { throw Error('bad YAML'); } };
  await update();
  await cards().get('note0.md')._kgActions.pin();
  assert.equal(notices.length, 1);
  assert.match(notices[0], /note0/);
});

test('embedded .base views are unloaded with their card', async () => {
  const { h, view, cards, update } = liveView(3);
  const loaded = new Set();
  view.addChild = child => { loaded.add(child); return child; };
  view.removeChild = child => { loaded.delete(child); };
  h.obsidian.Component = class {};
  h.obsidian.MarkdownRenderer = { render: async () => {} };
  view.data.data[1].file.extension = 'base';
  await update();
  assert.equal(loaded.size, 1);
  view.data.data[0].file.stat = { mtime: 9, size: 9 };
  await update();
  assert.equal(loaded.size, 1);
  view._unmountVirtualCard(cards().get('note1.md'));
  assert.equal(loaded.size, 0);
  view._renderVirtualWindow();
  assert.equal(loaded.size, 1);
  view._teardown();
  assert.equal(loaded.size, 0);
});

test('deleting a card asks first, then follows the Obsidian trash setting', async () => {
  const { h, view, cards, update } = liveView(3);
  const trashed = [], modals = [];
  view.app.fileManager = { trashFile: async file => { trashed.push(file.path); return true; } };
  h.obsidian.Modal.prototype.open = function () { modals.push(this); };
  await update();
  await cards().get('note1.md')._kgActions.delete();
  assert.equal(modals.length, 1);
  assert.match(modals[0].message, /note1\.md/);
  assert.deepEqual(trashed, []);
  await modals[0].onConfirm();
  assert.deepEqual(trashed, ['note1.md']);
});

test('phones have their own popup setting, off by default', async () => {
  const { h, view, cards, update } = liveView(3);
  h.plugin.loadData = async () => ({ openInPopup: true });
  await h.plugin.loadSettings();
  await update();
  let popups = 0, tabs = 0;
  h.obsidian.Modal.prototype.scope = {};
  h.obsidian.Modal.prototype.open = function () { popups++; };
  view.app.workspace.getLeaf = () => ({ openFile() { tabs++; } });
  const click = () => cards().get('note1.md').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  click();
  assert.deepEqual([popups, tabs], [1, 0]);
  h.obsidian.Platform.isPhone = true;
  click();
  assert.deepEqual([popups, tabs], [1, 1]);
  h.plugin.settings.openInPopupOnPhone = true;
  click();
  assert.deepEqual([popups, tabs], [2, 1]);
});

function popupModal(app) {
  const h = harness();
  class Scope {
    keys = [];
    register(modifiers, key, func) { this.keys.push({ id: [...modifiers].sort().join() + key, func }); }
    handleKey(event) {
      const own = this.keys.find(k => k.id === event.id);
      return own ? own.func(event) : this.parent?.handleKey(event);
    }
  }
  h.obsidian.Modal.prototype.scope = new Scope();
  const modal = new h.KeepEditModal(app, {}, {});
  modal.app = app;
  modal._obsidian = h.obsidian;
  return { modal, Scope, document: h.window.document };
}

test('popup hotkeys run note commands, not commands for the tabs behind', () => {
  const ran = [], done = new Set(['editor:b', 'x:custom']);
  const list = [
    { id: 'editor:a', editorCallback() {} }, { id: 'editor:b' }, { id: 'x:custom', editorCheckCallback() {} },
    { id: 'workspace:close' }, { id: 'editor:save-file' },
  ];
  const keys = { 'editor:a': 'L', 'editor:b': 'l', 'x:custom': 'M', 'workspace:close': 'W', 'editor:save-file': 'S' };
  const { modal } = popupModal({
    commands: { commands: Object.fromEntries(list.map(c => [c.id, c])), executeCommandById: id => { ran.push(id); return done.has(id); } },
    hotkeyManager: { getHotkeys: id => id === 'x:custom' ? [{ modifiers: ['Mod', 'Alt'], key: 'k' }] : undefined, getDefaultHotkeys: id => [{ modifiers: ['Mod'], key: keys[id] }] },
  });
  modal._registerHotkeys();
  const press = (id, repeat) => modal.scope.handleKey({ id, repeat });
  assert.equal(press('ModL'), false);
  assert.deepEqual(ran, ['editor:a', 'editor:b']);
  assert.equal(press('ModL', true), undefined);
  assert.equal(press('Alt,Modk'), false);
  for (const id of ['ModM', 'ModW', 'ModS']) assert.equal(press(id), undefined);
  assert.deepEqual(ran, ['editor:a', 'editor:b', 'x:custom']);
});

test('popup keys go to an open find bar first, without reaching the tabs behind', () => {
  const { modal, Scope } = popupModal({});
  const ran = [], find = new Scope(), view = { scope: find };
  find.parent = { handleKey: () => ran.push('behind') };
  find.register([], 'Escape', () => { ran.push('close find'); view.scope = null; });
  modal.scope.register([], 'Escape', () => { ran.push('close popup'); });
  modal.leaf = { view };
  modal.scope.handleKey({ id: 'ModW' });
  assert.equal(modal.scope.handleKey({ id: 'Escape' }), false);
  modal.scope.handleKey({ id: 'Escape' });
  assert.deepEqual(ran, ['close find', 'close popup']);
});

test('the popup works without the internals that commands need', () => {
  const { modal } = popupModal({ workspace: {} });
  modal._registerHotkeys();
  modal._setActiveEditor();
  assert.deepEqual(modal.app.workspace, {});
});

test('the native editing toolbar stays while the popup is on top, and only then', () => {
  const sent = [], proto = {
    send(message) { sent.push(message); },
    getToolbar: hidden => ({ hidden }), getAndroidEditingToolbar: hidden => hidden ? null : { items: [1] },
  };
  const nativeChrome = Object.create(proto);
  const { modal, document } = popupModal({ nativeChrome });
  const container = className => Object.assign(document.createElement('div'), { className });
  modal.containerEl = container('modal-container');
  document.body.append(modal.containerEl);
  modal._keepNativeToolbar();
  const android = { bars: { editing: null, header: {}, dim: [0], interactive: false, toolbar: { hidden: true } } };
  nativeChrome.send(android);
  assert.deepEqual({ ...sent.pop().bars }, { editing: { items: [1] }, header: null, dim: null, interactive: true, toolbar: { hidden: true } });
  nativeChrome.send({ groups: [], toolbar: { hidden: true } });
  assert.equal(sent.pop().toolbar.hidden, false);

  const palette = container('modal-container');
  document.body.append(palette);
  nativeChrome.send(android);
  assert.equal(sent.pop(), android);
  palette.className += ' is-closing';
  nativeChrome.send(android);
  assert.notEqual(sent.pop(), android);

  // A popup opened from this one takes over, and gives the toolbar back when it closes.
  const inner = popupModal({ nativeChrome }).modal;
  inner.containerEl = container('modal-container');
  document.body.append(inner.containerEl);
  inner._isOnTop = () => document.body.lastElementChild === inner.containerEl;
  inner._keepNativeToolbar();
  nativeChrome.send(android);
  assert.equal(sent.pop().bars.interactive, true);
  inner._restores[0]();
  inner.containerEl.remove();
  nativeChrome.send(android);
  assert.equal(sent.pop().bars.interactive, true);

  modal._restores[0]();
  assert.equal(Object.hasOwn(nativeChrome, 'send'), false);
});

test('scrolling in the popup does not move the navigation of the tab behind', () => {
  const scrolled = [], mobileNavbar = { onScroll(el) { scrolled.push(el); } }, { onScroll } = mobileNavbar;
  const { modal, document } = popupModal({ mobileNavbar });
  modal.contentEl = document.createElement('div');
  const inside = modal.contentEl.appendChild(document.createElement('div')), outside = document.createElement('div');
  modal._keepNavigationStill();
  mobileNavbar.onScroll(inside);
  mobileNavbar.onScroll(outside);
  assert.deepEqual(scrolled, [outside]);
  modal._restores[0]();
  assert.equal(mobileNavbar.onScroll, onScroll);
});

test('a card inside a .base preview is left to the view in there', async () => {
  const { h, cards, update } = liveView(3);
  await update();
  const container = cards().get('note1.md').appendChild(h.window.document.createElement('div'));
  container.className = 'kg-container';
  const nested = container.appendChild(h.window.document.createElement('div'));
  nested.className = 'kg-card';
  let handled = 0;
  nested._kgHandlers = { click() { handled++; } };
  nested.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(handled, 0);
});

test('"+" opens the new note in a popup only when the base is in a popup', async () => {
  const h = harness(), popups = [], tabs = [], file = {};
  h.obsidian.Modal.prototype.scope = {};
  h.obsidian.Modal.prototype.open = function () { popups.push(this.openState.eState.rename); };
  const app = { workspace: { getLeaf: () => ({ openFile: f => tabs.push(f) }) } };
  const menu = {
    app, containerEl: h.window.document.createElement('div'), isPhone: true, closed: 0,
    async open() {
      if (this.isPhone) this.app.workspace.getLeaf('tab').openFile(file, { eState: { rename: 'all' } });
      else this.newlyCreatedFile = file;
    },
    close() { this.closed++; this.newlyCreatedFile = null; },
  };
  h.openNewItemsInPopup(app, {}, { newItemMenu: menu });
  h.openNewItemsInPopup(app, {}, { newItemMenu: menu });
  await menu.open();
  assert.deepEqual([popups.length, tabs.length], [0, 1]);
  const popup = h.window.document.createElement('div');
  popup.className = 'kg-edit-modal';
  popup.append(menu.containerEl);
  await menu.open();
  assert.deepEqual([popups, tabs.length], [['all'], 1]);
  menu.isPhone = false;
  await menu.open();
  assert.deepEqual([popups.length, menu.closed], [2, 1]);
  menu.containerEl.remove();
  await menu.open();
  assert.deepEqual([popups.length, menu.closed], [2, 1]);
});

test('the toolbar finds the title being edited in the popup', () => {
  const mobileToolbar = { getNoteHeaderField: () => null, getNoteTitleView: () => null };
  const { modal, document } = popupModal({ mobileToolbar, nativeChrome: { isShown: () => true } });
  const View = modal._obsidian.MarkdownView = class {}, view = new View();
  view.inlineTitleEl = document.createElement('input');
  document.body.append(view.inlineTitleEl);
  modal.leaf = { view };
  modal._isOnTop = () => true;
  modal._showToolbarForHeader();
  assert.equal(mobileToolbar.getNoteHeaderField(), null);
  view.inlineTitleEl.focus();
  assert.equal(mobileToolbar.getNoteHeaderField(), view.inlineTitleEl);
  assert.equal(mobileToolbar.getNoteTitleView(), view);
  for (const restore of modal._restores) restore();
  assert.equal(mobileToolbar.getNoteTitleView(), null);
});
