# Keep Bases View Requirements

## Purpose

Keep Bases View is an Obsidian plugin that adds a Google Keep-style card layout as a custom Bases view.

The plugin is optimized for large `.base` result sets by using a fixed-width virtual masonry layout, lightweight note previews, and offscreen card measurement before visible cards are mounted.

## Functional Requirements

- Register a custom Bases view named `Keep Bases View` with the `layout-dashboard` icon.
- Display `.base` query results as Google Keep-style masonry cards.
- Use configured card widths for desktop, tablet, and mobile, constrained to the available pane width.
- Optionally use a fixed number of equal-width columns on all devices, entered separately for portrait and landscape (whole numbers from 1 to 20, empty for the card width), calculating card width from the available width and gap. On desktop, the window shape decides the orientation. Use fewer columns when cards would be narrower than 80 px.
- Change the number of columns when the pane width changes, instead of stretching cards.
- Keep horizontal and vertical masonry gaps compact.
- Split notes with `keep_pinned: true` into a `Pinned` section when pinned notes are enabled.
- Display all other notes in an `Others` section when pinned notes exist.
- When the view is grouped, show one section per group instead of `Others`, labelled with the group property's display name and value (`None` without a value). Pinned notes stay in the `Pinned` section above the groups.
- Preserve the current tab's scroll position when opening a card and returning to the view. Do not save it when the note opens in another tab, because the view stays open.
- Reset scroll naturally when the view/tab itself is closed and opened fresh.
- Use the Bases-provided scroll element as the only vertical scroll container.
- Allow pinning and unpinning Markdown notes via `keep_pinned` frontmatter.
- Allow card color changes on Markdown notes via `keep_color` frontmatter.
- Offer the default, Google Keep, or a custom color palette. Palette and custom colors have a light and a dark mode color. Cards keep a color from another palette as long as it is defined.
- Allow deleting a file after confirmation, following Obsidian's "Deleted files" setting (system trash, the vault's `.trash` folder, or permanent deletion).
- Show a context menu with open in new tab, pin/unpin, color, and delete actions.
- Show desktop hover controls for pin, color, and delete actions.
- Without a hovering pointer (a desktop used by touch), hide the hover controls and only mark pinned cards.
- Show a notice when a note's properties cannot be changed, for example because they are not valid YAML.
- Open the color palette in the window that contains the view.
- Create desktop controls lazily on hover; show the pinned indicator immediately for pinned cards. Use the context menu for mobile actions.
- Open a clicked card in a popup editor by default, without opening other tabs. On phones, open it in the current tab by default, and keep the popup setting for phones separate from the one for other devices.
- Make the note in the popup Obsidian's active editor, so that editor commands, their hotkeys, find in note and the mobile editing toolbar act on it. Keep hotkeys for commands that act on tabs off while the popup is open. If Obsidian's internals change, the popup still opens and edits notes. While the on-screen keyboard is open, fit the popup above the keyboard and the toolbar, with the cursor in view. On phones, let the text reach the top and bottom edges of the popup, and do not let scrolling in it move the navigation of the tab behind. Notes created with the "+" of a base inside a popup open in a popup too, with the title selected.
- Open a clicked card in the current tab when the popup setting is disabled, or in a new tab, split, or window according to Obsidian's modifier keys.
- Trigger Obsidian hover previews for cards. By default they require the `Ctrl` / `Cmd` key.
- Display a configurable title property, falling back to the file basename/name.
- Display selected Bases properties, excluding duplicate title and file-name properties. Use their display names from the Base, and show links as their text.
- Display up to five tags from frontmatter and inline metadata when enabled. Skip empty tags, accept numbers, and split text at commas and spaces.
- If a part of a card cannot be rendered, leave out that part and keep the card.
- Display an optional cover image from a configured property.
- Support cover image `cover` and `contain` fit modes.
- Render Markdown and text body previews with a lightweight renderer only.
- Remove frontmatter and comments (`%%` and HTML) from body previews.
- Remove only paired formatting marks from preview text, so that `snake_case`, `C#` and `5 > 3` stay as written. Keep inline code unchanged.
- Limit body preview length and preview height.
- Extract at most the first 25 body lines and 1,000 characters; bound visible preview lines according to the configured preview height.
- Allow body image previews to be disabled independently of cover images.
- Represent common Markdown structures in lightweight previews where practical, including paragraphs, headings, bullet lines, task checkboxes (with any list marker and any status character), code blocks (backtick and tilde fences, also in list items), tables, callouts, and images.
- Optionally show checklists as Google Keep does: unchecked items stay on top, and checked items follow their list under `N Completed items`, below greyed copies of parents that stay on top. An item with an unchecked descendant stays on top. On phones, leave checked items out and end the list with `+ N ticked items`. Apply the preview line and character limits after this rearrangement, and leave lists in blockquotes and callouts as written.
- Add a bottom fade only when preview content is actually clipped or truncated.
- Hide body preview spacing when a file has no renderable body preview.
- Hide tag spacing when tags are disabled or absent.
- Optionally render embedded `.base` files as card previews.
- Use Obsidian's Markdown embed renderer for `.base` previews when enabled.
- Provide view options for title property, image property, image fit, desktop/tablet/mobile card widths, tags, pinned notes, `.base` previews, body images, card preview height, and `.base` preview height.
- Provide plugin settings for the specific `.base` path, popup behavior, popup width, Keep-style checklists, card move animation, column counts for portrait and landscape, performance logging, and card colors.
- Provide commands to fuzzy-open any `.base` file and to open a configured `.base` file.

## View Options and Plugin Settings

View options are stored per Bases view.

| Option | Default | UI range / values |
| --- | --- | --- |
| Card title property | File name fallback | Bases property |
| Cover image property | None | Bases property |
| Image fit | `cover` | `cover`, `contain` |
| Desktop card width | 240 px | 150–500 px |
| Tablet card width | 200 px | 100–500 px |
| Mobile card width | 150 px | 100–500 px |
| Show tags | Enabled | Toggle |
| Pin important notes to the top | Enabled | Toggle |
| Preview `.base` file contents | Enabled | Toggle |
| Preview images in cards | Enabled | Toggle |
| Card preview max height | 320 px | 120–800 px |
| `.base` embed fixed height | 150 px | 80–500 px |

Plugin settings apply across views: specific `.base` path (empty by default), open in popup (enabled; on phones a separate value, disabled), popup max width (800 px), Keep-style checklists (disabled), card move animation (enabled), columns in portrait and landscape (based on card width, or two on mobile if the former mobile even two-column layout was enabled), performance logging (disabled), and color palette (default).

## Virtual Masonry Requirements

- Use the virtual masonry renderer for all card grids, with absolutely positioned cards and an 8 px gap.
- Measure card heights in a hidden container before mounting them. Process up to 40 cards per asynchronous batch while the visible area waits, and up to 10 otherwise, across section boundaries, fetching and parsing each card independently.
- While the view is idle, keep measuring up to 300 cards below the mounted window, so that scrolling rarely waits. Idle measuring must not download images from the web.
- Give each mounted card its own reusable slot element. Do not add or remove direct children of the grid while scrolling: Obsidian's sibling selectors would make the browser recalculate the styles of every mounted card.
- Keep the mounted cards until the view has scrolled 120 px, and keep the scroll container composited (`will-change: scroll-position`) so that displays below 150% scaling do not repaint every card in each frame.
- Follow strict prefix order: within each section, only mount cards at or before the last consecutively measured item. Finish measuring all cards of a section before mounting any cards of the next one.
- For deep jumps and scroll restoration, measure the required prefix from the beginning rather than mounting cards at estimated positions.
- Hide content during scroll restoration until the required prefix is ready and the saved scroll position can be applied.
- Show a fixed, non-interactive `Measuring cards...` status while the visible area or restoration is waiting for measurement; keep the status outside the masonry layout.
- When only entries change (a note is edited, added, removed, pinned or reordered, or an image file changes), keep the cards whose signature is the same and replace only the others. Measure up to 40 changed cards first, for at most 300 ms, while the current cards stay on screen. The result must equal a full render. View options, plugin settings and CSS changes still render everything.
- Give each embedded `.base` preview its own component and unload it when its card leaves the page.
- Reuse section item objects during layout. Keep each item's measured height and image locks throughout the current render and layout epoch, even if its shared cache entry is evicted.
- Do not change an already mounted card's height, column, or Y coordinate because later cards finish measuring, images finish loading, or a failure TTL expires. Data/configuration changes and explicit resize reflows initiate a new layout as appropriate.
- Separate the mount range from the measurement range. Calculate mount overscan as `max(600, min(1200, round(2200 / sqrt(columnCount))))` px. Advance prefix measurement toward the viewport bottom plus 2,000 px when scrolling down, or 800 px when scrolling up.
- Maintain per-column arrays ordered by Y coordinate and use binary search to find cards intersecting the mount range. Cache section offsets during layout instead of reading them on every scroll frame.
- Reuse the measured DOM directly for cards entering the mount range. Discard unused measurement DOM instead of caching detached card elements.
- Use a fixed-height placeholder to measure `.base` previews; start Obsidian embed rendering after mounting. Do not wait for cover image loads or `.base` rendering to measure cards.
- If a card's body read or parse fails, measure a no-body-preview fallback and continue the prefix. Keep this fallback only in the current render, allowing a later update to retry.
- After asynchronous reads or image probes, discard results if the render token or layout epoch changed.
- Recalculate layout when actual card width, pane width, relevant configuration, CSS generation, or result data changes.
- With a fixed column count, resizing changes every card width. While resizing continues, only stretch cards horizontally and keep their heights and columns; remeasure once after 150 ms without a width change, and not while a pointer button is held, so pauses during a sidebar drag do not remeasure. Lay out at once when the orientation or the number of columns changes.
- Keep mobile bottom padding large enough that floating Obsidian controls do not hide the last cards.

## Image Requirements

- Keep cover frames stable with a 16:9 aspect ratio and a 180 px maximum height, supporting `cover` and `contain`. Retry cover resolution when metadata is not initially ready.
- Resolve body images from supported wiki and Markdown image lines, including local Vault files and external HTTP(S) URLs. Accept URL-encoded paths, paths in angle brackets, and titles. Show text that follows an image on the same line.
- Resolve image dimensions before measuring cards. Share both in-flight promises and completed probe results across views through the plugin.
- Limit image probes to eight concurrent loads. Start a 3,000 ms timeout when a probe acquires a slot; treat errors, invalid dimensions, and timeouts as failures.
- Reserve a successful body's image wrapper using its natural width/height ratio. Display the image at full available width with automatic height; do not substitute a 16:9 crop for body images. The overall body preview height limit still applies.
- Render failed or unresolved images as missing-image labels without an `img` element. Cache failures for 60 seconds and carry the earliest image failure expiry into the card layout cache.
- Freeze image success/failure decisions and height during the current display. Retry expired failures on a subsequent render/update or layout configuration change, rather than changing the card in place during scrolling.
- After workspace layout is ready, observe image `create`, `modify`, `delete`, and `rename` events. Invalidate image dimension results and schedule open views to render again, including when a previously missing image is added.

## Cache Requirements

| Cache | Capacity | Contents / key inputs |
| --- | --- | --- |
| Card layout | 10,000 entries | Height, clipping, parsed preview blocks, source, image locks, and failure expiry; keyed by entry signature and layout configuration |
| Raw preview text | 3,000 entries | Extracted Markdown and truncation; keyed by file path, mtime, size, line limit, character limit, and checklist mode |
| Image dimensions | 2,000 entries | Natural dimensions or failed status/expiry; keyed by resolved Vault path/mtime/size, external URL, or unresolved link |

- Apply least-recently-used eviction, refreshing access order on cache hits.
- Include file path/stat, frontmatter, inline tags, selected property values, title/cover values, and resolved embedded-file signatures in each entry signature.
- Include actual rendered card width, title/cover settings, fit mode, preview limits, visibility toggles, checklist mode, ordered displayed properties, CSS generation, device pixel ratio, and container font size in the layout configuration key.
- Validate cached body-image locks by re-resolving local links, including standard Markdown image links. Detect missing-to-resolved changes, deletion, and file stat changes.
- Invalidate expired card failures on the next render or relevant layout change. Do not persist read/parse failure fallbacks in the raw preview or card layout caches.

## Interaction and Performance Requirements

- Avoid rebuilding DOM when Bases sends unchanged data/configuration and no image lock or failure expiry requires retry.
- Use delegated card click, context-menu, and hover events on the content container. Clone cached action icon templates when creating controls.
- During scrolling, suppress hover previews and hover visual effects. Restore hover controls 120 ms after scrolling stops, using the last pointer coordinates and `elementFromPoint` even if the pointer does not move.
- Keep card clicks and context menus active during scrolling and immediately afterward. Do not disable pointer events on cards to suppress hover effects.
- Avoid nested scroll containers and full Markdown rendering for ordinary Markdown/text card previews.
- Batch DOM writes before height/clipping/image-wrapper reads, then commit item state and perform one layout update per measurement batch.
- Schedule scroll updates with animation frames. Avoid whole-result scans, layout-width reads, unchanged card-position writes, and per-card preview-queue sorting in the scroll window update.
- Observe the scroll container with `ResizeObserver`; do not observe content height changes. Schedule initial layout retry checks only when the initial width is not yet usable.
- Avoid permanent `will-change: transform` on virtual cards and avoid applying light-theme embed blend modes to every descendant.
- Keep runtime implementation self-contained in `main.js`, `manifest.json`, and `styles.css`; development test dependencies are not required by the installed plugin.

## Animation Requirements

- Animate card reflow after pane/sidebar resize when the card move animation setting is enabled.
- Use Web Animations API transforms between old and new logical positions, with 220 ms duration and `ease` easing.
- Animate only cards whose old or new bounds intersect the viewport.
- If a width change requires new measurement and replacement DOM, preserve the old position until the replacement is measured and mounted, and animate it only within the matching layout epoch.
- Cancel previous reflow animations when applying a new target position, avoiding animation stacking and mid-animation style reads.
- Disable conflicting CSS transitions during initial rendering. When animation is disabled, apply the new layout immediately.
- The removed non-virtual grid and its FLIP animation path are not part of the current implementation.

## Validation and Diagnostics

- Provide optional logs for first visible render, measurement batches, scroll restoration, virtual-window frame duration (including average/maximum), resize duration, layout pass count, mounted cards, and DOM element count.
- Cover prefix dependencies, isolated failures, warm restoration, stale epoch rejection, cache eviction, image probe sharing/concurrency/timeout/TTL, image invalidation, and scroll interactions with automated regression tests.
- Run `npm test`, `npm run check`, and `git diff --check` for implementation changes.
- Treat actual pixel stability, natural image appearance, and frame-time improvements as Obsidian runtime validation, separate from mocked-layout tests.
- See [performance validation](performance-validation.md) for automated coverage, diagnostic logs, and manual checks.
