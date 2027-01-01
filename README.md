# Rapidplay

Rapidplay lets you slow down or speed up video and audio in Chrome, from 0.25× to 5×. Set a speed for one tab, one site, or all tabs. For example, you can watch a lecture at 1.5× while music in another tab plays at normal speed.

[Try the interactive demo](https://zeprius.github.io/Rapidplay/) without installing the extension. Reloading the demo resets your changes.

## Install

You'll need Google Chrome 128 or later on a desktop computer.

<!-- STORE-PENDING: once approved, replace the next line with: [Get Rapidplay from the Chrome Web Store](https://chromewebstore.google.com/detail/hffdaakbdgbjejjfkhpkhiffhpeagipn) or install it from source using the steps below. -->
Rapidplay is being reviewed for the Chrome Web Store and should be available soon. Until then, install it from source using the steps below.

**After installing or updating Rapidplay**, reload any tabs that were already open so the toolbar button and keyboard shortcut work there.

### Alternative: install from source

1. Download this repository as a ZIP (**Code → Download ZIP**) and unzip it, or clone it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the `extension` folder.
4. Reload any open tabs where you want to use Rapidplay.

## Change playback speed

1. Click the Rapidplay toolbar button or press **Alt + X** (**Option + X** on Mac). You can open the panel before playback starts.
2. Choose **All Tabs**, **This Tab**, or **This Site**.
3. Drag the slider, click a preset, or use a keyboard shortcut. With the panel open, press **Z** to slow down or **C** to speed up. By default, each press changes the speed by 0.25×.

### Where the speed applies

| Setting | What it changes |
| --- | --- |
| **All Tabs** | Sets the default speed for this browser session. Selecting it also clears the separate speeds for the current tab and site. |
| **This Tab** | Changes only the current tab, even if another tab is open to the same site. |
| **This Site** | Applies to tabs with the same hostname in the address bar, including supported media embedded from other sites. |

A tab's own speed takes priority over the site speed, which takes priority over the default. For example, set **This Site** to 1.5× for lectures, then choose **This Tab** and set it to 1× for a concert on the same site.

The default and site speeds last for the browser session. A tab keeps its own speed while selected in its window. Reloading the page normally clears that speed, as does spending 30 minutes away from that tab.

### Keyboard shortcuts

With the panel open, press **1** through **6** to use the default presets. For example, **2** restores normal speed and **4** selects 1.5×. In **Settings**, you can edit the presets, their shortcuts, and the step size for **Slower** and **Faster**. To change speed with the panel closed, assign separate **Slower** and **Faster** shortcuts there.

**Reset Hotkeys** clears the Slower and Faster shortcuts for both the open and closed panel. It leaves your presets, preset shortcuts, and panel shortcut intact.

Chrome handles **Alt + X** even when you're typing or Rapidplay is paused. To change it, click **Toggle Panel** in Settings or open `chrome://extensions/shortcuts`. Look for **Open or close the Rapidplay panel**. If another extension already uses the shortcut, Chrome may leave it blank.

- On Windows, Linux, and ChromeOS, include Ctrl or Alt, but not both. Shift is optional.
- On Mac, include Command, Control, or Option.

### Customize the panel

Open **Settings → Appearance** to adjust opacity and hue or choose a layout. Rapidplay starts with **Modern** and Settings collapsed. It remembers your layout and whether you left Settings open. To try one of the six experimental layouts, click it or use the arrow keys while the layout picker has focus. Changes apply across tabs. Each layout remembers its own hue, and all layouts share your speed settings, presets, shortcuts, and opacity.

- **Instrument** and **Paper** offer alternative layouts for the same controls.
- **Capsule** and **Porcelain** have − and + buttons that use your step size. Porcelain opens Settings beside the controls when there's room.
- **Shuttle** lets you click a mark to glide to that speed or drag for direct control.
- **Slip** has a striped slider and shows each preset’s shortcut on its button.

### Pause Rapidplay

Click the power button in Modern or the pause button in the other layouts. Rapidplay returns the media it controls to 1× across all tabs, then stops looking for media and changing playback speed. You can still open the panel to change settings or turn Rapidplay back on. Pausing leaves Chrome's website permissions in place.

## Where it works

Rapidplay controls standard HTML5 video and audio on HTTP and HTTPS pages, including supported embedded players. While it’s on, it holds the speed you set in Rapidplay, so a player’s own speed menu won’t change it. If a player keeps insisting on its own speed, Rapidplay leaves that player alone.

Rapidplay skips Spotify and its subdomains, Chrome's own pages, the Chrome Web Store, and local files. The panel and its shortcut are unavailable there.

## Data and permissions

Rapidplay needs website access to find and control media automatically. That's why Chrome may warn that it can read and change data on websites. Its only extension API permission is **storage**.

- **Saved on this device** — presets, playback shortcuts, step size, appearance, and whether Rapidplay is paused. Chrome manages the Toggle Panel shortcut separately.
- **Kept for the browser session** — speeds, where they apply, hostnames, tab and window IDs, tab activity times, and reload information.

The extension runs locally, makes no network requests, and uses no analytics or remote code. You don't need an account. See the [privacy policy](https://zeprius.github.io/Rapidplay/privacy/) for details.

## Testing in Chrome

Use Node.js 22.12 or later and an installed Google Chrome. From the repository root, run `npm ci --prefix design/tools` once, then `npm test --prefix design/tools`. Set the `CHROME` environment variable if Chrome is installed in a custom location.

The tests load the unpacked extension in a temporary profile and play local test media. Run `npm run test:regressions --prefix design/tools` for the shorter playback and settings suite. Headless tests send the same messages as the toolbar and shortcut. To verify Chrome’s own shortcut handling, load `extension/` unpacked, reload a regular web page, and try both the toolbar and Alt + X.

## Build a ZIP

Run `npm run package --prefix design/tools` from the repository root. The command packages the staged contents of `extension/` with `LICENSE` and `NOTICE` in `release/Rapidplay-<version>.zip`. Stage any changes to those files first.

## License

The [MIT License](LICENSE) covers the extension source code, its documentation and tests. Zeprius reserves all rights to the website, artwork, branding and other original materials. See [NOTICE](NOTICE) for details.

Bundled fonts use the [SIL Open Font License 1.1](extension/content/fonts/OFL.txt).

## Support

[Report a bug or ask for help](https://github.com/Zeprius/Rapidplay/issues).
