# Keep Bases View

A custom [Bases](https://obsidian.md/help/bases) view plugin for Obsidian that displays `.base` results in a Google Keep-style card layout.

![Keep Bases View screenshot](https://github.com/user-attachments/assets/eb923fe2-584f-4f63-a0d5-799eb5ce2333)

## Getting Started

1. Enable the **Bases** core plugin in Obsidian.
2. Open a `.base` file.
3. Switch the view type to **Keep Bases View**.
4. Use the Bases view options menu to customize the cards.

## Features

| Feature | Description |
| --- | --- |
| **Keep-style cards** | Show Bases results as compact cards. |
| **Groups** | Show each group in a section of its own when **Group** is set in the Bases toolbar. |
| **Pinned notes** | Show notes with `keep_pinned: true` in a separate `Pinned` section. |
| **Card colors** | Color notes with `keep_color` frontmatter. |
| **Cover images** | Display a cover image from a configured property. |
| **Body previews** | Show note body previews with frontmatter removed. |
| **Tags** | Show up to five frontmatter and inline tags on each card. |
| **.base previews** | Preview `.base` files inside cards. |
| **Popup editor** | Open cards in a Google Keep-like popup editor. |
| **Scroll restore** | Return to the previous scroll position after opening a card. |
| **Context menu** | Open, pin, recolor, or delete cards from the card menu. |

## View Options

Configure these from the Bases view options menu:

- **Card title property** - Property to use as the card title. Defaults to the file name.
- **Cover image property** - Property containing the cover image path or link.
- **Image fit** - Crop to fill (`cover`) or show the full image (`contain`).
- **Card width - Desktop (px)** - Card width on desktop.
- **Card width - Tablet (px)** - Card width on tablet.
- **Card width - Mobile (px)** - Card width on phone/mobile layouts.
- **Show tags** - Toggle tag display on cards.
- **Pin important notes to the top** - Show pinned notes in a separate `Pinned` section.
- **Preview .base file contents** - Toggle inline `.base` previews.
- **Preview images in cards** - Toggle images in note body previews. Cover images are not affected.
- **Card preview max height (px)** - Maximum height of note body previews.
- **.base embed fixed height (px)** - Height for embedded `.base` previews.

## Plugin Settings

Open **Settings > Community Plugins > Keep Bases View**:

- **Specific .base file path** - Path used by the `Open specific .base file` command.
- **Open in popup** - Open cards in the popup editor. Enabled by default, except on phones, which have their own setting.
- **Popup max width (px)** - Maximum width of the edit popup. Default is `800`.
- **Keep-style checklists on cards** - Cards show a checklist's unchecked items first. Checked items follow under "N Completed items", below greyed copies of their unchecked parents; on phones they are left out. Disabled by default.
- **Card move animation** - Slide cards to their new positions when a window or sidebar resize changes the layout. Enabled by default.
- **Enable performance logging** - Log rendering, scrolling and resizing times to the developer console for troubleshooting.
- **Color palette** - Colors offered by **Change color**. Cards keep a color from another palette when you switch.
  - **Default** - The original colors, blended with your theme.
  - **Google Keep** - Google Keep's colors, for light and dark mode.
  - **Custom** - Your own list, starting from the Google Keep colors. Add or remove colors, and set each one's light and dark mode color with a color square, sliders for hue, saturation and brightness, or a color code (`#RRGGBB`). A color added without a name is called `Color 1`, `Color 2` and so on.
- **Columns in portrait** / **Columns in landscape** - Number of equal-width columns when the screen, or the window on desktop, is taller than wide or wider than tall. Enter a whole number from 1 to 20, which applies to all devices. Leave empty (default) to fit as many columns as the card width in the view options allows. Fewer columns are shown when cards would be narrower than 80px.

## Card Actions

Click a card to open it in the popup editor. With **Open in popup** disabled, it opens in the current tab instead. Hold `Ctrl` (`Cmd` on macOS) while clicking to open it in a new tab.

In the popup, editor commands, their hotkeys, the command palette and the mobile editing toolbar work as in a tab. Hotkeys that act on tabs, such as closing one, stay off while the popup is open.

To see Obsidian's page preview, hold `Ctrl` / `Cmd` while hovering over a card. This needs the **Page preview** core plugin.

Right-click a card on desktop, or long-press on mobile, to access:

| Action | Description |
| --- | --- |
| **Open in new tab** | Opens the note in a new Obsidian tab. |
| **Pin / Unpin** | Toggles `keep_pinned` frontmatter. Markdown files only. |
| **Change color** | Sets `keep_color` frontmatter. Markdown files only. |
| **Delete** | Deletes the file after confirmation, following the **Deleted files** setting in Obsidian (system trash, the vault's `.trash` folder, or permanent deletion). |

Desktop cards also show hover controls for pin, color, and delete when a mouse is used.

## Commands

- **Open a .base file** - Fuzzy search and open any `.base` file in the vault.
- **Open specific .base file** - Open the `.base` file configured in Plugin Settings.

## Development checks

Run `npm ci`, `npm test`, and `npm run check`. See [current requirements](docs/REQUIREMENTS.md) for the implemented behavior and [performance validation](docs/performance-validation.md) for automated coverage, diagnostic logs, and manual checks in Obsidian.
