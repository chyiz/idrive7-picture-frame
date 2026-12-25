'use strict';
/**
 * run_tests.js - Automated end-to-end test suite for Picture Frame (Node 8+ compatible).
 *
 * Covers:
 *   1. Image codec (PNG, BMP, EXIF orientation 1-8, downscale, bilinear viewport PNG)
 *   2. Resolution-independent viewport math (Fill/Fit, clamping, pan, 2-finger pinch anchor)
 *   3. Album storage (atomic album.json, cropped thumbnails, enable/disable, reorder, delete)
 *   4. USB photo browser (drive discovery, folder browse, extension filter, symlink safety)
 *   5. Slideshow order engine (ordered, shuffle with no boundary repeat, random_start_ordered)
 *   6. Optional LocalSend detector & receiver (not installed, upgrade required, v0.2.3+ ready)
 *   7. Full-screen GPU renderer & Crop Editor (multi-touch pinch/drag, HUD buttons, iDrive CCU)
 *   8. Full RHMI user journey (Welcome -> USB & LocalSend -> Reorder -> Crop -> Frame -> Re-launch)
 *   9. Built MGU Store .tgz verification + strict ES2017 Node 8.16.2 syntax gate
 */

var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var cp = require('child_process');
var EventEmitter = require('events');

var REPO_ROOT = path.resolve(__dirname, '..');
var APP_DIR = path.join(REPO_ROOT, 'apps', 'picture_frame');
var KIT_DIR = process.env.MGU_KIT_DIR
    ? path.resolve(REPO_ROOT, process.env.MGU_KIT_DIR)
    : path.join(REPO_ROOT, 'vendor', 'mgu-kit');

var viewport = require(path.join(APP_DIR, 'viewport'));
var codec = require(path.join(APP_DIR, 'image_codec'));
var albumMod = require(path.join(APP_DIR, 'album_store'));
var usbMod = require(path.join(APP_DIR, 'usb_import'));
var slideshowMod = require(path.join(APP_DIR, 'slideshow'));
var lsBridge = require(path.join(APP_DIR, 'localsend_bridge'));
var rendererMod = require(path.join(APP_DIR, 'frame_renderer'));
var uiMod = require(path.join(APP_DIR, 'ui_controller'));
var i18n = require(path.join(APP_DIR, 'i18n'));
var huMock = require(path.join(KIT_DIR, 'test', 'hu_mock'));
var es2017 = require(path.join(KIT_DIR, 'tools', 'check_es2017'));

var passed = 0;
var failed = 0;
var queue = [];

function test(name, fn) {
    queue.push({ name: name, fn: fn });
}

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(p) {
    if (!fs.existsSync(p)) return;
    var st = fs.lstatSync(p);
    if (st.isDirectory()) {
        fs.readdirSync(p).forEach(function (f) { rmrf(path.join(p, f)); });
        fs.rmdirSync(p);
    } else {
        fs.unlinkSync(p);
    }
}

/* ---------------- Synthetic Test Images ---------------- */

function makeTestPng(w, h, colorFn) {
    var rgba = Buffer.alloc(w * h * 4);
    for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
            var c = colorFn ? colorFn(x, y, w, h) : [200, 100, 50, 255];
            var o = (y * w + x) * 4;
            rgba[o] = c[0];
            rgba[o + 1] = c[1];
            rgba[o + 2] = c[2];
            rgba[o + 3] = c[3] !== undefined ? c[3] : 255;
        }
    }
    return codec.encodePngRgb(w, h, rgba, { level: 1 });
}

function makeTestBmp(w, h, r, g, b, topDown) {
    var rowStride = Math.ceil((w * 3) / 4) * 4;
    var imgSize = rowStride * h;
    var buf = Buffer.alloc(54 + imgSize);
    buf[0] = 0x42; buf[1] = 0x4d;
    buf.writeUInt32LE(54 + imgSize, 2);
    buf.writeUInt32LE(54, 10);
    buf.writeUInt32LE(40, 14);
    buf.writeInt32LE(w, 18);
    buf.writeInt32LE(topDown ? -h : h, 22);
    buf.writeUInt16LE(1, 26);
    buf.writeUInt16LE(24, 28);
    buf.writeUInt32LE(0, 30);
    buf.writeUInt32LE(imgSize, 34);
    for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
            var off = 54 + y * rowStride + x * 3;
            buf[off] = b;
            buf[off + 1] = g;
            buf[off + 2] = r;
        }
    }
    return buf;
}

function makeExifJpegHeader(w, h, orientation, littleEndian) {
    // Minimal JPEG with APP1 Exif + SOF0 marker for header inspection & orientation parsing tests
    var le = littleEndian !== false;
    var tiff = Buffer.alloc(26);
    if (le) {
        tiff.write('II', 0, 'ascii');
        tiff.writeUInt16LE(42, 2);
        tiff.writeUInt32LE(8, 4);
        tiff.writeUInt16LE(1, 8);      // 1 IFD entry
        tiff.writeUInt16LE(0x0112, 10); // Orientation tag
        tiff.writeUInt16LE(3, 12);      // SHORT
        tiff.writeUInt32LE(1, 14);      // count 1
        tiff.writeUInt16LE(orientation, 18);
    } else {
        tiff.write('MM', 0, 'ascii');
        tiff.writeUInt16BE(42, 2);
        tiff.writeUInt32BE(8, 4);
        tiff.writeUInt16BE(1, 8);
        tiff.writeUInt16BE(0x0112, 10);
        tiff.writeUInt16BE(3, 12);
        tiff.writeUInt32BE(1, 14);
        tiff.writeUInt16BE(orientation, 18);
    }
    var app1Payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
    var app1Head = Buffer.alloc(4);
    app1Head[0] = 0xff; app1Head[1] = 0xe1;
    app1Head.writeUInt16BE(app1Payload.length + 2, 2);

    var sof0 = Buffer.alloc(13);
    sof0[0] = 0xff; sof0[1] = 0xc0;
    sof0.writeUInt16BE(11, 2);
    sof0[4] = 8;
    sof0.writeUInt16BE(h, 5);
    sof0.writeUInt16BE(w, 7);
    sof0[9] = 1;

    return Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        app1Head, app1Payload,
        sof0,
        Buffer.from([0xff, 0xd9])
    ]);
}

/* ---------------- Mock Socket & RenderClient Helpers ---------------- */

function makeFakeLocalSendConnect(handler) {
    return function () {
        var sock = new EventEmitter();
        sock._alreadyConnected = true;
        sock.setEncoding = function () {};
        sock.destroy = function () {
            setImmediate(function () { sock.emit('close'); });
        };
        sock.write = function (line) {
            var req = JSON.parse(String(line).trim());
            var reply = handler(req, sock);
            if (reply) {
                reply.rid = req.rid;
                reply.type = 'reply';
                setImmediate(function () {
                    sock.emit('data', JSON.stringify(reply) + '\n');
                });
            }
        };
        return sock;
    };
}

function createFakeRenderClientClass(capsOverrides) {
    var instances = [];
    function FakeRenderClient(appId, log, opts) {
        EventEmitter.call(this);
        this.appId = appId;
        this.opts = opts || {};
        this.ready = false;
        this.native = false;
        this.visible = false;
        this.wantMode = 'layer';
        this.claims = [];
        this.grabbing = false;
        this.wantFingers = false;
        this.placement = null;
        this.pixmaps = {};
        this.atlases = {};
        this.frames = [];
        this.aliveCalls = 0;
        instances.push(this);
    }
    FakeRenderClient.prototype = Object.create(EventEmitter.prototype);
    FakeRenderClient.prototype.connect = function () {
        var self = this;
        var info = Object.assign({
            version: 1,
            modes: ['layer', 'embed'],
            embedBox: { x: 104, y: 88, w: 1796, h: 632 },
            appArea: { x: 0, y: 0, w: 1920, h: 720 },
            pixmapSide: 2048,
            refreshMhz: 60000,
            touch: true,
            controller: true,
            frontGate: true,
            pixmap: true,
            video: true,
            fingers: true,
            controllerHold: true
        }, capsOverrides || {});
        setImmediate(function () {
            self.ready = true;
            self.native = true;
            self.info = info;
            self.emit('ready', { w: 1920, h: 720 }, info);
        });
        return this;
    };
    FakeRenderClient.prototype.mode = function (m) { this.wantMode = m; return m; };
    FakeRenderClient.prototype.place = function (pl) { this.placement = Object.assign({}, pl); };
    FakeRenderClient.prototype.fps = function () {};
    FakeRenderClient.prototype.show = function (on) { this.visible = !!on; };
    FakeRenderClient.prototype.claim = function (rects) { this.claims = rects ? rects.slice() : []; };
    FakeRenderClient.prototype.fingers = function (on) { this.wantFingers = !!on; };
    FakeRenderClient.prototype.grab = function (on) { this.grabbing = !!on; };
    FakeRenderClient.prototype.alive = function () { this.aliveCalls++; };
    FakeRenderClient.prototype.pixmap = function (id, w, h, fmt, filt) {
        this.pixmaps[id] = { w: w, h: h, fmt: fmt, filt: filt, strips: 0 };
    };
    FakeRenderClient.prototype.pixels = function (id, rects) {
        if (this.pixmaps[id]) this.pixmaps[id].strips += rects.length;
        return true;
    };
    FakeRenderClient.prototype.dropPixmap = function (id) { delete this.pixmaps[id]; };
    FakeRenderClient.prototype.uploadAtlas = function (id, w, h) { this.atlases[id] = { w: w, h: h }; return true; };
    FakeRenderClient.prototype.frameWords = function (u32) {
        this.frames.push(new Uint32Array(u32));
        return true;
    };
    FakeRenderClient.prototype.close = function () {
        this.ready = false;
        this.visible = false;
    };
    FakeRenderClient.instances = instances;
    return FakeRenderClient;
}

/* ---------------- 1. Image Codec & EXIF Tests ---------------- */

test('codec decodes PNG, BMP (bottom-up & top-down), and renders cropped 8:3 PNG', function () {
    var pngBuf = makeTestPng(400, 300, function (x, y) {
        return [x < 200 ? 240 : 20, y < 150 ? 220 : 40, 128, 255];
    });
    var info = codec.inspectImage(pngBuf);
    assert.strictEqual(info.kind, 'png');
    assert.strictEqual(info.width, 400);
    assert.strictEqual(info.height, 300);

    var dec = codec.decodePhotoBuffer(pngBuf, { maxSide: 200 });
    assert.strictEqual(dec.w, 200);
    assert.strictEqual(dec.h, 150);
    assert.strictEqual(dec.origW, 400);
    assert.strictEqual(dec.origH, 300);
    // Top-left quadrant should be reddish-yellow
    assert(dec.rgba[0] > 200 && dec.rgba[1] > 180, 'expected red/green top-left');

    var bmpBottom = makeTestBmp(80, 60, 12, 200, 90, false);
    var decB1 = codec.decodePhotoBuffer(bmpBottom);
    assert.strictEqual(decB1.kind, 'bmp');
    assert.strictEqual(decB1.w, 80);
    assert.strictEqual(decB1.rgba[0], 12);
    assert.strictEqual(decB1.rgba[1], 200);
    assert.strictEqual(decB1.rgba[2], 90);

    var bmpTop = makeTestBmp(64, 48, 250, 30, 10, true);
    var decB2 = codec.decodePhotoBuffer(bmpTop);
    assert.strictEqual(decB2.w, 64);
    assert.strictEqual(decB2.h, 48);
    assert.strictEqual(decB2.rgba[0], 250);

    var outPng = codec.renderViewportPng(dec, { zoom: 1.0, cx: 0.5, cy: 0.5 }, 160, 60);
    var outInfo = codec.inspectImage(outPng);
    assert.strictEqual(outInfo.kind, 'png');
    assert.strictEqual(outInfo.width, 160);
    assert.strictEqual(outInfo.height, 60);
});

test('codec parses EXIF Orientation (LE & BE) and rotates pixels accurately', function () {
    var le6 = makeExifJpegHeader(4032, 3024, 6, true);
    var info6 = codec.inspectImage(le6);
    assert.strictEqual(info6.orientation, 6);
    assert.strictEqual(info6.width, 3024);
    assert.strictEqual(info6.height, 4032);

    var be8 = makeExifJpegHeader(4000, 3000, 8, false);
    var info8 = codec.inspectImage(be8);
    assert.strictEqual(info8.orientation, 8);
    assert.strictEqual(info8.width, 3000);
    assert.strictEqual(info8.height, 4000);

    // 2x1 RGBA: pixel (0,0) = Red, pixel (1,0) = Blue
    var px = Buffer.from([255, 0, 0, 255, 0, 0, 255, 255]);
    // Rotate 90 CW (orientation 6): 2x1 -> 1x2, top (0,0)=Red, bottom (0,1)=Blue
    var r6 = codec.applyOrientation(px, 2, 1, 6);
    assert.strictEqual(r6.w, 1);
    assert.strictEqual(r6.h, 2);
    assert.strictEqual(r6.rgba[0], 255); // (0,0) Red
    assert.strictEqual(r6.rgba[6], 255); // (0,1) Blue

    // Rotate 180 (orientation 3): 2x1 -> 2x1, left=Blue, right=Red
    var r3 = codec.applyOrientation(px, 2, 1, 3);
    assert.strictEqual(r3.rgba[2], 255);
    assert.strictEqual(r3.rgba[4], 255);
});

test('codec decodes real baseline JPEG (full, scaled decodeScaled, and EXIF Orientation 6)', function () {
    // Valid 64x48 baseline JPEG: top-left=(230,40,60), bottom-right=(30,200,60)
    var jpgB64 =
        '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAQKADAAQAAAABAAAAMAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAMABAAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMABAQEBAQEBgQEBgkGBgYJDAkJCQkMDwwMDAwMDxIPDw8PDw8SEhISEhISEhUVFRUVFRkZGRkZHBwcHBwcHBwcHP/bAEMBBAUFBwcHDAcHDB0UEBQdHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHf/dAAQABP/aAAwDAQACEQMRAD8A4Wiiivkz+ugooooA8Hooor9EP43CiiigD//Q4Wivryivx7/Wb/pz/wCTf8A/d/8AXH/px/5N/wDanyHRX15RR/rN/wBOf/Jv+AH+uP8A04/8m/8AtT8y6K+vKK/RP9Zv+nP/AJN/wD+N/wDXH/px/wCTf/anyHRX15RR/rN/05/8m/4Af64/9OP/ACb/AO1P/9H6Cooor+aT7QKKKKAPB6KKK/RD+NwooooA/9k=';
    var jpg = Buffer.from(jpgB64, 'base64');

    var full = codec.decodePhotoBuffer(jpg, { maxSide: 1920 });
    assert.strictEqual(full.kind, 'jpeg');
    assert.strictEqual(full.w, 64);
    assert.strictEqual(full.h, 48);
    assert(full.rgba[0] > 190 && full.rgba[1] < 80, 'top-left pixel should be reddish');
    var brOff = (47 * 64 + 63) * 4;
    assert(full.rgba[brOff] < 80 && full.rgba[brOff + 1] > 160, 'bottom-right pixel should be greenish');

    var scaled = codec.decodePhotoBuffer(jpg, { maxSide: 32 });
    assert.strictEqual(scaled.w, 32);
    assert.strictEqual(scaled.h, 24);
    assert.strictEqual(scaled.origW, 64);
    assert.strictEqual(scaled.origH, 48);

    // Inject EXIF Orientation=6 (90 CW) right after SOI so 64x48 rotates to 48x64
    var exifHdr = makeExifJpegHeader(64, 48, 6, true);
    var app1 = exifHdr.slice(2, exifHdr.length - 15); // APP1 marker + length + Exif payload
    var rotatedJpg = Buffer.concat([jpg.slice(0, 2), app1, jpg.slice(2)]);
    var rot = codec.decodePhotoBuffer(rotatedJpg, { maxSide: 1920 });
    assert.strictEqual(rot.w, 48);
    assert.strictEqual(rot.h, 64);
    // Original top-left (reddish) rotates 90 CW to top-right (x=47, y=0)
    var trOff = 47 * 4;
    assert(rot.rgba[trOff] > 190 && rot.rgba[trOff + 1] < 80, 'rotated top-right should be reddish');
});

test('large 20+ MB high-res JPEG and 4K PNG import asynchronously via streaming decode and normalize to compact display-ready JPEG', function () {
    var dir = makeTempDir('pf-big-album-');
    var inboxDir = makeTempDir('pf-big-inbox-');
    function cleanup() { rmrf(dir); rmrf(inboxDir); }

    try {
        // Generate a real high-resolution 6000x4000 (24 MP) high-detail baseline JPEG (>20 MB)
        var W = 6000, H = 4000;
        var rgba = Buffer.allocUnsafe(W * H * 4);
        var state = 0x12345678;
        for (var y = 0; y < H; y++) {
            var rowOff = y * W * 4;
            for (var x = 0; x < W; x++) {
                state = (Math.imul(state, 1664525) + 1013904223) | 0;
                rgba[rowOff++] = ((x * 255 / W) ^ (state & 0x7f)) & 0xff;
                rgba[rowOff++] = ((y * 255 / H) ^ ((state >>> 8) & 0x7f)) & 0xff;
                rgba[rowOff++] = (((x + y) & 0xff) ^ ((state >>> 16) & 0x7f)) & 0xff;
                rgba[rowOff++] = 255;
            }
        }
        var bigJpg = codec.encodeJpegRgb(W, H, rgba, 98);
        rgba = null;
        assert(bigJpg.length > 18 * 1024 * 1024, 'expected >18 MB test JPEG, got ' + bigJpg.length);
        var bigJpgPath = path.join(inboxDir, 'camera_24mp.jpg');
        fs.writeFileSync(bigJpgPath, bigJpg);
        bigJpg = null;

        // Also generate a large 3200x2400 PNG
        var bigPng = makeTestPng(3200, 2400, function (x, y) {
            return [(x * 3) & 255, (y * 5) & 255, ((x ^ y) * 7) & 255, 255];
        });
        var bigPngPath = path.join(inboxDir, 'huge_4k.png');
        fs.writeFileSync(bigPngPath, bigPng);
        bigPng = null;

        var store = new albumMod.AlbumStore({ dataDir: dir });
        var ticks = 0;
        var tickTimer = setInterval(function () { ticks++; }, 5);

        return store.importFromFileAsync(bigJpgPath, {
            source: 'localsend',
            displayName: 'camera_24mp.jpg',
            deleteSource: true
        }).then(function (entry) {
            clearInterval(tickTimer);
            assert(ticks >= 1, 'streaming async JPEG decode should yield to event loop');
            assert.strictEqual(entry.width, 1920);
            assert.strictEqual(entry.height, 1280);
            assert.strictEqual(entry.origWidth, 6000);
            assert.strictEqual(entry.origHeight, 4000);
            assert(entry.fileBytes < 2 * 1024 * 1024, 'normalized stored JPEG should be <2 MB, got ' + entry.fileBytes);
            assert.strictEqual(fs.existsSync(bigJpgPath), false, 'source 20+ MB inbox file must be removed');
            assert(fs.existsSync(store.getPhotoPath(entry)), 'stored normalized JPEG missing');
            assert(fs.existsSync(store.getThumbPath(entry)), 'thumbnail missing');

            return store.importFromFileAsync(bigPngPath, {
                source: 'usb',
                displayName: 'huge_4k.png',
                deleteSource: false
            });
        }).then(function (pngEntry) {
            assert.strictEqual(pngEntry.width, 1920);
            assert.strictEqual(pngEntry.height, 1440);
            assert.strictEqual(pngEntry.origWidth, 3200);
            assert.strictEqual(pngEntry.origHeight, 2400);
            assert(pngEntry.fileBytes < 2 * 1024 * 1024, 'normalized PNG should store as compact JPEG');
            cleanup();
        }, function (err) {
            clearInterval(tickTimer);
            cleanup();
            throw err;
        });
    } catch (err) {
        cleanup();
        throw err;
    }
});

/* ---------------- 2. Viewport Math Tests ---------------- */

test('viewport computes Fill, Fit, clamping, panning, and anchored pinch-to-zoom', function () {
    // 4:3 photo (1600x1200) on 1920x720 wide screen
    var fill = viewport.computeDrawRect(viewport.makeFillView(1600, 1200, 1920, 720), 1600, 1200, 1920, 720);
    assert.strictEqual(Math.round(fill.w), 1920);
    assert.strictEqual(Math.round(fill.h), 1440);
    assert.strictEqual(Math.round(fill.x), 0);
    assert.strictEqual(Math.round(fill.y), -360);

    var fit = viewport.computeDrawRect(viewport.makeFitView(1600, 1200, 1920, 720), 1600, 1200, 1920, 720);
    assert.strictEqual(Math.round(fit.h), 720);
    assert.strictEqual(Math.round(fit.w), 960);
    assert.strictEqual(Math.round(fit.x), 480);
    assert.strictEqual(Math.round(fit.y), 0);
    assert.strictEqual(fit.isFit, true);

    // Panning up/down clamps at top and bottom edges (never leaves black gap in Fill mode)
    var pannedFarDown = viewport.applyPanDelta(fill, 0, 5000, 1600, 1200, 1920, 720);
    var rDown = viewport.computeDrawRect(pannedFarDown, 1600, 1200, 1920, 720);
    assert.strictEqual(Math.round(rDown.y), 0);

    var pannedFarUp = viewport.applyPanDelta(fill, 0, -5000, 1600, 1200, 1920, 720);
    var rUp = viewport.computeDrawRect(pannedFarUp, 1600, 1200, 1920, 720);
    assert.strictEqual(Math.round(rUp.y + rUp.h), 720);

    // Two-finger pinch zoom around anchor (1400, 500) keeps the image pixel under (1400, 500) locked
    var before = viewport.computeDrawRect({ zoom: 1.5, cx: 0.5, cy: 0.5 }, 1600, 1200, 1920, 720);
    var uBefore = (1400 - before.x) / before.w;
    var vBefore = (500 - before.y) / before.h;
    var zoomed = viewport.applyZoomAtPoint({ zoom: 1.5, cx: 0.5, cy: 0.5 }, 1.4, 1400, 500, 0, 0, 1600, 1200, 1920, 720);
    var after = viewport.computeDrawRect(zoomed, 1600, 1200, 1920, 720);
    var uAfter = (1400 - after.x) / after.w;
    var vAfter = (500 - after.y) / after.h;
    assert(Math.abs(uAfter - uBefore) < 0.002, 'pinch anchor U drifted: ' + uBefore + ' vs ' + uAfter);
    assert(Math.abs(vAfter - vBefore) < 0.002, 'pinch anchor V drifted: ' + vBefore + ' vs ' + vAfter);
});

/* ---------------- 3. Album Store & USB Browser Tests ---------------- */

test('album store imports, persists, reorders, toggles, saves viewpoint, and regenerates thumbnails', function () {
    var dir = makeTempDir('pf-album-');
    var usbDir = makeTempDir('pf-usb-');
    try {
        var driveDir = path.join(usbDir, 'USB_PHOTOS');
        var subDir = path.join(driveDir, 'Vacation');
        fs.mkdirSync(driveDir);
        fs.mkdirSync(subDir);
        fs.writeFileSync(path.join(driveDir, 'a.png'), makeTestPng(320, 240));
        fs.writeFileSync(path.join(subDir, 'b.bmp'), makeTestBmp(240, 320, 40, 120, 220, false));
        fs.writeFileSync(path.join(subDir, 'notes.txt'), 'ignore me');
        fs.writeFileSync(path.join(subDir, '.hidden.png'), makeTestPng(10, 10));

        var usb = new usbMod.UsbBrowser({ usbRoot: usbDir });
        var drives = usb.listDrives();
        assert.strictEqual(drives.length, 1);
        assert.strictEqual(drives[0].name, 'USB_PHOTOS');

        var rootEntries = usb.browse('USB_PHOTOS', '');
        assert.strictEqual(rootEntries.length, 2); // Vacation/ + a.png
        assert.strictEqual(rootEntries[0].isDir, true);
        assert.strictEqual(rootEntries[1].name, 'a.png');

        var vacEntries = usb.browse('USB_PHOTOS', 'Vacation');
        assert.strictEqual(vacEntries.length, 1); // only b.bmp; notes.txt and .hidden.png excluded
        assert.strictEqual(vacEntries[0].name, 'b.bmp');

        var store = new albumMod.AlbumStore({ dataDir: dir });
        assert.strictEqual(store.isSetupComplete(), false);

        var p1 = store.importFromFile(rootEntries[1].fullPath, { source: 'usb', displayName: 'a.png' });
        var p2 = store.importFromFile(vacEntries[0].fullPath, { source: 'usb', displayName: 'b.bmp' });
        assert.strictEqual(store.listPhotos().length, 2);
        assert(fs.existsSync(store.getThumbPath(p1)), 'thumb 1 missing');
        assert(fs.existsSync(store.getThumbPath(p2)), 'thumb 2 missing');

        // Reorder p2 to first
        store.movePhotoToFirst(p2.id);
        assert.strictEqual(store.listPhotos()[0].id, p2.id);

        // Save custom viewpoint & verify thumbnail updates
        var oldThumb = store.getThumbPath(p2);
        store.setPhotoView(p2.id, { zoom: 1.8, cx: 0.35, cy: 0.65 });
        var updatedP2 = store.getPhoto(p2.id);
        assert.strictEqual(updatedP2.view.zoom, 1.8);
        assert(store.getThumbPath(updatedP2) !== oldThumb, 'thumb rev should advance');
        assert(fs.existsSync(store.getThumbPath(updatedP2)), 'updated thumb should exist');

        // Toggle p1 hidden
        store.setPhotoEnabled(p1.id, false);
        assert.strictEqual(store.listEnabledPhotos().length, 1);
        store.setSetupComplete(true);
        assert.strictEqual(store.isSetupComplete(), true);

        // Reload from disk -> everything preserved
        var reloaded = new albumMod.AlbumStore({ dataDir: dir });
        assert.strictEqual(reloaded.isSetupComplete(), true);
        assert.strictEqual(reloaded.listPhotos().length, 2);
        assert.strictEqual(reloaded.listPhotos()[0].id, p2.id);
        assert.strictEqual(reloaded.getPhoto(p2.id).view.zoom, 1.8);
        assert.strictEqual(reloaded.getPhoto(p1.id).enabled, false);

        // Clear all resets setupComplete
        reloaded.clearAll();
        assert.strictEqual(reloaded.listPhotos().length, 0);
        assert.strictEqual(reloaded.isSetupComplete(), false);
    } finally {
        rmrf(dir);
        rmrf(usbDir);
    }
});

/* ---------------- 4. Slideshow Order Tests ---------------- */

test('slideshow supports ordered, shuffle (no boundary repeat), and random_start_ordered', function () {
    var photos = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }, { id: 'p4' }];

    // 1. Default ordered
    var s1 = new slideshowMod.SlideshowController();
    s1.resetForBoot(photos, 'ordered');
    var seq1 = [s1.current().id, s1.next().id, s1.next().id, s1.next().id, s1.next().id];
    assert.deepStrictEqual(seq1, ['p1', 'p2', 'p3', 'p4', 'p1']);
    assert.strictEqual(s1.prev().id, 'p4');

    // 2. Random start, then predetermined order (rng = 0.6 -> index 2 -> p3, p4, p1, p2)
    var s2 = new slideshowMod.SlideshowController({ rng: function () { return 0.6; } });
    s2.resetForBoot(photos, 'random_start_ordered');
    var seq2 = [s2.current().id, s2.next().id, s2.next().id, s2.next().id, s2.next().id];
    assert.deepStrictEqual(seq2, ['p3', 'p4', 'p1', 'p2', 'p3']);

    // 3. Random start & shuffle: visits every photo once per pass and never repeats across wrap
    var seed = 17;
    var detRng = function () {
        seed = (seed * 16807) % 2147483647;
        return (seed - 1) / 2147483646;
    };
    var s3 = new slideshowMod.SlideshowController({ rng: detRng });
    s3.resetForBoot(photos, 'shuffle');
    var pass1 = [s3.current().id, s3.next().id, s3.next().id, s3.next().id];
    assert.deepStrictEqual(pass1.slice().sort(), ['p1', 'p2', 'p3', 'p4']);
    var firstOfPass2 = s3.next().id;
    assert.notStrictEqual(firstOfPass2, pass1[3], 'shuffle must not repeat last photo across cycle wrap');
});

/* ---------------- 5. Optional LocalSend Version Check & Receive Tests ---------------- */

test('probeLocalSend distinguishes not_installed, upgrade_required, and ready (v0.2.3+)', function () {
    // Case A: Socket missing -> not_installed
    return lsBridge.probeLocalSend({ socketPath: '/nonexistent/path/localsend.sock' }).then(function (rA) {
        assert.strictEqual(rA.status, 'not_installed');
        assert.strictEqual(rA.available, false);
        assert(rA.message.indexOf('chyiz/mgu-apps') >= 0, 'should direct user to chyiz/mgu-apps');

        // Case B: Old mgu-localsend (v0.2.0, no receiveOwner) -> upgrade_required
        var oldConnect = makeFakeLocalSendConnect(function (req) {
            if (req.op === 'ping') {
                return { ok: true, version: '0.2.0', state: { version: '0.2.0', alias: 'BMW' } };
            }
            return { ok: true };
        });
        return lsBridge.probeLocalSend({ connectFn: oldConnect });
    }).then(function (rB) {
        assert.strictEqual(rB.status, 'upgrade_required');
        assert.strictEqual(rB.available, false);
        assert(rB.message.indexOf('0.2.3') >= 0, 'should mention required version 0.2.3');
        assert(rB.message.indexOf('chyiz/mgu-apps') >= 0, 'should mention chyiz/mgu-apps');

        // Case C: Released mgu-localsend@0.2.3 (DaemonVersion "0.2.2" + receiveOwner field) -> ready
        var readyConnect = makeFakeLocalSendConnect(function (req) {
            if (req.op === 'ping') {
                return {
                    ok: true,
                    version: '0.2.2',
                    state: { version: '0.2.2', receiveOwner: 'none', alias: 'M340i' }
                };
            }
            return { ok: true };
        });
        return lsBridge.probeLocalSend({ connectFn: readyConnect });
    }).then(function (rC) {
        assert.strictEqual(rC.status, 'ready');
        assert.strictEqual(rC.available, true);
    });
});

test('LocalSendPhotoReceiver opens scoped per-app receive lease and handles incoming transfer', function () {
    var seenOps = [];
    var activeSock = null;
    var fakeConnect = makeFakeLocalSendConnect(function (req, sock) {
        activeSock = sock;
        seenOps.push(req);
        if (req.op === 'state') {
            return { ok: true, state: { alias: 'Silver BMW', receiving: false, receiveOwner: 'none' } };
        }
        if (req.op === 'start_receive') {
            return {
                ok: true,
                state: { alias: 'Silver BMW', receiving: true, receiveOwner: 'self', remainingSec: 300 }
            };
        }
        if (req.op === 'respond_incoming') {
            return {
                ok: true,
                state: { alias: 'Silver BMW', receiving: true, receiveOwner: 'self', remainingSec: 295 }
            };
        }
        if (req.op === 'stop_receive') {
            return { ok: true, state: { alias: 'Silver BMW', receiving: false, receiveOwner: 'none' } };
        }
        return { ok: true };
    });

    var rec = new lsBridge.LocalSendPhotoReceiver({ connectFn: fakeConnect });
    var doneEv = null;
    rec.on('transfer_done', function (ev) { doneEv = ev; });

    return rec.startReceiving(300).then(function () {
        var sr = seenOps.find(function (r) { return r.op === 'start_receive'; });
        assert(sr, 'start_receive not sent');
        assert.strictEqual(sr.destSubdir, 'inbox');
        assert.strictEqual(sr.appName, 'Picture Frame');
        assert(Array.isArray(sr.acceptExtensions) && sr.acceptExtensions.indexOf('.jpg') >= 0);

        return rec.respondIncoming('tr_1', true);
    }).then(function () {
        activeSock.emit('data', JSON.stringify({
            type: 'transfer_done',
            ok: true,
            files: [{ fileName: 'pic.png', path: '/tmp/pic.png', size: 123 }]
        }) + '\n');
        assert(doneEv && doneEv.ok && doneEv.files.length === 1);
        return rec.stopReceiving({ ifIdle: true });
    }).then(function () {
        assert(seenOps.some(function (r) { return r.op === 'stop_receive' && r.ifIdle === true; }));
        rec.close();
    });
});

/* ---------------- 6. Full-Screen GPU Renderer & Multi-Touch / Controller Crop Editor Tests ---------------- */

test('FrameRenderer supports full-screen click-anywhere menu, 2-finger pinch, 1-finger drag, HUD buttons, and iDrive CCU', function () {
    var FakeRC = createFakeRenderClientClass();
    var r = new rendererMod.FrameRenderer({ RenderClient: FakeRC });
    var actions = [];
    var savedEvents = [];
    r.on('action', function (a) { actions.push(a); });
    r.on('editorSave', function (id, v) { savedEvents.push({ id: id, view: v }); });

    r.connect();
    return new Promise(function (resolve) { setImmediate(resolve); }).then(function () {
        assert.strictEqual(r.isAvailable(), true);
        var gpu = FakeRC.instances[0];
        assert.deepStrictEqual(gpu.placement, { x: 0, y: 0, w: 1920, h: 720, scale: 1, ox: 0, oy: 0 });
        assert.strictEqual(gpu.wantFingers, true);
        assert(Object.keys(gpu.atlases).length === 3, 'HUD Inter font atlases should be uploaded');

        var photo = { id: 'p1', name: 'Family.jpg', view: { zoom: 1.0, cx: 0.5, cy: 0.5 } };
        var img = { w: 800, h: 600, rgba: Buffer.alloc(800 * 600 * 4, 180) };

        // Enter viewer mode
        r.showViewerPhoto(photo, img, { index: 1, total: 3, paused: false, canPause: true });
        assert.strictEqual(gpu.visible, true);
        assert.strictEqual(gpu.claims.length, 1);
        assert(gpu.claims[0].x <= 0 && gpu.claims[0].y <= 0 &&
            gpu.claims[0].x + gpu.claims[0].w >= 1920 && gpu.claims[0].y + gpu.claims[0].h >= 720,
            'full-screen touch claim should cover entire 1920x720 display including bezel edges');
        assert.strictEqual(r.viewerMenuOpen, false);

        // Tap anywhere on the photo -> opens menu overlay
        r.handleFingerEvent('down', 1, 960, 360);
        r.handleFingerEvent('up', 1, 960, 360);
        assert.strictEqual(r.viewerMenuOpen, true);

        // Tap Menu button on overlay dock
        var vBtns = r.getViewerButtons().buttons;
        var menuBtn = vBtns.find(function (b) { return b.id === 'menu'; });
        r.handleFingerEvent('down', 2, menuBtn.x + 20, menuBtn.y + 20);
        r.handleFingerEvent('up', 2, menuBtn.x + 20, menuBtn.y + 20);
        assert.strictEqual(actions[0], 'menu');
        assert.strictEqual(r.viewerMenuOpen, false);

        // Controller knob rotate while menu hidden steps next/prev
        r.handleCcuEvent({ knob: 100, press: 0, tilt: 0 });
        r.handleCcuEvent({ knob: 101, press: 0, tilt: 0 });
        assert.strictEqual(actions[1], 'next');
        r.handleCcuEvent({ knob: 100, press: 0, tilt: 0 });
        assert.strictEqual(actions[2], 'prev');

        // Enter Crop & Position Editor
        r.showEditor(photo, img);
        assert.strictEqual(r.mode, 'editor');
        assert.strictEqual(r.getEditorView().zoom, 1.0);

        // 1) Two-finger pinch out (fingers spread from 200px to 320px apart) -> zooms in ~1.6x
        r.handleFingerEvent('down', 0, 860, 360);
        r.handleFingerEvent('down', 1, 1060, 360);
        r.handleFingerEvent('move', 0, 800, 360);
        r.handleFingerEvent('move', 1, 1120, 360);
        r.handleFingerEvent('up', 1, 1120, 360);
        r.handleFingerEvent('up', 0, 800, 360);
        assert(r.getEditorView().zoom > 1.5 && r.getEditorView().zoom < 1.7,
            'expected pinch zoom ~1.6x, got ' + r.getEditorView().zoom);

        // 2) One-finger drag downward -> cy decreases (image moves down)
        var cyBefore = r.getEditorView().cy;
        r.handleFingerEvent('down', 3, 960, 200);
        r.handleFingerEvent('move', 3, 960, 340);
        r.handleFingerEvent('up', 3, 960, 340);
        assert(r.getEditorView().cy < cyBefore, 'dragging down should decrease cy');

        // 3) iDrive controller knob turns zoom in further, press switches to Dock Focus (Save), press saves!
        var zBeforeCcu = r.getEditorView().zoom;
        r.handleCcuEvent({ knob: 103, press: 0, tilt: 0 }); // +3 ticks
        assert(r.getEditorView().zoom > zBeforeCcu, 'controller knob CW should zoom in');

        r.handleCcuEvent({ knob: 103, press: 1, tilt: 0 }); // press -> enter Dock Focus on Save
        r.handleCcuEvent({ knob: 103, press: 0, tilt: 0 });
        assert.strictEqual(r.editorDockFocus, true);

        r.handleCcuEvent({ knob: 103, press: 1, tilt: 0 }); // press Save!
        r.handleCcuEvent({ knob: 103, press: 0, tilt: 0 });
        assert.strictEqual(savedEvents.length, 1);
        assert.strictEqual(savedEvents[0].id, 'p1');
        assert(savedEvents[0].view.zoom > 1.6);

        // 4) On-screen Fit button + Save button
        r.showEditor(photo, img);
        var eBtns = r.getEditorButtons().buttons;
        var fitBtn = eBtns.find(function (b) { return b.id === 'fit'; });
        var saveBtn = eBtns.find(function (b) { return b.id === 'save'; });
        r.handleFingerEvent('down', 5, fitBtn.x + 15, fitBtn.y + 15);
        r.handleFingerEvent('up', 5, fitBtn.x + 15, fitBtn.y + 15);
        assert(r.getEditorView().zoom < 0.6, 'Fit should zoom out 4:3 photo to ~0.5');

        r.handleFingerEvent('down', 6, saveBtn.x + 15, saveBtn.y + 15);
        r.handleFingerEvent('up', 6, saveBtn.x + 15, saveBtn.y + 15);
        assert.strictEqual(savedEvents.length, 2);
        assert(savedEvents[1].view.zoom < 0.6);

        r.close();
    });
});

test('FrameRenderer uses strictly neutral monochrome palette, coalesces touch redraws on TICK, and defeats 4-input hang guard', function () {
    // 1. Every color in PALETTE must be strictly neutral (R === G === B, zero blue tint)
    var pal = rendererMod.PALETTE;
    assert(pal && Object.keys(pal).length >= 10, 'PALETTE should be exported');
    Object.keys(pal).forEach(function (k) {
        var rgba = pal[k] >>> 0;
        var r = (rgba >>> 24) & 0xff;
        var g = (rgba >>> 16) & 0xff;
        var b = (rgba >>> 8) & 0xff;
        assert.strictEqual(r, g, 'PALETTE.' + k + ' must be neutral (R=' + r + ', G=' + g + ', B=' + b + ')');
        assert.strictEqual(g, b, 'PALETTE.' + k + ' must be neutral (R=' + r + ', G=' + g + ', B=' + b + ')');
    });

    var FakeRC = createFakeRenderClientClass();
    var r = new rendererMod.FrameRenderer({ RenderClient: FakeRC });
    r.connect();
    return new Promise(function (resolve) { setImmediate(resolve); }).then(function () {
        var gpu = FakeRC.instances[0];
        // Portrait photo at Fill zoom cannot pan horizontally -> great stress test for clamped edge drags
        var photo = { id: 'p_port', name: 'Portrait.jpg', view: { zoom: 1.0, cx: 0.5, cy: 0.5 } };
        var img = { w: 600, h: 900, rgba: Buffer.alloc(600 * 900 * 4, 160) };
        r.showEditor(photo, img);

        // 2. 4 consecutive clamped inputs must produce changing frame words (never identical consecutive frames)
        var eBtns = r.getEditorButtons().buttons;
        var panLeft = eBtns.find(function (b) { return b.id === 'pan_left'; });
        gpu.frames.length = 0;
        for (var k = 0; k < 5; k++) {
            r.handleFingerEvent('down', 10 + k, panLeft.x + 10, panLeft.y + 10);
            r.handleFingerEvent('up', 10 + k, panLeft.x + 10, panLeft.y + 10);
        }
        assert(gpu.frames.length >= 8, 'expected frames for repeated edge-clamped taps');
        var diffs = 0;
        for (var fi = 1; fi < gpu.frames.length; fi++) {
            var a = gpu.frames[fi - 1];
            var b = gpu.frames[fi];
            var same = a.length === b.length;
            if (same) {
                for (var wi = 0; wi < a.length; wi++) {
                    if (a[wi] !== b[wi]) { same = false; break; }
                }
            }
            if (!same) diffs++;
        }
        assert(diffs >= 4, 'consecutive clamped editor inputs must emit distinct frame bytes, got ' + diffs + ' diffs');

        // 3. Rapid touch move bursts while gpu.waiting === true coalesce into 1 frame on TICK
        gpu.frames.length = 0;
        r.handleFingerEvent('down', 20, 960, 360);
        gpu.frames.length = 0;
        gpu.waiting = true;
        for (var m = 1; m <= 20; m++) {
            r.handleFingerEvent('move', 20, 960, 360 + m * 2);
        }
        assert.strictEqual(gpu.frames.length, 0, 'move burst while waiting must defer redraw until TICK');
        gpu.waiting = false;
        gpu.emit('tick', 1, 16);
        assert.strictEqual(gpu.frames.length, 1, 'TICK should flush coalesced move burst as 1 frame');
        r.handleFingerEvent('up', 20, 960, 400);

        r.close();
    });
});

/* ---------------- 7. End-to-End RHMI User Journey Tests ---------------- */

function clickComp(hu, name) {
    assert(typeof hu.handlers[name] === 'function', 'no click handler registered for ' + name);
    return Promise.resolve(hu.handlers[name]({}));
}
function getCompText(hu, name) {
    var c = hu.ui.comp(name);
    return c ? (c.resolveCell('0:Text') || '') : '';
}
function getCompVisible(hu, name) {
    var c = hu.ui.comp(name);
    if (!c) return 0;
    if (Object.prototype.hasOwnProperty.call(c.props, 'Visible')) return c.props.Visible;
    return 1;
}
function attachMockResourceBundle(hu) {
    var handles = Object.create(null);
    hu.ui.rhmi.getResourceBundle = function () {
        return {
            createResourceHandles: function (uris) {
                var out = [];
                (uris || []).forEach(function (u) {
                    handles[u] = 'HANDLE:' + u;
                    out.push(handles[u]);
                });
                return Promise.resolve(out);
            },
            getResourceHandle: function (u) { return handles[u] || null; },
            destroyResourceHandles: function (uris) {
                (uris || []).forEach(function (u) { delete handles[u]; });
                return Promise.resolve();
            }
        };
    };
}

test('full RHMI user journey: Home -> Photos (always visible) -> LocalSend notices -> USB & LocalSend import -> Reorder -> Crop -> Frame -> Direct re-launch', function () {
    // First ensure built uiDescription exists for hu_mock
    var buildRes = cp.spawnSync('python3', [path.join(REPO_ROOT, 'scripts', 'build_app.py'), '--omit-sdk', 'picture_frame'], {
        cwd: REPO_ROOT,
        encoding: 'utf8'
    });
    assert.strictEqual(buildRes.status, 0, 'build failed: ' + buildRes.stderr + buildRes.stdout);

    var stageDir = path.join(REPO_ROOT, 'dist', 'picture_frame');
    var dataDir = makeTempDir('pf-e2e-data-');
    var usbDir = makeTempDir('pf-e2e-usb-');
    var tmpStage = makeTempDir('pf-e2e-stage-');

    function cleanup() {
        rmrf(dataDir);
        rmrf(usbDir);
        rmrf(tmpStage);
    }

    var chain;
    try {
        var drive = path.join(usbDir, 'MY_USB');
        fs.mkdirSync(drive);
        fs.writeFileSync(path.join(drive, 'family1.png'), makeTestPng(400, 300, function () { return [220, 90, 60, 255]; }));
        fs.writeFileSync(path.join(drive, 'family2.png'), makeTestPng(300, 400, function () { return [60, 140, 220, 255]; }));

        var hu = huMock.headUnit(stageDir, { dataDir: dataDir });
        attachMockResourceBundle(hu);

        var probeMode = 'not_installed';
        var fakeProbe = function () {
            if (probeMode === 'not_installed') {
                return Promise.resolve({
                    status: 'not_installed',
                    available: false,
                    title: 'LocalSend Service Not Installed',
                    message: 'Install MGU LocalSend Service from chyiz/mgu-apps in MGU Store.'
                });
            }
            if (probeMode === 'upgrade_required') {
                return Promise.resolve({
                    status: 'upgrade_required',
                    available: false,
                    installedVersion: '0.2.0',
                    requiredVersion: '0.2.3',
                    title: 'LocalSend Update Required',
                    message: 'Update MGU LocalSend Service to v0.2.3 or newer from chyiz/mgu-apps in MGU Store.'
                });
            }
            return Promise.resolve({ status: 'ready', available: true, installedVersion: '0.2.3' });
        };

        var fakeReceiver = null;
        var createFakeReceiver = function () {
            var r = new EventEmitter();
            r.active = false;
            r.startReceiving = function () {
                r.active = true;
                r.emit('state', { alias: 'BMW X5', receiving: true, receiveOwner: 'self', remainingSec: 300 });
                return Promise.resolve();
            };
            r.respondIncoming = function () { return Promise.resolve(); };
            r.stopReceiving = function () { r.active = false; return Promise.resolve(); };
            r.close = function () { r.active = false; };
            fakeReceiver = r;
            return r;
        };

        var FakeRC = createFakeRenderClientClass();
        var renderer = new rendererMod.FrameRenderer({ RenderClient: FakeRC });
        renderer.connect();

        var album = new albumMod.AlbumStore({ dataDir: dataDir });
        var usb = new usbMod.UsbBrowser({ usbRoot: usbDir });
        var ctrl = new uiMod.PictureFrameController({
            ui: hu.ui,
            settings: hu.ctx.settings,
            album: album,
            usb: usb,
            renderer: renderer,
            probeLocalSend: fakeProbe,
            createReceiver: createFakeReceiver,
            dataDir: dataDir,
            tmpStageDir: tmpStage,
            showDelayMs: 0
        });

        chain = Promise.resolve(ctrl.init()).then(function () {
            // 1. First launch with empty album maps entry state to HOME; Photos is ALWAYS visible
            assert.strictEqual(hu.entryState, 'HOME');
            return hu.ui.open('HOME');
        }).then(function () {
            assert.strictEqual(getCompVisible(hu, 'BTN_HOME_START'), 0);
            assert.strictEqual(getCompVisible(hu, 'BTN_HOME_PHOTOS'), 1, 'Photos must always be visible on HOME even with 0 photos');

            // Navigate into Photos (single place for USB & LocalSend import)
            return clickComp(hu, 'BTN_HOME_PHOTOS');
        }).then(function () {
            assert.strictEqual(hu.ui.isVisible('PHOTOS'), true);
            assert.strictEqual(getCompVisible(hu, 'LIB_EMPTY'), 1);

            // 2. Tap Receive via LocalSend while not installed -> NOTICE_POPUP with chyiz/mgu-apps
            return clickComp(hu, 'BTN_PHOTOS_ADD_LS');
        }).then(function () {
            assert.strictEqual(hu.ui.isVisible('NOTICE_POPUP'), true);
            assert(getCompText(hu, 'NTC_BODY').indexOf('chyiz/mgu-apps') >= 0);
            return clickComp(hu, 'BTN_NTC_OK');
        }).then(function () {
            // 3. Upgrade required notice when LocalSend < 0.2.3
            probeMode = 'upgrade_required';
            return clickComp(hu, 'BTN_PHOTOS_ADD_LS');
        }).then(function () {
            assert.strictEqual(hu.ui.isVisible('NOTICE_POPUP'), true);
            assert(getCompText(hu, 'NTC_TITLE').indexOf('Update') >= 0);
            assert(getCompText(hu, 'NTC_BODY').indexOf('0.2.3') >= 0);
            return clickComp(hu, 'BTN_NTC_OK');
        }).then(function () {
            // 4. Import 2 photos from USB drive
            return clickComp(hu, 'BTN_PHOTOS_ADD_USB');
        }).then(function () {
            assert.strictEqual(hu.ui.isVisible('USB_BROWSER'), true);
            return clickComp(hu, 'BTN_USB_IMPORT_ALL');
        }).then(function () {
            assert.strictEqual(album.listPhotos().length, 2);
            return clickComp(hu, 'BTN_NTC_OK');
        }).then(function () {
            // 5. Now LocalSend is v0.2.3+ -> open Receive via LocalSend from Photos and receive a 3rd photo
            probeMode = 'ready';
            return hu.ui.open('HOME');
        }).then(function () {
            assert.strictEqual(getCompVisible(hu, 'BTN_HOME_START'), 1);
            return clickComp(hu, 'BTN_HOME_PHOTOS');
        }).then(function () {
            return clickComp(hu, 'BTN_PHOTOS_ADD_LS');
        }).then(function () {
            assert.strictEqual(hu.ui.isVisible('LOCALSEND_RECEIVE'), true);
            assert(fakeReceiver && fakeReceiver.active);
            // Simulate incoming transfer prompt -> accept -> delivered photo in inbox/
            var inboxDir = path.join(dataDir, 'inbox');
            albumMod.mkdirpSync(inboxDir);
            var deliveredPath = path.join(inboxDir, 'phone_photo.png');
            fs.writeFileSync(deliveredPath, makeTestPng(360, 270, function () { return [80, 200, 120, 255]; }));

            fakeReceiver.emit('state', {
                alias: 'BMW X5',
                receiving: true,
                receiveOwner: 'self',
                remainingSec: 290,
                pendingIncoming: { transferId: 't42', senderAlias: 'iPhone', fileCount: 1, totalSize: 5000 }
            });
            return new Promise(function (res) { setTimeout(res, 10); }).then(function () {
                assert.strictEqual(hu.ui.isVisible('INCOMING_POPUP'), true);
                return clickComp(hu, 'BTN_LS_ACCEPT');
            }).then(function () {
                fakeReceiver.emit('transfer_done', {
                    ok: true,
                    files: [{ fileName: 'phone_photo.png', path: deliveredPath, size: 5000 }]
                });
                return ctrl._lsImportQueue.then(function () {
                    assert.strictEqual(album.listPhotos().length, 3);
                    assert.strictEqual(fs.existsSync(deliveredPath), false, 'inbox temp file should be cleaned up');
                });
            });
        }).then(function () {
            // 6. Configure slideshow duration (30s) and order (random_start_ordered)
            return ctrl.openSettings();
        }).then(function () {
            return clickComp(hu, 'BTN_SET_INTERVAL');
        }).then(function () {
            return clickComp(hu, 'BTN_INT_30');
        }).then(function () {
            assert.strictEqual(ctrl.getCycleSec(), 30);
            return clickComp(hu, 'BTN_SET_ORDER');
        }).then(function () {
            return clickComp(hu, 'BTN_ORD_RSTART');
        }).then(function () {
            assert.strictEqual(ctrl.getOrderMode(), 'random_start_ordered');

            // 7. Reorder 3rd photo to 1st via REORDER_PHOTOS
            return ctrl.openPhotos();
        }).then(function () {
            return clickComp(hu, 'BTN_LIB_REORDER');
        }).then(function () {
            var thirdId = album.listPhotos()[2].id;
            return clickComp(hu, 'REO_SLOT_2').then(function () {
                return clickComp(hu, 'REO_SLOT_0');
            }).then(function () {
                assert.strictEqual(album.listPhotos()[0].id, thirdId);
            });
        }).then(function () {
            // 8. Complete setup -> enters full-screen FRAME, cleans stack, & remaps entry state to FRAME
            return ctrl.completeSetupAndStartFrame();
        }).then(function () {
            assert.strictEqual(hu.entryState, 'FRAME');
            assert.strictEqual(hu.ui.isVisible('FRAME'), true);
            assert.deepStrictEqual(hu.stack, ['FRAME'], 'entering Frame should clear setup screens from stack');
            assert.strictEqual(album.isSetupComplete(), true);
            assert.strictEqual(renderer.mode, 'viewer');
            assert.strictEqual(renderer.shown, true);

            // 9. Click photo -> Exit unwinds entire RHMI stack cleanly
            renderer.handleFingerEvent('down', 1, 500, 300);
            renderer.handleFingerEvent('up', 1, 500, 300);
            assert.strictEqual(renderer.viewerMenuOpen, true);
            var exitBtn = renderer.getViewerButtons().buttons.find(function (b) { return b.id === 'exit'; });
            renderer.handleFingerEvent('down', 1, exitBtn.x + 10, exitBtn.y + 10);
            renderer.handleFingerEvent('up', 1, exitBtn.x + 10, exitBtn.y + 10);
            return new Promise(function (res) { setTimeout(res, 15); });
        }).then(function () {
            assert.strictEqual(renderer.shown, false);
            assert.strictEqual(hu.ui.isVisible('FRAME'), false);
            assert.strictEqual(hu.stack.length, 0, 'Exit should unwind entire RHMI stack');

            // 10. Simulate next app launch (shortcut / bookmark press): goes straight to FRAME!
            ctrl.shutdown();
            var hu2 = huMock.headUnit(stageDir, { dataDir: dataDir });
            attachMockResourceBundle(hu2);
            var album2 = new albumMod.AlbumStore({ dataDir: dataDir });
            var ctrl2 = new uiMod.PictureFrameController({
                ui: hu2.ui,
                settings: hu2.ctx.settings,
                album: album2,
                usb: usb,
                probeLocalSend: fakeProbe,
                dataDir: dataDir,
                tmpStageDir: tmpStage,
                showDelayMs: 0
            });
            return Promise.resolve(ctrl2.init()).then(function () {
                assert.strictEqual(hu2.entryState, 'FRAME', 'subsequent launches must boot straight to FRAME');
                // Also verify software fallback Crop Editor works when renderer is absent
                var firstId = album2.listPhotos()[0].id;
                return ctrl2.openCropEditor(firstId, 'PHOTO_DETAIL').then(function () {
                    assert.strictEqual(hu2.ui.isVisible('EDITOR_FALLBACK'), true);
                    return clickComp(hu2, 'BTN_EDF_ZOOM_IN');
                }).then(function () {
                    return clickComp(hu2, 'BTN_EDF_SAVE');
                }).then(function () {
                    assert(album2.getPhoto(firstId).view.zoom > 1.1, 'fallback editor should save zoomed viewpoint');
                    ctrl2.shutdown();
                });
            });
        });
    } catch (syncErr) {
        cleanup();
        throw syncErr;
    }
    return chain.then(function () {
        cleanup();
    }, function (err) {
        cleanup();
        throw err;
    });
});

/* ---------------- 8. BMW iDrive 7 RHMI ParentState & Stack Regression Test ---------------- */

test('ID7 ParentState graph, consistent non-duplicated menu organization, and applicationStackChanged stability', function () {
    var appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    var usbButtons = [];
    var lsButtons = [];
    (appSpec.screens || []).forEach(function (scr) {
        assert.notStrictEqual(scr.title, 'My Photos', 'screen title must not be "My Photos"');
        (scr.items || []).forEach(function (it) {
            var lbl = String(it[2] || '');
            assert(lbl.indexOf('My Photos') < 0, 'no menu item may use "My Photos": ' + scr.name + '/' + it[1]);
            if (it[0] === 'tworow' && /USB Drive/i.test(lbl)) usbButtons.push(scr.name + '/' + it[1]);
            if (it[0] === 'tworow' && /Receive via LocalSend/i.test(lbl)) lsButtons.push(scr.name + '/' + it[1]);
        });
    });
    assert.deepStrictEqual(usbButtons, ['PHOTOS/BTN_PHOTOS_ADD_USB'], 'Add from USB Drive must live only under PHOTOS');
    assert.deepStrictEqual(lsButtons, ['PHOTOS/BTN_PHOTOS_ADD_LS'], 'Receive via LocalSend must live only under PHOTOS');

    var stageDir = path.join(REPO_ROOT, 'dist', 'picture_frame');
    var uiDescPath = path.join(stageDir, 'source', 'rhmiData', 'uiDescriptions', 'ID7', 'uiDescription.json');
    var uiDesc = JSON.parse(fs.readFileSync(uiDescPath, 'utf8'));
    var containers = uiDesc.containers || {};
    var byName = Object.create(null);
    Object.keys(containers).forEach(function (cid) {
        var c = containers[cid];
        if (c && c.name) {
            byName[c.name] = {
                id: Number(cid),
                parent: (c.properties && c.properties.ParentState) ? Number(c.properties.ParentState.value) : null
            };
        }
    });

    // 1. Verify ParentState graph invariants: HOME and FRAME are independent roots;
    //    every non-root screen has a valid 1-hop ParentState chain ending at HOME
    //    (including EDITOR -> PHOTO_DETAIL, never an unreachable orphan root);
    //    and NO screen's ParentState chain ever passes through FRAME.
    assert.strictEqual(byName.HOME.id, 1, 'HOME must be screens[0] (default entry root)');
    assert.strictEqual(byName.HOME.parent, null, 'HOME must have no ParentState');
    assert.strictEqual(byName.FRAME.parent, null, 'FRAME must have no ParentState');
    assert.strictEqual(byName.PHOTOS.parent, byName.HOME.id, 'PHOTOS must be direct child of HOME');
    assert.strictEqual(byName.SETTINGS.parent, byName.HOME.id, 'SETTINGS must be direct child of HOME');
    assert.strictEqual(byName.ABOUT.parent, byName.HOME.id, 'ABOUT must be direct child of HOME');
    assert.strictEqual(byName.USB_BROWSER.parent, byName.PHOTOS.id, 'USB_BROWSER must be direct child of PHOTOS');
    assert.strictEqual(byName.LOCALSEND_RECEIVE.parent, byName.PHOTOS.id, 'LOCALSEND_RECEIVE must be direct child of PHOTOS');
    assert.strictEqual(byName.PHOTO_DETAIL.parent, byName.PHOTOS.id, 'PHOTO_DETAIL must be direct child of PHOTOS');
    assert.strictEqual(byName.REORDER_PHOTOS.parent, byName.PHOTOS.id, 'REORDER_PHOTOS must be direct child of PHOTOS');
    assert.strictEqual(byName.EDITOR.parent, byName.PHOTO_DETAIL.id, 'EDITOR must be direct child of PHOTO_DETAIL');
    assert.strictEqual(byName.EDITOR_FALLBACK.parent, byName.PHOTO_DETAIL.id, 'EDITOR_FALLBACK must be direct child of PHOTO_DETAIL');
    Object.keys(byName).forEach(function (name) {
        var cur = byName[name].parent;
        var hops = 0;
        while (cur !== null && hops < 16) {
            assert.notStrictEqual(cur, byName.FRAME.id, name + ' must not have FRAME in its ParentState chain');
            var parentEntry = containers[String(cur)];
            cur = (parentEntry && parentEntry.properties && parentEntry.properties.ParentState)
                ? Number(parentEntry.properties.ParentState.value)
                : null;
            hops++;
        }
    });

    // 2. Simulate real BMW ID7 applicationStackChanged behavior (marks ALL states in ROOT_APP visible & focused)
    var dataDir = makeTempDir('pf-rhmi-stack-data-');
    var usbDir = makeTempDir('pf-rhmi-stack-usb-');
    var tmpStage = makeTempDir('pf-rhmi-stack-tmp-');
    function cleanup() { rmrf(dataDir); rmrf(usbDir); rmrf(tmpStage); }

    var hu = huMock.headUnit(stageDir, { dataDir: dataDir });
    var visState = Object.create(null);
    var focusState = Object.create(null);
    var visCbs = [];
    var focusCbs = [];
    var openedLog = [];
    var fakeUi = Object.assign({}, hu.ui, {
        isVisible: function (n) { return !!visState[n]; },
        hasFocus: function (n) { return focusState[n] !== false; },
        onVisible: function (fn) { visCbs.push(fn); },
        onFocus: function (fn) { focusCbs.push(fn); },
        open: function (n) { openedLog.push(n); return Promise.resolve(); },
        close: function () { return Promise.resolve(); }
    });
    function emitRealId7Stack(rootNames) {
        var ids = rootNames.map(function (n) { return byName[n].id; });
        hu.ui.rhmi.emit('applicationStackChanged', { ROOT_APP: ids });
        // Replicate mgu-kit/runtime/mgu.js lines 643-648: marks EVERY open ID visible & focused!
        Object.keys(byName).forEach(function (name) {
            var isOpen = ids.indexOf(byName[name].id) >= 0;
            if (!!visState[name] !== isOpen) {
                visState[name] = isOpen;
                if (isOpen) focusState[name] = true;
                visCbs.forEach(function (fn) { fn(name, isOpen); });
            }
            if (isOpen && focusState[name] !== true) {
                focusState[name] = true;
                focusCbs.forEach(function (fn) { fn(name, true); });
            }
        });
    }

    var FakeRC = createFakeRenderClientClass();
    var renderer = new rendererMod.FrameRenderer({ RenderClient: FakeRC });
    renderer.connect();
    var album = new albumMod.AlbumStore({ dataDir: dataDir });
    var usb = new usbMod.UsbBrowser({ usbRoot: usbDir });
    var receiverActive = false;
    var ctrl = new uiMod.PictureFrameController({
        ui: fakeUi,
        settings: hu.ctx.settings,
        album: album,
        usb: usb,
        renderer: renderer,
        probeLocalSend: function () { return Promise.resolve({ status: 'ready', available: true, installedVersion: '0.2.4' }); },
        createReceiver: function () {
            var r = new EventEmitter();
            r.active = false;
            r.startReceiving = function () { receiverActive = true; r.active = true; return Promise.resolve(); };
            r.stopReceiving = function () { receiverActive = false; r.active = false; return Promise.resolve(); };
            r.close = function () { receiverActive = false; r.active = false; };
            return r;
        },
        dataDir: dataDir,
        tmpStageDir: tmpStage,
        showDelayMs: 0
    });

    return Promise.resolve(ctrl.init()).then(function () {
        // Empty album: user enters PHOTOS -> USB_BROWSER / LOCALSEND_RECEIVE -> NEVER bounces back to HOME!
        emitRealId7Stack(['HOME']);
        return new Promise(function (res) { setTimeout(res, 10); });
    }).then(function () {
        openedLog.length = 0;
        return ctrl.openUsbBrowser().then(function () {
            emitRealId7Stack(['HOME', 'PHOTOS', 'USB_BROWSER']);
            return new Promise(function (res) { setTimeout(res, 10); });
        });
    }).then(function () {
        assert.strictEqual(openedLog.indexOf('HOME'), -1, 'opening USB_BROWSER must not bounce back to HOME');

        openedLog.length = 0;
        return ctrl.openLocalSend().then(function () {
            emitRealId7Stack(['HOME', 'PHOTOS', 'LOCALSEND_RECEIVE']);
            return new Promise(function (res) { setTimeout(res, 10); });
        });
    }).then(function () {
        assert.strictEqual(openedLog.indexOf('HOME'), -1, 'opening LOCALSEND_RECEIVE must not bounce back to HOME');
        assert.strictEqual(receiverActive, true, 'LocalSend receiving must stay active on LOCALSEND_RECEIVE');

        // Even if stale FRAME sits underneath USB_BROWSER in ROOT_APP, must NOT redirect to HOME
        openedLog.length = 0;
        emitRealId7Stack(['FRAME', 'PHOTOS', 'USB_BROWSER']);
        return new Promise(function (res) { setTimeout(res, 10); });
    }).then(function () {
        assert.strictEqual(openedLog.indexOf('HOME'), -1, 'non-top FRAME in stack must not redirect to HOME');

        // Now add a photo -> open FRAME with HOME still kept underneath by HMI ([HOME, FRAME])
        var pPath = path.join(usbDir, 'p1.png');
        fs.writeFileSync(pPath, makeTestPng(320, 240, function () { return [180, 120, 60, 255]; }));
        var added = album.importFromFile(pPath, { source: 'usb' });
        album.setSetupComplete(true);

        emitRealId7Stack(['HOME', 'FRAME']);
        return new Promise(function (res) { setTimeout(res, 15); }).then(function () {
            assert.strictEqual(renderer.mode, 'viewer', 'FRAME on top of HOME must present full-screen GPU photo');
            assert.strictEqual(renderer.shown, true);

            // Open HOME while FRAME stays underneath -> focus pulse on FRAME must NOT re-show GPU!
            focusState.FRAME = false;
            emitRealId7Stack(['FRAME', 'HOME']);
            return new Promise(function (res) { setTimeout(res, 15); });
        }).then(function () {
            assert.strictEqual(renderer.shown, false, 'GPU viewer must stay hidden while HOME is on top of FRAME');

            // Return to FRAME, then open Adjust View from FRAME -> edits in-place on FRAME GPU layer
            emitRealId7Stack(['HOME', 'FRAME']);
            return new Promise(function (res) { setTimeout(res, 15); }).then(function () {
                assert.strictEqual(renderer.mode, 'viewer');
                assert.strictEqual(renderer.shown, true);
                openedLog.length = 0;
                return ctrl.openCropEditor(added.id, 'FRAME');
            }).then(function () {
                assert.strictEqual(openedLog.indexOf('EDITOR'), -1, 'Adjust View from FRAME should edit in-place without opening EDITOR');
                assert.strictEqual(renderer.mode, 'editor', 'in-place editor on FRAME must enter editor mode immediately');
                assert.strictEqual(renderer.shown, true);
                // Adjust zoom, simulate transient FRAME focus loss + regain -> draftView preserved!
                renderer.handleCcuEvent({ knob: 100, press: 0, tilt: 0 });
                renderer.handleCcuEvent({ knob: 105, press: 0, tilt: 0 });
                var zoomedVal = renderer.getEditorView().zoom;
                assert(zoomedVal > 1.2, 'expected zoomed draft view');
                focusState.FRAME = false;
                focusCbs.forEach(function (fn) { fn('FRAME', false); });
                return new Promise(function (res) { setTimeout(res, 10); }).then(function () {
                    assert.strictEqual(renderer.shown, false, 'transient focus loss hides in-place GPU editor');
                    focusState.FRAME = true;
                    focusCbs.forEach(function (fn) { fn('FRAME', true); });
                    return new Promise(function (res) { setTimeout(res, 15); });
                }).then(function () {
                    assert.strictEqual(renderer.mode, 'editor');
                    assert.strictEqual(renderer.shown, true);
                    assert(Math.abs(renderer.getEditorView().zoom - zoomedVal) < 0.01,
                        'in-progress zoom draftView must be restored after transient FRAME focus loss');
                });
            }).then(function () {
                // Cancel in-place editor -> returns immediately to FRAME viewer mode
                return ctrl.onGpuEditorCancel().then(function () {
                    return new Promise(function (res) { setTimeout(res, 15); });
                });
            }).then(function () {
                assert.strictEqual(renderer.mode, 'viewer', 'closing in-place editor must resume FRAME viewer mode');
                assert.strictEqual(renderer.shown, true);

                // Now test Adjust View from PHOTO_DETAIL -> opens child state EDITOR (ParentState: PHOTO_DETAIL)
                emitRealId7Stack(['HOME', 'PHOTOS', 'PHOTO_DETAIL']);
                return new Promise(function (res) { setTimeout(res, 15); });
            }).then(function () {
                assert.strictEqual(renderer.shown, false);
                openedLog.length = 0;
                return ctrl.openCropEditor(added.id, 'PHOTO_DETAIL');
            }).then(function () {
                assert(openedLog.indexOf('EDITOR') >= 0, 'Adjust View from PHOTO_DETAIL must open EDITOR child state');
                // Simulate stale in-flight stack pulse BEFORE EDITOR arrives on ROOT_APP
                emitRealId7Stack(['HOME', 'PHOTOS', 'PHOTO_DETAIL']);
                return new Promise(function (res) { setTimeout(res, 10); });
            }).then(function () {
                // Now BMW pushes EDITOR onto PHOTO_DETAIL -> GPU enters editor mode cleanly
                emitRealId7Stack(['HOME', 'PHOTOS', 'PHOTO_DETAIL', 'EDITOR']);
                return new Promise(function (res) { setTimeout(res, 15); });
            }).then(function () {
                assert.strictEqual(renderer.mode, 'editor', 'EDITOR over PHOTO_DETAIL must enter editor mode');
                assert.strictEqual(renderer.shown, true);
                return ctrl.onGpuEditorSave(added.id, { zoom: 1.5, cx: 0.4, cy: 0.6 }).then(function () {
                    emitRealId7Stack(['HOME', 'PHOTOS', 'PHOTO_DETAIL']);
                    return new Promise(function (res) { setTimeout(res, 15); });
                });
            }).then(function () {
                assert.strictEqual(renderer.shown, false, 'saving from PHOTO_DETAIL EDITOR returns cleanly to PHOTO_DETAIL');
                assert.strictEqual(album.getPhoto(added.id).view.zoom, 1.5);
                ctrl.shutdown();
            });
        });
    }).then(function () {
        cleanup();
    }, function (err) {
        try { ctrl.shutdown(); } catch (e) {}
        cleanup();
        throw err;
    });
});

/* ---------------- 9. main.js Boot & Signal Wiring Test ---------------- */

test('staged app.js boots cleanly via hu_mock, watches FrontCCU & VehicleCondition, and stops cleanly', function () {
    var stageDir = path.join(REPO_ROOT, 'dist', 'picture_frame');
    var dataDir = makeTempDir('pf-main-boot-');
    function cleanup() { rmrf(dataDir); }

    var hu = huMock.headUnit(stageDir, {
        dataDir: dataDir,
        log: { info: function () {}, warn: function () {}, error: function () {}, debug: function () {} }
    });
    hu.start();

    return new Promise(function (res) { setTimeout(res, 40); }).then(function () {
        assert.strictEqual(hu.entryState, 'HOME', 'empty album boots with HOME entry state');
        assert.strictEqual(hu.ctx.signals.watching('de.bmw.infotainment.controlelements.FrontCCU'), 1);
        assert.strictEqual(hu.ctx.signals.watching('de.bmw.infrastructure.VehicleCondition'), 1);
        assert.strictEqual(hu.ctx.signals.watching('de.bmw.infotainment.hmi.hmicontext.HMIContext'), 1);
        assert.strictEqual(hu.ctx.signals.watching('de.bmw.infotainment.hmi.hmicontext2.HMIContext2'), 1);
        // Feed sleep condition, rotary tick, and HMI display language without throwing
        hu.feed('de.bmw.infrastructure.VehicleCondition', 'VehicleCondition', { statusConditionVehicle: 2 });
        hu.feed('de.bmw.infotainment.controlelements.FrontCCU', 'statusRotaryEncoderState', {
            frontRotaryEncoderOperation: 100,
            frontRotaryEncoderPushButton: 0
        });
        hu.feed('de.bmw.infotainment.hmi.hmicontext.HMIContext', 'currentDisplayLanguage', 'CHINESISCH_SIMPLE');
        hu.feed('de.bmw.infotainment.hmi.hmicontext2.HMIContext2', 'currentDisplayLanguage', 255);
        assert(hu.ctx._startResult && typeof hu.ctx._startResult.stop === 'function');
        hu.ctx._startResult.stop();
        assert.strictEqual(hu.ctx.signals.watching('de.bmw.infotainment.controlelements.FrontCCU'), 0);
        assert.strictEqual(hu.ctx.signals.watching('de.bmw.infrastructure.VehicleCondition'), 0);
        assert.strictEqual(hu.ctx.signals.watching('de.bmw.infotainment.hmi.hmicontext.HMIContext'), 0);
        assert.strictEqual(hu.ctx.signals.watching('de.bmw.infotainment.hmi.hmicontext2.HMIContext2'), 0);
        cleanup();
    }, function (err) {
        cleanup();
        throw err;
    });
});

/* ---------------- 9. Built Package & ES2017 Verification ---------------- */

test('built MGU Store .tgz package is valid, omits oap-sdk, and passes Node 8.16.2 ES2017 gate', function () {
    var spec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    var tgz = path.join(REPO_ROOT, 'dist', spec.id + '@' + spec.version + '.tgz');
    assert(fs.existsSync(tgz), 'missing built archive: ' + tgz);

    var listing = cp.execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    assert(listing.every(function (l) { return l.indexOf('node_modules/oap-sdk') < 0; }), 'oap-sdk must not be bundled');
    assert(listing.indexOf('package/package.json') >= 0);
    assert(listing.indexOf('package/javascript/app.js') >= 0);
    assert(listing.indexOf('package/javascript/i18n.js') >= 0);
    assert(listing.indexOf('package/javascript/locales/zh-CN.json') >= 0);
    assert(listing.indexOf('package/javascript/lib/inter_hud.json') >= 0);
    assert(listing.indexOf('package/javascript/lib/cjk_hud.json') >= 0);
    assert(listing.indexOf('package/rhmiData/variantGroups/Common/texts/zh_CN.json') >= 0);
    assert(listing.indexOf('package/rhmiData/variantGroups/Common/texts/zh_yue_Hans_CN.json') >= 0);
    assert(listing.indexOf('package/rhmiData/variantGroups/Common/images/picture_frame_icon.png') >= 0);

    var pkg = JSON.parse(cp.execFileSync('tar', ['-xOzf', tgz, 'package/package.json'], { encoding: 'utf8' }));
    assert.strictEqual(pkg.name, 'picture_frame');
    assert.strictEqual(pkg.mguAppStartType, 'manually');
    assert.strictEqual(pkg.oapAppSettings.loggingId, 'OA7P');
    assert.strictEqual(pkg.oapAppSettings.maxDiskUsage, 104857600);

    var jsFiles = listing.filter(function (l) { return l.endsWith('.js'); });
    assert(jsFiles.length >= 10, 'expected bundled JS modules');
    for (var i = 0; i < jsFiles.length; i++) {
        var src = cp.execFileSync('tar', ['-xOzf', tgz, jsFiles[i]], { encoding: 'utf8' });
        var errs = es2017.checkSource(src, jsFiles[i]);
        assert.strictEqual(errs.length, 0, 'ES2017 check failed for ' + jsFiles[i] + ': ' + errs.join('; '));
    }
});

/* ---------------- 10. Simplified Chinese (zh-CN) i18n & CJK HUD Tests ---------------- */

test('zh-CN locale completeness, compiled RHMI bundles, and language resolution priority', function () {
    var stageTextsDir = path.join(REPO_ROOT, 'dist', 'picture_frame', 'source', 'rhmiData', 'variantGroups', 'Common', 'texts');
    var enBundle = JSON.parse(fs.readFileSync(path.join(stageTextsDir, 'en_GB.json'), 'utf8'));
    var zhBundle = JSON.parse(fs.readFileSync(path.join(stageTextsDir, 'zh_CN.json'), 'utf8'));
    var yueBundle = JSON.parse(fs.readFileSync(path.join(stageTextsDir, 'zh_yue_Hans_CN.json'), 'utf8'));
    var zhCat = i18n.loadLocaleCatalog('zh-CN');

    assert(Object.keys(enBundle).length < 1024, 'RHMI string bundle must stay well under 1024');
    assert.deepStrictEqual(zhBundle, yueBundle, 'zh_CN.json and zh_yue_Hans_CN.json must match');

    var missingRhmi = [];
    Object.keys(enBundle).forEach(function (sid) {
        if (sid.indexOf('SID_CN_DYNAMIC_') === 0) return;
        var enVal = enBundle[sid];
        if (!enVal) return;
        if (!Object.prototype.hasOwnProperty.call(zhCat.rhmi, enVal)) {
            missingRhmi.push(sid + '=' + enVal);
        } else {
            assert.strictEqual(zhBundle[sid], zhCat.rhmi[enVal], 'compiled zh_CN.json mismatch for ' + sid);
        }
    });
    assert.deepStrictEqual(missingRhmi, [], 'every static RHMI string must be translated in locales/zh-CN.json');

    // parseHmiLanguage: enums, numbers, objects, ISO tags, invalid sentinels
    assert.strictEqual(i18n.parseHmiLanguage(11).appLang, 'zh-CN');
    assert.strictEqual(i18n.parseHmiLanguage(26).appLang, 'zh-CN');
    assert.strictEqual(i18n.parseHmiLanguage('CHINESISCH_SIMPLE').appLang, 'zh-CN');
    assert.strictEqual(i18n.parseHmiLanguage('KANTONESISCH_SIMPLE').appLang, 'zh-CN');
    assert.strictEqual(i18n.parseHmiLanguage({ currentDisplayLanguage: 11 }).appLang, 'zh-CN');
    assert.strictEqual(i18n.parseHmiLanguage('zh_CN').appLang, 'zh-CN');
    assert.strictEqual(i18n.parseHmiLanguage('zh_yue_Hans_CN').appLang, 'zh-CN');
    assert.strictEqual(i18n.parseHmiLanguage('en_US').appLang, 'en');
    assert.strictEqual(i18n.parseHmiLanguage('zh_TW').appLang, 'en');
    assert.strictEqual(i18n.parseHmiLanguage(0).valid, false);
    assert.strictEqual(i18n.parseHmiLanguage(255).valid, false);
    assert.strictEqual(i18n.parseHmiLanguage('SIGNAL_UNGUELTIG').valid, false);

    // parseCliLanguage
    var cliZh = i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage', 'zh_CN']);
    assert(cliZh && cliZh.valid && cliZh.appLang === 'zh-CN' && cliZh.source === 'cli');
    var cliYue = i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage=zh_yue_Hans_CN']);
    assert(cliYue && cliYue.valid && cliYue.appLang === 'zh-CN');
    var cliEn = i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage', 'en_US']);
    assert(cliEn && cliEn.valid && cliEn.appLang === 'en');
    assert.strictEqual(i18n.parseCliLanguage(['node', 'app.js']), null);

    // Priority: manual override > live valid HMIContext > CLI --currentLanguage > 'en'
    var hmiZh = i18n.parseHmiLanguage('CHINESISCH_SIMPLE');
    var hmiEn = i18n.parseHmiLanguage('ENGLISCH__US');
    var hmiBad = i18n.parseHmiLanguage(255);
    assert.strictEqual(i18n.resolveLanguage('auto', hmiZh, cliEn), 'zh-CN', 'live HMIContext beats CLI');
    assert.strictEqual(i18n.resolveLanguage('auto', hmiEn, cliZh), 'en', 'live valid HMIContext en beats CLI zh');
    assert.strictEqual(i18n.resolveLanguage('auto', hmiBad, cliZh), 'zh-CN', 'invalid HMI falls back to CLI');
    assert.strictEqual(i18n.resolveLanguage('auto', null, cliZh), 'zh-CN', 'CLI used when no HMIContext');
    assert.strictEqual(i18n.resolveLanguage('auto', null, null), 'en', 'default fallback is en');
    assert.strictEqual(i18n.resolveLanguage('zh-CN', hmiEn, cliEn), 'zh-CN', 'manual zh-CN overrides auto');
    assert.strictEqual(i18n.resolveLanguage('en', hmiZh, cliZh), 'en', 'manual en overrides auto');

    // Localized runtime formatters
    assert.strictEqual(slideshowMod.formatInterval(0, 'zh-CN'), '关闭（手动切换）');
    assert.strictEqual(slideshowMod.formatInterval(15, 'zh-CN'), '15 秒');
    assert.strictEqual(slideshowMod.formatInterval(60, 'zh-CN'), '1 分钟');
    assert.strictEqual(slideshowMod.formatOrderMode('shuffle', 'zh-CN'), '随机起始并随机播放');
    assert.strictEqual(viewport.describeView({ zoom: 1.0, cx: 0.5, cy: 0.5 }, 1600, 1200, 1920, 720, 'zh-CN'), '铺满屏幕 · 居中');
    assert.strictEqual(viewport.describeView({ zoom: 1.5, cx: 0.4, cy: 0.5 }, 1600, 1200, 1920, 720, 'zh-CN'), '缩放 150% · 自定义位置');
    assert(lsBridge.friendlyReceiveError({ status: 409 }, 'zh-CN').indexOf('传输') >= 0);
});

test('CJK HUD glyph atlas is compact, covers 100% of HUD Chinese strings, and renders mixed Latin+CJK cleanly', function () {
    var cjkPath = path.join(APP_DIR, 'lib', 'cjk_hud.json');
    var stat = fs.statSync(cjkPath);
    assert(stat.size < 40 * 1024, 'cjk_hud.json must stay under 40 KB (got ' + stat.size + ' B)');

    var fonts = rendererMod.loadHudFonts();
    var cjk = rendererMod.loadCjkHudFonts();
    assert(fonts && fonts.reg && fonts.semi, 'Latin HUD fonts must load');
    assert(cjk && cjk.reg && cjk.semi, 'CJK HUD fonts must load');
    assert(cjk.reg.atlasW <= 1024 && cjk.semi.atlasW <= 1024, 'atlas width must be <= 1024');
    assert.strictEqual(cjk.reg.alpha.length, cjk.reg.atlasW * cjk.reg.atlasH);
    assert.strictEqual(cjk.semi.alpha.length, cjk.semi.atlasW * cjk.semi.atlasH);

    // Every non-ASCII char in every hud.* and view.* zh-CN string must exist in cjk.semi;
    // every non-ASCII char in reg hint strings must exist in cjk.reg.
    var zhCat = i18n.loadLocaleCatalog('zh-CN');
    var regKeys = ['hud.tapHide', 'hud.hintDock', 'hud.hintFingers', 'hud.hintDrag'];
    var missingSemi = [];
    var missingReg = [];
    Object.keys(zhCat.runtime).forEach(function (k) {
        if (k.indexOf('hud.') !== 0 && k.indexOf('view.') !== 0) return;
        var val = String(zhCat.runtime[k]);
        for (var i = 0; i < val.length; i++) {
            var cp = val.charCodeAt(i);
            if (cp <= 127) continue;
            if (!cjk.semi.glyphs[cp]) missingSemi.push(k + ':' + val[i]);
            if (regKeys.indexOf(k) >= 0 && !cjk.reg.glyphs[cp]) missingReg.push(k + ':' + val[i]);
        }
    });
    assert.deepStrictEqual(missingSemi, [], 'cjk.semi missing glyphs');
    assert.deepStrictEqual(missingReg, [], 'cjk.reg missing glyphs');

    // Verify DrawBuf emits multi-atlas OP.GLYPHS for mixed Latin + CJK and tolerates missing rare CJK gracefully
    var d = new rendererMod.DrawBuf();
    var mixed = '1 / 5  ·  IMG_001.jpg  ·  已暂停';
    var wMixed = rendererMod.measureText(fonts.semi, mixed, 24, [cjk.semi]);
    assert(wMixed > 150, 'mixed text width should be positive');
    d.text(fonts.semi, mixed, 400, 50, 24, 0xffffffff, 'center', [cjk.semi]);
    var words = d.words();
    var atlasIdsSeen = Object.create(null);
    var idx = 0;
    while (idx < words.length) {
        var op = words[idx];
        assert.strictEqual(op, 11, 'expected OP.GLYPHS');
        var aid = words[idx + 1];
        var cnt = words[idx + 3];
        atlasIdsSeen[aid] = (atlasIdsSeen[aid] || 0) + cnt;
        idx += 4 + cnt * 8;
    }
    assert(atlasIdsSeen[rendererMod.ATLAS_BOLD_25] > 0, 'expected Latin atlas glyphs');
    assert(atlasIdsSeen[rendererMod.ATLAS_CJK_BOLD_25] === 3, 'expected 3 CJK glyphs for 已暂停');

    // Missing rare glyph fallback (e.g. arbitrary user filename) must never throw
    var dRare = new rendererMod.DrawBuf();
    dRare.text(fonts.semi, '调整画面  ·  外滩夜景.jpg', 20, 40, 24, 0xffffffff, 'left', [cjk.semi]);
    assert(dRare.words().length > 0);
    var clipped = rendererMod.truncateText(fonts.semi, '调整画面  ·  very_long_photo_filename_2026.jpg', 24, 220, [cjk.semi]);
    assert(clipped.endsWith('...'));

    // FrameRenderer live language switch uploads CJK atlases & switches HUD button labels immediately
    var FakeRC = createFakeRenderClientClass();
    var renderer = new rendererMod.FrameRenderer({ RenderClient: FakeRC, lang: 'en' });
    renderer.connect();
    return new Promise(function (res) { setImmediate(res); }).then(function () {
        var rc = FakeRC.instances[FakeRC.instances.length - 1];
        assert(rc.atlases[rendererMod.ATLAS_REG_23], 'Latin atlas uploaded on ready');
        assert(!rc.atlases[rendererMod.ATLAS_CJK_BOLD_25], 'CJK atlas not uploaded while in English');

        var img = { w: 1600, h: 1200, rgba: Buffer.alloc(1600 * 1200 * 4) };
        renderer.showViewerPhoto({ id: 'p1', name: 'sunset.jpg', view: { zoom: 1, cx: 0.5, cy: 0.5 } }, img, { index: 1, total: 2, paused: false, canPause: true });
        renderer.setViewerMenuOpen(true);
        assert.strictEqual(renderer.getViewerButtons().buttons[3].label, 'Adjust View');

        var framesBefore = rc.frames.length;
        renderer.setLanguage('zh-CN');
        assert(rc.atlases[rendererMod.ATLAS_CJK_REG_23], 'CJK reg atlas uploaded on live switch to zh-CN');
        assert(rc.atlases[rendererMod.ATLAS_CJK_BOLD_25], 'CJK semi atlas uploaded on live switch to zh-CN');
        assert(rc.frames.length > framesBefore, 'live language switch must immediately redraw visible HUD');
        assert.strictEqual(renderer.getViewerButtons().buttons[0].label, '上一张');
        assert.strictEqual(renderer.getViewerButtons().buttons[3].label, '调整画面');
        assert.strictEqual(renderer.getEditorButtons().buttons[6].label, '铺满');
        assert.strictEqual(renderer.getEditorButtons().buttons[7].label, '完整');
        assert.strictEqual(renderer.getEditorButtons().buttons[10].label, '保存');

        renderer.setLanguage('en');
        assert.strictEqual(renderer.getViewerButtons().buttons[3].label, 'Adjust View');
        renderer.close();
    });
});

test('live in-app Language switching, --currentLanguage / HMIContext detection, and HmiText UTF-8 safety', function () {
    var stageDir = path.join(REPO_ROOT, 'dist', 'picture_frame');
    var dataDir = makeTempDir('pf-i18n-data-');
    var usbDir = makeTempDir('pf-i18n-usb-');
    var tmpStage = makeTempDir('pf-i18n-tmp-');
    function cleanup() { rmrf(dataDir); rmrf(usbDir); rmrf(tmpStage); }

    var driveDir = path.join(usbDir, 'USB1');
    fs.mkdirSync(driveDir);
    fs.writeFileSync(path.join(driveDir, 'car.png'), makeTestPng(320, 240, function () { return [120, 180, 220, 255]; }));

    var hu = huMock.headUnit(stageDir, { dataDir: dataDir });
    attachMockResourceBundle(hu);
    // Wire real kit/hmi_text.js into hu.ui so we verify real UTF-8 StringId slot allocation!
    var hmiTextMod = require(path.join(KIT_DIR, 'runtime', 'hmi_text'));
    var realHmiText = new hmiTextMod.HmiText();
    var nonAsciiRawTextWrites = [];
    var origText = hu.ui.text;
    var origCells = hu.ui.cells;
    hu.ui.text = function (name, txt, row, cell) {
        var c = hu.ui.comp(name);
        return c ? realHmiText.set(c, name, row || 0, cell || 'Text', txt) : origText(name, txt, row, cell);
    };
    hu.ui.cells = function (name, row, obj) {
        var c = hu.ui.comp(name);
        if (!c) return origCells(name, row, obj);
        return Promise.all(Object.keys(obj).map(function (k) {
            return realHmiText.set(c, name, row, k, obj[k]);
        }));
    };
    // Spy on setValue across all components to assert zero raw non-ASCII 'Text' writes
    Object.keys(hu.bundle.strings); // ensure bundle loaded
    var uiDesc = JSON.parse(fs.readFileSync(path.join(stageDir, 'source', 'rhmiData', 'uiDescriptions', 'ID7', 'uiDescription.json'), 'utf8'));
    Object.keys(uiDesc.containers).forEach(function (cid) {
        var cont = uiDesc.containers[cid];
        var comps = cont.components || {};
        Object.keys(comps).forEach(function (compId) {
            var comp = hu.ui.comp(comps[compId].name);
            if (!comp || comp._utf8Spied) return;
            comp._utf8Spied = true;
            var origSetVal = comp.setValue;
            comp.setValue = function (a, b, c, d) {
                var val = d !== undefined ? c : b;
                var type = d !== undefined ? d : c;
                if (type === 'Text' && /[^\x20-\x7e]/.test(String(val == null ? '' : val))) {
                    nonAsciiRawTextWrites.push(comp.getName() + ':' + val);
                }
                return origSetVal.apply(comp, arguments);
            };
        });
    });

    var FakeRC = createFakeRenderClientClass();
    var renderer = new rendererMod.FrameRenderer({ RenderClient: FakeRC, lang: 'zh-CN' });
    renderer.connect();

    var album = new albumMod.AlbumStore({ dataDir: dataDir });
    var usb = new usbMod.UsbBrowser({ usbRoot: usbDir });
    var cliZh = i18n.parseCliLanguage(['node', 'app.js', '--currentLanguage', 'zh_CN']);
    var ctrl = new uiMod.PictureFrameController({
        ui: hu.ui,
        settings: hu.ctx.settings,
        album: album,
        usb: usb,
        renderer: renderer,
        cliLang: cliZh,
        probeLocalSend: function () { return Promise.resolve({ status: 'not_installed', available: false }); },
        dataDir: dataDir,
        tmpStageDir: tmpStage,
        rhmiTextsDir: path.join(stageDir, 'source', 'rhmiData', 'variantGroups', 'Common', 'texts'),
        showDelayMs: 0
    });

    return Promise.resolve(ctrl.init()).then(function () {
        // 1. Auto mode with --currentLanguage zh_CN starts in zh-CN
        assert.strictEqual(ctrl.getActiveLanguage(), 'zh-CN');
        assert.strictEqual(renderer.lang, 'zh-CN');
        assert.strictEqual(hu.ui.comp('HOME_HDR').resolveCell('0:Text'), '欢迎使用数码相框');
        assert.strictEqual(hu.ui.comp('BTN_HOME_EXIT').resolveCell('0:Text'), '退出数码相框');
        assert.strictEqual(hu.ui.comp('BTN_SET_LANGUAGE').resolveCell('0:Text1stRow'), '界面语言');
        assert.strictEqual(hu.ui.comp('BTN_SET_LANGUAGE').resolveCell('0:Text2ndRow'), '自动（跟随车机）');
        assert.strictEqual(hu.bundle.strings.SID_PICTURE_FRAME_SETTINGS_TITLE, '幻灯片设置');

        // 2. Open SETTINGS -> Language -> switch live to English
        return ctrl.openSettings();
    }).then(function () {
        return clickComp(hu, 'BTN_SET_LANGUAGE');
    }).then(function () {
        assert.strictEqual(hu.ui.isVisible('LANGUAGE_POPUP'), true);
        return clickComp(hu, 'BTN_LANG_EN');
    }).then(function () {
        assert.strictEqual(hu.ui.isVisible('LANGUAGE_POPUP'), false);
        assert.strictEqual(hu.ctx.settings.get('language'), 'en');
        assert.strictEqual(ctrl.getActiveLanguage(), 'en');
        assert.strictEqual(renderer.lang, 'en');
        assert.strictEqual(hu.ui.comp('HOME_HDR').resolveCell('0:Text'), 'Welcome to Picture Frame');
        assert.strictEqual(hu.ui.comp('BTN_HOME_EXIT').resolveCell('0:Text'), 'Exit Picture Frame');
        assert.strictEqual(hu.ui.comp('BTN_SET_LANGUAGE').resolveCell('0:Text2ndRow'), 'English');
        assert.strictEqual(hu.bundle.strings.SID_PICTURE_FRAME_SETTINGS_TITLE, 'Slideshow');

        // 3. Switch live to Simplified Chinese manually
        return clickComp(hu, 'BTN_SET_LANGUAGE');
    }).then(function () {
        return clickComp(hu, 'BTN_LANG_ZH_CN');
    }).then(function () {
        assert.strictEqual(hu.ctx.settings.get('language'), 'zh-CN');
        assert.strictEqual(ctrl.getActiveLanguage(), 'zh-CN');
        assert.strictEqual(renderer.lang, 'zh-CN');
        assert.strictEqual(hu.ui.comp('BTN_SET_LANGUAGE').resolveCell('0:Text2ndRow'), '简体中文');
        assert.strictEqual(hu.ui.comp('BTN_HOME_EXIT').resolveCell('0:Text'), '退出数码相框');

        // 4. Switch back to Auto -> live HMIContext overrides CLI, invalid HMIContext2 ignored
        return clickComp(hu, 'BTN_SET_LANGUAGE');
    }).then(function () {
        return clickComp(hu, 'BTN_LANG_AUTO');
    }).then(function () {
        assert.strictEqual(ctrl.getActiveLanguage(), 'zh-CN', 'auto falls back to CLI zh_CN');
        return ctrl.onHmiLanguage('ENGLISCH__US', 'HMIContext');
    }).then(function () {
        assert.strictEqual(ctrl.getActiveLanguage(), 'en', 'live HMIContext English overrides CLI zh_CN');
        return ctrl.onHmiLanguage(11, 'HMIContext');
    }).then(function () {
        assert.strictEqual(ctrl.getActiveLanguage(), 'zh-CN', 'live HMIContext 11 switches to zh-CN');
        return ctrl.onHmiLanguage(255, 'HMIContext2');
    }).then(function () {
        assert.strictEqual(ctrl.getActiveLanguage(), 'zh-CN', 'invalid HMIContext2 must not clobber valid zh-CN');

        // 5. Visit major screens in zh-CN to verify dynamic HmiText slot budget & zero raw non-ASCII Text writes
        return ctrl.openUsbBrowser().then(function () {
            return clickComp(hu, 'BTN_USB_IMPORT_ALL');
        }).then(function () {
            return clickComp(hu, 'BTN_NTC_OK');
        }).then(function () {
            return ctrl.openPhotos();
        }).then(function () {
            return ctrl.openAbout();
        }).then(function () {
            return ctrl.openLocalSend();
        }).then(function () {
            assert.strictEqual(nonAsciiRawTextWrites.length, 0, 'no raw non-ASCII Text writes allowed: ' + nonAsciiRawTextWrites.join(', '));
            assert(realHmiText.slots.size < 100, 'dynamic HmiText slots must stay well under 128 (used ' + realHmiText.slots.size + ')');
            ctrl.shutdown();
            cleanup();
        });
    }).catch(function (err) {
        try { ctrl.shutdown(); } catch (e) {}
        cleanup();
        throw err;
    });
});

/* ---------------- Runner ---------------- */

function runNext(idx) {
    if (idx >= queue.length) {
        console.log('\n' + passed + ' passed, ' + failed + ' failed');
        process.exit(failed ? 1 : 0);
        return;
    }
    var item = queue[idx];
    Promise.resolve().then(function () {
        return item.fn();
    }).then(function () {
        passed++;
        console.log('  PASS  ' + item.name);
        runNext(idx + 1);
    }).catch(function (err) {
        failed++;
        console.error('  FAIL  ' + item.name);
        console.error('        ' + ((err && err.stack) || err));
        runNext(idx + 1);
    });
}

runNext(0);
