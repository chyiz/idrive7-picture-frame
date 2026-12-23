<div align="center">

<img src="docs/images/icon.png" alt="Picture Frame icon" width="96" height="96" />

# Picture Frame for BMW iDrive 7

**Bring the people and moments that matter most into every drive — full-screen, distraction-free, and always one button away.**

![Target: BMW iDrive 7 | MGU](https://img.shields.io/badge/target-BMW%20iDrive%207%20%7C%20MGU-262626?style=flat-square)
![Input: Touch & iDrive Controller](https://img.shields.io/badge/input-Touch%20%26%20iDrive%20Controller-404040?style=flat-square)
![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-262626?style=flat-square)

</div>

<p align="center">
  <img src="docs/images/howto-shortcut-fullscreen.jpg" alt="Full-screen Picture Frame mode via BMW shortcut button" width="100%" />
</p>

> Picture Frame is an independent open-source app for BMW iDrive 7. BMW and iDrive are trademarks of BMW AG; this project is not affiliated with or endorsed by BMW AG.

---

### Loved Ones, One Button Away

Assign Picture Frame to any of your BMW's programmable memory buttons (**`1–8`**). One press transforms your central display into a pure, edge-to-edge gallery — no menus, no status bars, no visual clutter.

---

### Framed Around What Matters Most

Every photograph deserves to be seen at its best on your BMW's ultra-wide display. Zoom in, zoom out, and drag to focus on the exact face or detail you cherish — with the touchscreen or the iDrive Controller. Each photo remembers its own framing.

<p align="center">
  <img src="docs/images/howto-adjust-view.jpg" alt="Adjust View framing on BMW iDrive 7" width="100%" />
</p>

---

### Effortless Personal Gallery

Keep a private collection of your favorite memories right inside your vehicle. Import **JPG**, **PNG**, or **BMP** photos from any USB drive or straight from your phone, reorder your gallery, and tailor your slideshow timing and playback order.

<p align="center">
  <img src="docs/images/howto-photos.jpg" alt="Photos library on BMW iDrive 7" width="100%" />
</p>

---

### Send Wirelessly from Your Phone

With the optional [MGU LocalSend Service](https://github.com/chyiz/mgu-localsend), transfer new photos straight from your phone over car Wi-Fi or Wireless CarPlay — no cables, no cloud accounts, and no USB drive required.

<p align="center">
  <img src="docs/images/howto-localsend.jpg" alt="Wireless photo transfer via LocalSend" width="100%" />
</p>

---

### Invisible Until You Need It

In Picture Frame mode, nothing stands between you and your photographs. Tap anywhere on the screen when you want to step through your album, pause the slideshow, refine a crop, or return to settings — and tap again to let the interface disappear.

<p align="center">
  <img src="docs/images/howto-tap-overlay.jpg" alt="Floating playback controls on BMW iDrive 7" width="100%" />
</p>

---

## Installation

### Option A: Wireless via MGU Store (Recommended)

1. Make sure **[MGU Store](https://github.com/robertnisipeanu/mgu-store)** is installed on your BMW and your car has internet access (phone hotspot, Wi-Fi, or LTE uplink).
2. Open **MGU Store** on iDrive and go to **Settings → Add source**.
3. Enter `chyiz/mgu-apps` and select **Releases** as the channel.
4. Open the **Store** tab (or tap **Settings → Check now**), select **Picture Frame**, and tap **Install**.
5. *(Optional)* To send photos wirelessly from your phone without a USB drive, install **MGU LocalSend Service** (`mgu-localsend` `v0.2.3+`) from the same `chyiz/mgu-apps` source. Picture Frame works standalone with USB drives even without LocalSend.

### Option B: Offline USB Stick

1. Download the release files from [`chyiz/mgu-apps` Releases](https://github.com/chyiz/mgu-apps/releases):
   - `catalog.json` and `picture_frame.png` from the **`catalog`** release.
   - `picture_frame@<version>.tgz` from the latest **`picture_frame@*`** release.
2. Place those files onto a FAT32/exFAT USB stick inside `mgu-repo/mgu-apps/`.
3. Plug the USB stick into your BMW and install from **MGU Store → USB**.

---

## At a Glance

- **One-press full-screen launch** via any BMW programmable shortcut button (`1–8`) with zero on-screen UI.
- **Per-photo zoom & focus** via the touchscreen or the iDrive Controller.
- **Private on-car library** with USB drive and optional wireless LocalSend (`v0.2.3+`) import.
- **Flexible slideshow modes** — configurable timing, smooth fade or instant transitions, default order, random shuffle, or random start then ordered.
- **High-resolution support** for JPEG (with automatic EXIF orientation), PNG, and BMP photos.
- **On-demand & battery-friendly** — pauses automatically when the vehicle powers down and leaves no background processes running.

---

## Build & Test

```sh
npm run gen:icons   # Regenerates app icon
npm run build       # Builds dist/picture_frame@<version>.tgz
npm test            # Runs codec, viewport, album, LocalSend, GPU/touch, RHMI, and ES2017 package tests
```

## License & Open-Source Credits

- **Picture Frame** — GNU General Public License v3.0 (`GPL-3.0-only`), see [LICENSE](LICENSE).
- [**mgu-kit**](https://github.com/chyiz/mgu-kit) / [**idrive7-apps**](https://github.com/cauliflowermossgrape/idrive7-apps) — MIT License.
- [**mgu-render client**](https://github.com/robertnisipeanu/mgu-store) — MIT License.
- [**MGU LocalSend**](https://github.com/chyiz/mgu-localsend) — GNU GPL v3.0.
- [**jpeg-js**](https://github.com/jpeg-js/jpeg-js) — BSD-3-Clause License.
- [**Inter Font**](https://rsms.me/inter/) — SIL Open Font License 1.1.
