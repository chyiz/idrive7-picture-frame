# Picture Frame (`idrive7-picture-frame`)

A full-screen digital picture frame app for BMW iDrive 7. Set up your favorite family photos or album once, save Picture Frame to a BMW preset shortcut button (`1–8`), and bring your photos up full-screen on the iDrive display in one press.

## Features

- **Guided first-time setup:** Opens a welcome screen on first launch to add a photo or album from a USB drive or wirelessly over LocalSend. Once set up, launching Picture Frame—or pressing your assigned BMW shortcut button—goes straight to your photos.
- **USB drive & optional LocalSend import:**
  - Browse folders on a plugged-in USB drive with live photo previews, multi-select individual photos, or import an entire folder at once.
  - Receive photos wirelessly from your phone or computer using the optional **MGU LocalSend Service** (`v0.2.3+`) from `chyiz/mgu-apps` in MGU Store. If LocalSend is not installed or needs an update, Picture Frame notifies you and keeps USB import ready to use.
- **Private on-car photo library:** Imported photos are saved locally inside the app. Choose which photos to include in the slideshow, reorder your album, or remove photos at any time.
- **Interactive crop & positioning for the wide iDrive display:** Resize and position each photo individually so faces and subjects sit right where you want on the wide iDrive screen:
  - **Multi-touch:** Two-finger pinch to zoom and one-finger drag to position.
  - **On-screen controls:** Translucent zoom, pan, Fill Screen, Fit Whole Photo, Reset, and Save buttons.
  - **iDrive controller:** Turn the rotary knob to zoom, tilt in four directions to move, and press to save or choose a control.
- **Custom slideshow duration & startup order:**
  - Set slide duration (`Off / Manual`, `5s`, `10s`, `15s`, `30s`, `1 min`, `2 min`, `5 min`) and smooth fade or instant transitions.
  - Choose how your album starts and cycles: **Default Order**, **Random Start & Shuffle**, or **Random Start, Then Ordered**.
- **Full-screen Picture Frame mode:** Photos fill the entire iDrive interface edge-to-edge. Tap anywhere on the photo (or press the iDrive controller) to bring up the menu for Previous, Pause/Play, Next, Adjust View, Settings, or Exit.

## Supported Photo Formats

- JPEG (`.jpg`, `.jpeg`) — automatic portrait/landscape EXIF orientation support
- PNG (`.png`)
- BMP (`.bmp`)

## Requirements

- BMW iDrive 7 (`MGU`) head unit.
- Optional: **MGU LocalSend Service** (`mgu-localsend` `v0.2.3+`) installed from `chyiz/mgu-apps` in MGU Store for wireless photo receiving. USB import, framing, and full-screen slideshow work standalone without LocalSend.

## Build & Test

```sh
npm run gen:icons   # Regenerates app icon
npm run build       # Builds dist/picture_frame@<version>.tgz
npm test            # Runs unit, codec, LocalSend, GPU/touch, UI, and package tests
```

## License & Open-Source Credits

- **Picture Frame** — GNU General Public License v3.0 (`GPL-3.0-only`), see [LICENSE](LICENSE).
- [**mgu-kit**](https://github.com/chyiz/mgu-kit) / [**idrive7-apps**](https://github.com/cauliflowermossgrape/idrive7-apps) — MIT License.
- [**mgu-render client**](https://github.com/robertnisipeanu/mgu-store) — MIT License.
- [**MGU LocalSend**](https://github.com/chyiz/mgu-localsend) — GNU GPL v3.0.
- [**jpeg-js**](https://github.com/jpeg-js/jpeg-js) — BSD-3-Clause License.
- [**Inter Font**](https://rsms.me/inter/) — SIL Open Font License 1.1.
