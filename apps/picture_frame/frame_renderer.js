'use strict';
/**
 * frame_renderer.js - Full-screen GPU Picture Frame viewer & interactive Crop/Position Editor
 * powered by mgu-render/1 (OpenGL ES 2 on BMW iDrive 7).
 *
 * Features:
 *   - Edge-to-edge 1920x720 photo display using X_PIXMAP (linear filtered) + OP_ALPHA crossfade
 *   - Click-anywhere translucent floating menu overlay (Prev / Pause / Next / Adjust View / Settings / Exit)
 *   - Full-screen Crop & Position Editor with all 3 input methods:
 *       1. True 2-finger pinch-to-zoom & 1-finger drag via mgu-render X_FINGERS (with TOUCH fallback)
 *       2. On-screen translucent HUD buttons (- / + / arrows / Fill / Fit / Reset / Cancel / Save)
 *       3. iDrive controller (rotary knob zoom, 4-way tilt pan, press to focus Save/Dock)
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */

var fs = require('fs');
var path = require('path');
var zlib = require('zlib');
var EventEmitter = require('events');
var renderMod = require('./lib/mgu_render_client');
var viewport = require('./viewport');
var i18n = require('./i18n');

var OP = {
    CLEAR: 1,
    RECT: 2,
    RRECT: 4,
    RSTROKE: 5,
    LINE: 9,
    GLYPHS: 11,
    CLIP: 13,
    NOCLIP: 14,
    ALPHA: 16,
    IMAGE: 18
};

var PIX_SLOT_A = 1;
var PIX_SLOT_B = 2;
var ATLAS_REG_23 = 101;
var ATLAS_BOLD_25 = 102;
var ATLAS_BOLD_33 = 103;
var ATLAS_CJK_REG_23 = 111;
var ATLAS_CJK_BOLD_25 = 112;
var ATLAS_CJK_BOLD_33 = 113;

var FADE_DURATION_MS = 420;
var MENU_AUTO_HIDE_MS = 8500;
var GRID_HIDE_MS = 1200;
var KEEPALIVE_MS = 950;
var PIX_STRIP_ROWS = 128;
var REDRAW_FALLBACK_MS = 45;

var TILT_DIR = {
    1: 'N', 2: 'N', NORD_KURZ_GEDRUECKT: 'N', NORD_LANG_GEDRUECKT: 'N',
    4: 'E', 5: 'E', OST_KURZ_GEDRUECKT: 'E', OST_LANG_GEDRUECKT: 'E',
    7: 'S', 8: 'S', SUED_KURZ_GEDRUECKT: 'S', SUED_LANG_GEDRUECKT: 'S',
    10: 'W', 11: 'W', WEST_KURZ_GEDRUECKT: 'W', WEST_LANG_GEDRUECKT: 'W'
};

var PUSH_DOWN = {
    1: true, 2: true,
    DREHGEBER_KURZ_GEDRUECKT: true,
    DREHGEBER_LANG_GEDRUECKT: true
};

// Strictly neutral monochrome palette (R === G === B on every tone — zero blue tint)
var COLOR_BLACK = 0x000000ff;
var COLOR_BLACK_ALT = 0x010101ff;
var COLOR_HUD_BG = 0x141414e0;
var COLOR_HUD_BORDER = 0x666666b0;
var COLOR_HUD_BORDER_ALT = 0x6c6c6cb2;
var COLOR_BTN_BG = 0x262626e8;
var COLOR_BTN_ACTIVE = 0x424242f2;
var COLOR_BTN_PRIMARY = 0xeaeaeaf5;
var COLOR_BTN_PRIMARY_PRESS = 0xffffffff;
var COLOR_FOCUS_RING = 0xf2f2f2ff;
var COLOR_TEXT = 0xf4f4f4ff;
var COLOR_TEXT_DIM = 0xa8a8a8ff;
var COLOR_TEXT_DARK = 0x111111ff;
var COLOR_GRID = 0xffffff44;
var COLOR_PHOTO_BORDER = 0xffffff66;

var PALETTE = {
    black: COLOR_BLACK,
    blackAlt: COLOR_BLACK_ALT,
    hudBg: COLOR_HUD_BG,
    hudBorder: COLOR_HUD_BORDER,
    hudBorderAlt: COLOR_HUD_BORDER_ALT,
    btnBg: COLOR_BTN_BG,
    btnActive: COLOR_BTN_ACTIVE,
    btnPrimary: COLOR_BTN_PRIMARY,
    btnPrimaryPress: COLOR_BTN_PRIMARY_PRESS,
    focusRing: COLOR_FOCUS_RING,
    text: COLOR_TEXT,
    textDim: COLOR_TEXT_DIM,
    textDark: COLOR_TEXT_DARK,
    grid: COLOR_GRID,
    photoBorder: COLOR_PHOTO_BORDER
};

var loadedFonts = null;
var loadedCjkFonts = null;
var cjkFontsChecked = false;

function unpackFontSpec(id, spec) {
    if (!spec) return null;
    return {
        id: id,
        size: spec.size,
        ascent: spec.ascent,
        descent: spec.descent,
        atlasW: spec.atlasW,
        atlasH: spec.atlasH,
        glyphs: spec.glyphs,
        alpha: zlib.inflateSync(Buffer.from(spec.alpha, 'base64'))
    };
}

function loadHudFonts() {
    if (loadedFonts) return loadedFonts;
    try {
        var fontPath = path.join(__dirname, 'lib', 'inter_hud.json');
        var raw = JSON.parse(fs.readFileSync(fontPath, 'utf8'));
        loadedFonts = {
            reg: unpackFontSpec(ATLAS_REG_23, raw.regular23),
            semi: unpackFontSpec(ATLAS_BOLD_25, raw.semibold25),
            title: unpackFontSpec(ATLAS_BOLD_33, raw.semibold33)
        };
    } catch (e) {
        loadedFonts = null;
    }
    return loadedFonts;
}

function loadCjkHudFonts() {
    if (cjkFontsChecked) return loadedCjkFonts;
    cjkFontsChecked = true;
    try {
        var cjkPath = path.join(__dirname, 'lib', 'cjk_hud.json');
        if (!fs.existsSync(cjkPath)) return null;
        var raw = JSON.parse(fs.readFileSync(cjkPath, 'utf8'));
        var reg = unpackFontSpec(ATLAS_CJK_REG_23, raw.regular23);
        var semi = unpackFontSpec(ATLAS_CJK_BOLD_25, raw.semibold25);
        var title = raw.semibold33 ? unpackFontSpec(ATLAS_CJK_BOLD_33, raw.semibold33) : semi;
        loadedCjkFonts = {
            reg: reg || semi,
            semi: semi || reg,
            title: title || semi || reg
        };
    } catch (e) {
        loadedCjkFonts = null;
    }
    return loadedCjkFonts;
}

function resolveGlyphForChar(font, cp, fallbacks) {
    if (font && font.glyphs && font.glyphs[cp]) {
        return { font: font, g: font.glyphs[cp] };
    }
    if (fallbacks) {
        if (Array.isArray(fallbacks)) {
            for (var i = 0; i < fallbacks.length; i++) {
                var fb = fallbacks[i];
                if (fb && fb.glyphs && fb.glyphs[cp]) {
                    return { font: fb, g: fb.glyphs[cp] };
                }
            }
        } else if (fallbacks.glyphs && fallbacks.glyphs[cp]) {
            return { font: fallbacks, g: fallbacks.glyphs[cp] };
        }
    }
    if (font && font.glyphs && font.glyphs[63]) {
        return { font: font, g: font.glyphs[63] };
    }
    return null;
}

function measureText(font, str, targetSize, fallbacks) {
    if (!font || !str) return 0;
    var s = String(str);
    var w = 0;
    for (var i = 0; i < s.length; i++) {
        var cp = s.charCodeAt(i);
        var hit = resolveGlyphForChar(font, cp, fallbacks);
        if (hit) w += hit.g[6] * (targetSize / hit.font.size);
    }
    return w;
}

function truncateText(font, str, targetSize, maxW, fallbacks) {
    var s = String(str || '');
    if (!font || !s || maxW <= 0) return s;
    if (measureText(font, s, targetSize, fallbacks) <= maxW) return s;
    var ell = '...';
    var ellW = measureText(font, ell, targetSize, fallbacks);
    var lo = 0;
    var hi = s.length;
    while (lo < hi) {
        var mid = (lo + hi + 1) >> 1;
        if (measureText(font, s.slice(0, mid), targetSize, fallbacks) + ellW <= maxW) lo = mid;
        else hi = mid - 1;
    }
    return s.slice(0, Math.max(1, lo)) + ell;
}

function DrawBuf() {
    this.buf = new ArrayBuffer(16384);
    this.u = new Uint32Array(this.buf);
    this.f = new Float32Array(this.buf);
    this.n = 0;
}

DrawBuf.prototype._grow = function (need) {
    if (this.n + need <= this.u.length) return;
    var len = this.u.length * 2;
    while (len < this.n + need) len *= 2;
    var nb = new ArrayBuffer(len * 4);
    new Uint32Array(nb).set(this.u.subarray(0, this.n));
    this.buf = nb;
    this.u = new Uint32Array(nb);
    this.f = new Float32Array(nb);
};

DrawBuf.prototype.words = function () {
    return this.u.subarray(0, this.n);
};

DrawBuf.prototype.clear = function (c) {
    this._grow(2);
    this.u[this.n++] = OP.CLEAR;
    this.u[this.n++] = c >>> 0;
    return this;
};

DrawBuf.prototype.rect = function (x, y, w, h, c) {
    if (!(w > 0 && h > 0)) return this;
    this._grow(6);
    var i = this.n;
    this.u[i] = OP.RECT;
    this.f[i + 1] = x; this.f[i + 2] = y; this.f[i + 3] = w; this.f[i + 4] = h;
    this.u[i + 5] = c >>> 0;
    this.n += 6;
    return this;
};

DrawBuf.prototype.rrect = function (x, y, w, h, r, c) {
    if (!(w > 0 && h > 0)) return this;
    this._grow(7);
    var i = this.n;
    this.u[i] = OP.RRECT;
    this.f[i + 1] = x; this.f[i + 2] = y; this.f[i + 3] = w; this.f[i + 4] = h; this.f[i + 5] = r;
    this.u[i + 6] = c >>> 0;
    this.n += 7;
    return this;
};

DrawBuf.prototype.rstroke = function (x, y, w, h, r, lw, c) {
    if (!(w > 0 && h > 0)) return this;
    this._grow(8);
    var i = this.n;
    this.u[i] = OP.RSTROKE;
    this.f[i + 1] = x; this.f[i + 2] = y; this.f[i + 3] = w; this.f[i + 4] = h;
    this.f[i + 5] = r; this.f[i + 6] = lw;
    this.u[i + 7] = c >>> 0;
    this.n += 8;
    return this;
};

DrawBuf.prototype.line = function (x1, y1, x2, y2, lw, c) {
    this._grow(7);
    var i = this.n;
    this.u[i] = OP.LINE;
    this.f[i + 1] = x1; this.f[i + 2] = y1; this.f[i + 3] = x2; this.f[i + 4] = y2;
    this.f[i + 5] = lw;
    this.u[i + 6] = c >>> 0;
    this.n += 7;
    return this;
};

DrawBuf.prototype.clip = function (x, y, w, h) {
    this._grow(5);
    var i = this.n;
    this.u[i] = OP.CLIP;
    this.f[i + 1] = x; this.f[i + 2] = y; this.f[i + 3] = w; this.f[i + 4] = h;
    this.n += 5;
    return this;
};

DrawBuf.prototype.noclip = function () {
    this._grow(1);
    this.u[this.n++] = OP.NOCLIP;
    return this;
};

DrawBuf.prototype.alpha = function (a) {
    this._grow(2);
    var i = this.n;
    this.u[i] = OP.ALPHA;
    this.f[i + 1] = a;
    this.n += 2;
    return this;
};

DrawBuf.prototype.image = function (id, x, y, w, h, r) {
    if (!(w > 0 && h > 0)) return this;
    this._grow(7);
    var i = this.n;
    this.u[i] = OP.IMAGE;
    this.f[i + 1] = x; this.f[i + 2] = y; this.f[i + 3] = w; this.f[i + 4] = h;
    this.f[i + 5] = r || 0;
    this.u[i + 6] = id >>> 0;
    this.n += 7;
    return this;
};

DrawBuf.prototype.text = function (font, str, x, y, size, color, align, fallbacks) {
    if (!font || !str) return this;
    var s = String(str);
    var pen = x;
    if (align === 'center' || align === 'right') {
        var tw = measureText(font, s, size, fallbacks);
        pen = align === 'center' ? (x - tw * 0.5) : (x - tw);
    }
    var runFontId = null;
    var runHead = -1;
    var runCnt = 0;
    var curIdx = this.n;
    var self = this;

    function flushRun() {
        if (runCnt > 0 && runHead >= 0) {
            self.u[runHead] = OP.GLYPHS;
            self.u[runHead + 1] = runFontId >>> 0;
            self.u[runHead + 2] = color >>> 0;
            self.u[runHead + 3] = runCnt >>> 0;
            self.n = curIdx;
        }
        runFontId = null;
        runHead = -1;
        runCnt = 0;
    }

    for (var k = 0; k < s.length; k++) {
        var cp = s.charCodeAt(k);
        var hit = resolveGlyphForChar(font, cp, fallbacks);
        if (!hit) continue;
        var f = hit.font;
        var g = hit.g;
        var sc = size / f.size;
        var gx = g[0], gy = g[1], gw = g[2], gh = g[3];
        if (gw > 0 && gh > 0) {
            if (runFontId !== f.id) {
                flushRun();
                this._grow(4 + 8);
                runHead = this.n;
                runFontId = f.id;
                curIdx = runHead + 4;
                runCnt = 0;
            } else {
                var needFromBase = (curIdx - this.n) + 8;
                if (this.n + needFromBase > this.u.length) {
                    var savedN = this.n;
                    this.n = curIdx;
                    this._grow(8);
                    this.n = savedN;
                }
            }
            this.f[curIdx++] = pen + g[4] * sc;
            this.f[curIdx++] = y + g[5] * sc;
            this.f[curIdx++] = gw * sc;
            this.f[curIdx++] = gh * sc;
            this.f[curIdx++] = gx;
            this.f[curIdx++] = gy;
            this.f[curIdx++] = gx + gw;
            this.f[curIdx++] = gy + gh;
            runCnt++;
        }
        pen += g[6] * sc;
    }
    flushRun();
    return this;
};

function drawArrowGlyph(d, dir, cx, cy, sz, color) {
    var r = sz * 0.42;
    var lw = 3.2;
    if (dir === 'left') {
        d.line(cx + r * 0.5, cy - r, cx - r * 0.5, cy, lw, color);
        d.line(cx - r * 0.5, cy, cx + r * 0.5, cy + r, lw, color);
    } else if (dir === 'right') {
        d.line(cx - r * 0.5, cy - r, cx + r * 0.5, cy, lw, color);
        d.line(cx + r * 0.5, cy, cx - r * 0.5, cy + r, lw, color);
    } else if (dir === 'up') {
        d.line(cx - r, cy + r * 0.45, cx, cy - r * 0.5, lw, color);
        d.line(cx, cy - r * 0.5, cx + r, cy + r * 0.45, lw, color);
    } else if (dir === 'down') {
        d.line(cx - r, cy - r * 0.45, cx, cy + r * 0.5, lw, color);
        d.line(cx, cy + r * 0.5, cx + r, cy - r * 0.45, lw, color);
    } else if (dir === 'plus') {
        d.line(cx - r, cy, cx + r, cy, lw, color);
        d.line(cx, cy - r, cx, cy + r, lw, color);
    } else if (dir === 'minus') {
        d.line(cx - r, cy, cx + r, cy, lw, color);
    }
}

function hitRect(rect, x, y) {
    return x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;
}

function FrameRenderer(opts) {
    EventEmitter.call(this);
    opts = opts || {};
    this.appId = opts.appId || 'picture_frame';
    this.log = opts.log || { info: function () {}, warn: function () {}, error: function () {} };
    this.RenderClientClass = opts.RenderClient || renderMod.RenderClient;
    this.gpuOpts = opts.gpuOpts || {};
    this.now = opts.now || Date.now;

    this.fonts = loadHudFonts();
    this.lang = i18n.normalizeActiveLang(opts.lang || 'en');
    this.cjkFonts = this.lang === 'zh-CN' ? loadCjkHudFonts() : null;
    this.gpu = null;
    this.ready = false;
    this.info = null;
    this.screen = { w: viewport.DEFAULT_VP_W, h: viewport.DEFAULT_VP_H };
    this.shown = false;

    // Mode: 'idle' | 'viewer' | 'editor'
    this.mode = 'idle';

    // Uploaded pixmap tracking
    this.activeSlot = PIX_SLOT_A;
    this.prevSlot = PIX_SLOT_B;
    this.slotMeta = {};
    this.slotMeta[PIX_SLOT_A] = null; // { photoId, w, h }
    this.slotMeta[PIX_SLOT_B] = null;

    // Viewer state
    this.viewerPhoto = null;      // { id, name, w, h, view }
    this.viewerMeta = { index: 0, total: 0, paused: false, canPause: true };
    this.viewerPrevPhoto = null;  // previous photo during fade
    this.viewerFadeStart = 0;
    this.viewerFading = false;
    this.viewerMenuOpen = false;
    this.viewerFocusIdx = 4;      // default focus on Menu when opened by controller
    this.viewerPressedId = null;
    this._menuTimer = null;

    // Editor state
    this.editorPhoto = null;      // { id, name, w, h }
    this.editorView = null;       // live draft { zoom, cx, cy }
    this.editorOrigView = null;   // initial view for Reset/Cancel
    this.editorDockFocus = false; // false = Adjust mode (knob zooms, tilt pans), true = Dock focus
    this.editorFocusIdx = 10;     // default focus on Save button
    this.editorPressedId = null;
    this.editorGridUntil = 0;
    this.editorLimitNote = '';
    this.editorLimitUntil = 0;
    this._gridTimer = null;
    this._inputPulse = 0;
    this._dirty = false;
    this._flushTimer = null;

    // Multi-touch / touch gesture tracking
    this._fingers = Object.create(null); // id -> { id, x, y, startX, startY, btnId }
    this._pinchPrev = null;              // { mx, my, dist }
    this._dragPrev = null;               // { id, x, y, moved }
    this._tapCandidate = null;           // { x, y, moved, btnId }

    // Controller state (shared for X_CCU and FrontCCU fallback)
    this._ccuPos = null;
    this._ccuPressed = false;
    this._ccuTilt = null;
    this._ccuTiltTimer = null;
    this._lastCcuEventAt = 0;

    // Keepalive timer for mgu-render (3s silence rule)
    this._aliveTimer = null;
    this._connected = false;
}

FrameRenderer.prototype = Object.create(EventEmitter.prototype);
FrameRenderer.prototype.constructor = FrameRenderer;

FrameRenderer.prototype.isAvailable = function () {
    return Boolean(this.ready && this.gpu && this.gpu.native);
};

FrameRenderer.prototype.connect = function () {
    if (this.gpu) return this;
    var self = this;
    var gpu = new this.RenderClientClass(this.appId, this.log, Object.assign({ mode: 'layer' }, this.gpuOpts));
    this.gpu = gpu;

    gpu.on('ready', function (screen, info) {
        self.screen = (screen && screen.w > 0 && screen.h > 0)
            ? { w: screen.w, h: screen.h }
            : { w: viewport.DEFAULT_VP_W, h: viewport.DEFAULT_VP_H };
        self.info = info || null;
        self.ready = Boolean(info && info.modes && info.modes.indexOf('layer') >= 0);
        self._connected = true;
        self.slotMeta[PIX_SLOT_A] = null;
        self.slotMeta[PIX_SLOT_B] = null;

        if (self.ready) {
            gpu.mode('layer');
            gpu.place({ x: 0, y: 0, w: self.screen.w, h: self.screen.h, scale: 1, ox: 0, oy: 0 });
            gpu.fps(60);
            self._uploadHudFonts();
            if (self.lang === 'zh-CN') {
                self._uploadCjkFonts();
            }
            if (info && info.fingers) {
                gpu.fingers(true);
            }
            self.log.info('mgu-render ready: ' + self.screen.w + 'x' + self.screen.h +
                ' touch=' + Boolean(info.touch) + ' fingers=' + Boolean(info.fingers) +
                ' controller=' + Boolean(info.controller));
            if (self.mode !== 'idle' && self.shown) {
                self._applyActiveInputClaims();
                gpu.show(true);
                self.emit('needReload');
                self.redraw();
            }
        }
        self.emit('ready', self.ready, self.screen, self.info);
    });

    gpu.on('tick', function () {
        if (!self.shown) return;
        if (self._dirty) {
            self._dirty = false;
            if (self._flushTimer) { clearTimeout(self._flushTimer); self._flushTimer = null; }
            self.redraw();
            return;
        }
        if (self.mode === 'viewer' && self.viewerFading) {
            self.redraw();
        }
    });

    gpu.on('renderer-error', function (msg) {
        self.log.warn('mgu-render error: ' + msg);
        self.emit('rendererError', msg);
    });

    gpu.on('finger', function (phase, id, x, y) {
        self.handleFingerEvent(phase, id, x, y);
    });

    gpu.on('touch', function (phase, x, y) {
        // Only used when X_FINGERS is not active
        if (self.info && self.info.fingers) return;
        self.handleFingerEvent(phase, 0, x, y);
    });

    gpu.on('ccu', function (ev) {
        self._lastCcuEventAt = self.now();
        self.handleCcuEvent(ev);
    });

    gpu.on('closed', function () {
        var prevMode = self.mode;
        self._clearGestures();
        self._stopTiltRepeat();
        if (self._menuTimer) { clearTimeout(self._menuTimer); self._menuTimer = null; }
        if (self._gridTimer) { clearTimeout(self._gridTimer); self._gridTimer = null; }
        if (self._flushTimer) { clearTimeout(self._flushTimer); self._flushTimer = null; }
        self._dirty = false;
        self.viewerMenuOpen = false;
        self.viewerFading = false;
        self.mode = 'idle';
        self.shown = false;
        self._stopKeepalive();
        self._releaseInputClaims();
        self.emit('closedByHmi', prevMode);
    });

    gpu.on('state', function (st) {
        if (st && !st.onScreen) {
            self._clearGestures();
            self._stopTiltRepeat();
        }
    });

    gpu.on('close', function () {
        self.ready = false;
        self._connected = false;
        self.slotMeta[PIX_SLOT_A] = null;
        self.slotMeta[PIX_SLOT_B] = null;
        self._clearGestures();
        self._stopTiltRepeat();
        self.emit('disconnected');
    });

    gpu.connect();
    return this;
};

FrameRenderer.prototype._uploadHudFonts = function () {
    if (!this.gpu || !this.ready || !this.fonts) return;
    var list = [this.fonts.reg, this.fonts.semi, this.fonts.title];
    for (var i = 0; i < list.length; i++) {
        var f = list[i];
        if (f && typeof this.gpu.uploadAtlas === 'function') {
            this.gpu.uploadAtlas(f.id, f.atlasW, f.atlasH, f.alpha);
        }
    }
};

FrameRenderer.prototype._uploadCjkFonts = function () {
    if (!this.cjkFonts) this.cjkFonts = loadCjkHudFonts();
    if (!this.gpu || !this.ready || !this.cjkFonts) return;
    var seen = Object.create(null);
    var list = [this.cjkFonts.reg, this.cjkFonts.semi, this.cjkFonts.title];
    for (var i = 0; i < list.length; i++) {
        var f = list[i];
        if (f && !seen[f.id] && typeof this.gpu.uploadAtlas === 'function') {
            seen[f.id] = true;
            this.gpu.uploadAtlas(f.id, f.atlasW, f.atlasH, f.alpha);
        }
    }
};

FrameRenderer.prototype._fallbacksFor = function (role) {
    if (!this.cjkFonts) return null;
    if (role === 'reg') {
        return this.cjkFonts.reg !== this.cjkFonts.semi
            ? [this.cjkFonts.reg, this.cjkFonts.semi]
            : [this.cjkFonts.reg];
    }
    if (role === 'title') {
        return [this.cjkFonts.title || this.cjkFonts.semi];
    }
    return [this.cjkFonts.semi || this.cjkFonts.reg];
};

FrameRenderer.prototype._t = function (key, fallback) {
    var args = Array.prototype.slice.call(arguments, 2);
    return i18n.tr.apply(null, [this.lang, key, fallback].concat(args));
};

FrameRenderer.prototype.setLanguage = function (lang) {
    var next = i18n.normalizeActiveLang(lang);
    var changed = next !== this.lang;
    this.lang = next;
    if (next === 'zh-CN') {
        if (!this.cjkFonts) this.cjkFonts = loadCjkHudFonts();
        this._uploadCjkFonts();
    }
    if (changed && this.shown && this.ready) {
        this.redraw();
    }
};

FrameRenderer.prototype._startKeepalive = function () {
    if (this._aliveTimer) return;
    var self = this;
    this._aliveTimer = setInterval(function () {
        if (!self.shown || !self.ready || !self.gpu) return;
        if (typeof self.gpu.alive === 'function') {
            self.gpu.alive();
        }
    }, KEEPALIVE_MS);
    if (this._aliveTimer.unref) this._aliveTimer.unref();
};

FrameRenderer.prototype._stopKeepalive = function () {
    if (this._aliveTimer) {
        clearInterval(this._aliveTimer);
        this._aliveTimer = null;
    }
};

FrameRenderer.prototype._applyActiveInputClaims = function () {
    if (!this.gpu || !this.ready) return;
    // Overscan claim slightly past screen edges so bezel touches/pinches never trigger touch_outside CLOSED
    var fullClaim = [{ x: -64, y: -64, w: this.screen.w + 128, h: this.screen.h + 128 }];
    if (this.info && this.info.touch) {
        this.gpu.claim(fullClaim);
    }
    if (this.info && this.info.fingers) {
        this.gpu.fingers(true);
    }
    if (this.info && this.info.controller) {
        this.gpu.grab(true);
    }
};

FrameRenderer.prototype._releaseInputClaims = function () {
    if (!this.gpu || !this.ready) return;
    try { this.gpu.claim([]); } catch (e) {}
    try { this.gpu.grab(false); } catch (e) {}
};

FrameRenderer.prototype._uploadPhotoToSlot = function (slotId, photoId, img) {
    if (!this.gpu || !this.ready || !img || !img.rgba || !img.w || !img.h) return false;
    var existing = this.slotMeta[slotId];
    if (existing && existing.photoId === photoId && existing.w === img.w && existing.h === img.h) {
        return true;
    }
    var maxSide = (this.info && this.info.pixmapSide) || 2048;
    if (img.w > maxSide || img.h > maxSide) return false;

    this.gpu.pixmap(slotId, img.w, img.h, 'rgbx', 'linear');
    for (var y = 0; y < img.h; y += PIX_STRIP_ROWS) {
        var h = Math.min(PIX_STRIP_ROWS, img.h - y);
        this.gpu.pixels(slotId, [{ x: 0, y: y, w: img.w, h: h }], img.rgba, false);
    }
    this.slotMeta[slotId] = { photoId: photoId, w: img.w, h: img.h };
    return true;
};

FrameRenderer.prototype._requestRedraw = function () {
    if (!this.ready || !this.gpu || !this.shown) return false;
    if (this.gpu.waiting) {
        this._dirty = true;
        if (!this._flushTimer) {
            var self = this;
            this._flushTimer = setTimeout(function () {
                self._flushTimer = null;
                if (self._dirty && self.shown && self.ready && self.gpu) {
                    self._dirty = false;
                    self.redraw();
                }
            }, REDRAW_FALLBACK_MS);
            if (this._flushTimer.unref) this._flushTimer.unref();
        }
        return true;
    }
    this._dirty = false;
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
    return this.redraw();
};

/**
 * Pre-uploads the upcoming slideshow photo into the spare GPU pixmap slot for instant transition.
 */
FrameRenderer.prototype.preuploadNext = function (photoId, img) {
    if (!this.ready || !photoId || !img || this.mode !== 'viewer' || this.viewerFading) return false;
    if (this.viewerPhoto && this.viewerPhoto.id === photoId) return true;
    return this._uploadPhotoToSlot(this.prevSlot, photoId, img);
};

/* ---------------- Viewer Mode ---------------- */

FrameRenderer.prototype.showViewerPhoto = function (photo, img, meta, opts) {
    opts = opts || {};
    this._clearGestures();
    this._stopTiltRepeat();
    this.mode = 'viewer';
    this.viewerMeta = Object.assign({ index: 1, total: 1, paused: false, canPause: true }, meta || {});

    var canFade = Boolean(
        opts.fade &&
        this.shown &&
        this.viewerPhoto &&
        this.viewerPhoto.id !== photo.id &&
        this.slotMeta[this.activeSlot] &&
        this.slotMeta[this.activeSlot].photoId === this.viewerPhoto.id
    );

    if (canFade) {
        var oldSlot = this.activeSlot;
        var nextSlot = (oldSlot === PIX_SLOT_A) ? PIX_SLOT_B : PIX_SLOT_A;
        this.viewerPrevPhoto = this.viewerPhoto;
        this.prevSlot = oldSlot;
        this.activeSlot = nextSlot;
        this._uploadPhotoToSlot(this.activeSlot, photo.id, img);
        this.viewerFadeStart = this.now();
        this.viewerFading = true;
    } else {
        this.viewerPrevPhoto = null;
        this.viewerFading = false;
        this._uploadPhotoToSlot(this.activeSlot, photo.id, img);
    }

    this.viewerPhoto = {
        id: photo.id,
        name: photo.name || this._t('hud.defaultPhoto', 'Photo'),
        w: img.w,
        h: img.h,
        view: viewport.normalizeView(photo.view, img.w, img.h, this.screen.w, this.screen.h)
    };

    if (!this.shown && this.ready) {
        this.shown = true;
        this._applyActiveInputClaims();
        this.gpu.show(true);
        this._startKeepalive();
    }
    this.redraw();
};

FrameRenderer.prototype.updateViewerMeta = function (meta) {
    this.viewerMeta = Object.assign(this.viewerMeta, meta || {});
    if (this.shown && this.mode === 'viewer') this.redraw();
};

FrameRenderer.prototype.setViewerMenuOpen = function (open) {
    var next = Boolean(open);
    if (this._menuTimer) {
        clearTimeout(this._menuTimer);
        this._menuTimer = null;
    }
    this.viewerMenuOpen = next;
    this.viewerPressedId = null;
    if (next) {
        this._resetMenuAutoHide();
    }
    if (this.shown && this.mode === 'viewer') {
        this.redraw();
    }
};

FrameRenderer.prototype._resetMenuAutoHide = function () {
    if (this._menuTimer) {
        clearTimeout(this._menuTimer);
        this._menuTimer = null;
    }
    if (!this.viewerMenuOpen) return;
    var self = this;
    this._menuTimer = setTimeout(function () {
        self._menuTimer = null;
        if (self.mode === 'viewer' && self.viewerMenuOpen) {
            self.viewerMenuOpen = false;
            self.redraw();
        }
    }, MENU_AUTO_HIDE_MS);
    if (this._menuTimer.unref) this._menuTimer.unref();
};

/* ---------------- Editor Mode ---------------- */

FrameRenderer.prototype.showEditor = function (photo, img, draftView) {
    this._clearGestures();
    this._stopTiltRepeat();
    if (this._menuTimer) { clearTimeout(this._menuTimer); this._menuTimer = null; }

    this.mode = 'editor';
    this.viewerMenuOpen = false;
    this.viewerFading = false;
    this.viewerPrevPhoto = null;

    // Free the spare viewer texture slot while editing to keep GPU memory minimal
    if (this.gpu && this.ready && this.slotMeta[this.prevSlot] && typeof this.gpu.dropPixmap === 'function') {
        try { this.gpu.dropPixmap(this.prevSlot); } catch (e) {}
        this.slotMeta[this.prevSlot] = null;
    }

    this._uploadPhotoToSlot(this.activeSlot, photo.id, img);
    this.editorPhoto = {
        id: photo.id,
        name: photo.name || this._t('hud.defaultPhoto', 'Photo'),
        w: img.w,
        h: img.h
    };
    this.editorOrigView = viewport.normalizeView(photo.view, img.w, img.h, this.screen.w, this.screen.h);
    this.editorView = draftView
        ? viewport.normalizeView(draftView, img.w, img.h, this.screen.w, this.screen.h)
        : Object.assign({}, this.editorOrigView);
    this.editorDockFocus = false;
    this.editorFocusIdx = 10; // Save button
    this.editorPressedId = null;
    this.editorLimitNote = '';
    this.editorLimitUntil = 0;
    this._flashEditorGrid();

    if (!this.shown && this.ready) {
        this.shown = true;
        this._applyActiveInputClaims();
        this.gpu.show(true);
        this._startKeepalive();
    } else if (this.ready) {
        this._applyActiveInputClaims();
    }
    this.redraw();
};

FrameRenderer.prototype.getEditorView = function () {
    return this.editorView ? Object.assign({}, this.editorView) : null;
};

FrameRenderer.prototype._flashEditorGrid = function () {
    this.editorGridUntil = this.now() + GRID_HIDE_MS;
    if (this._gridTimer) return;
    var self = this;
    function schedule() {
        var rem = self.editorGridUntil - self.now();
        if (rem <= 0) {
            self._gridTimer = null;
            if (self.mode === 'editor' && self.shown) {
                self._requestRedraw();
            }
            return;
        }
        self._gridTimer = setTimeout(schedule, Math.min(rem + 40, GRID_HIDE_MS + 40));
        if (self._gridTimer.unref) self._gridTimer.unref();
    }
    schedule();
};

FrameRenderer.prototype._noteEditorInput = function (prevView, nextView, limitNote) {
    this._inputPulse = (this._inputPulse + 1) & 1;
    var changed = !prevView || !nextView ||
        Math.abs(prevView.zoom - nextView.zoom) > 0.0005 ||
        Math.abs(prevView.cx - nextView.cx) > 0.0002 ||
        Math.abs(prevView.cy - nextView.cy) > 0.0002;
    if (!changed && limitNote) {
        this.editorLimitNote = limitNote;
        this.editorLimitUntil = this.now() + 900;
    } else if (changed) {
        this.editorLimitNote = '';
        this.editorLimitUntil = 0;
    }
};

/* ---------------- Hide / Shutdown ---------------- */

FrameRenderer.prototype.hide = function () {
    this._clearGestures();
    this._stopTiltRepeat();
    if (this._menuTimer) { clearTimeout(this._menuTimer); this._menuTimer = null; }
    if (this._gridTimer) { clearTimeout(this._gridTimer); this._gridTimer = null; }
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
    this._dirty = false;
    this.viewerMenuOpen = false;
    this.viewerFading = false;
    this.mode = 'idle';
    this.shown = false;
    this._stopKeepalive();
    this._releaseInputClaims();
    if (this.gpu && this.ready) {
        this.gpu.show(false);
    }
};

FrameRenderer.prototype.close = function () {
    this.hide();
    if (this.gpu) {
        try { this.gpu.close(); } catch (e) {}
        this.gpu = null;
    }
    this.ready = false;
};

/* ---------------- Button Layouts ---------------- */

FrameRenderer.prototype.getViewerButtons = function () {
    var W = this.screen.w;
    var H = this.screen.h;
    var pauseLabel = this.viewerMeta.paused
        ? this._t('hud.play', 'Play')
        : this._t('hud.pause', 'Pause');
    var specs = [
        { id: 'prev', label: this._t('hud.prev', 'Prev'), icon: 'left', w: 170 },
        { id: 'pause', label: pauseLabel, w: 165, disabled: !this.viewerMeta.canPause },
        { id: 'next', label: this._t('hud.next', 'Next'), icon: 'right', w: 170 },
        { id: 'adjust', label: this._t('hud.adjust', 'Adjust View'), w: 225 },
        { id: 'menu', label: this._t('hud.menu', 'Menu'), w: 175 },
        { id: 'exit', label: this._t('hud.exit', 'Exit'), w: 150 }
    ];
    var gap = 14;
    var padX = 18;
    var totalW = padX * 2 + gap * (specs.length - 1);
    for (var i = 0; i < specs.length; i++) totalW += specs[i].w;
    var scale = totalW > (W - 40) ? (W - 40) / totalW : 1;
    var dockW = totalW * scale;
    var dockH = 92;
    var dockX = (W - dockW) * 0.5;
    var dockY = H - dockH - 24;
    var btnH = 68;
    var btnY = dockY + (dockH - btnH) * 0.5;

    var curX = dockX + padX * scale;
    var out = [];
    for (var j = 0; j < specs.length; j++) {
        var bw = specs[j].w * scale;
        out.push({
            id: specs[j].id,
            label: specs[j].label,
            icon: specs[j].icon || null,
            disabled: Boolean(specs[j].disabled),
            x: curX,
            y: btnY,
            w: bw,
            h: btnH
        });
        curX += bw + gap * scale;
    }
    return {
        dock: { x: dockX, y: dockY, w: dockW, h: dockH },
        buttons: out
    };
};

FrameRenderer.prototype.getEditorButtons = function () {
    var W = this.screen.w;
    var H = this.screen.h;
    var specs = [
        { id: 'zoom_out', label: '', icon: 'minus', w: 86 },
        { id: 'zoom_in', label: '', icon: 'plus', w: 86 },
        { id: 'pan_left', label: '', icon: 'left', w: 80, sepBefore: true },
        { id: 'pan_up', label: '', icon: 'up', w: 80 },
        { id: 'pan_down', label: '', icon: 'down', w: 80 },
        { id: 'pan_right', label: '', icon: 'right', w: 80 },
        { id: 'fill', label: this._t('hud.fill', 'Fill'), w: 120, sepBefore: true },
        { id: 'fit', label: this._t('hud.fit', 'Fit'), w: 112 },
        { id: 'reset', label: this._t('hud.reset', 'Reset'), w: 126 },
        { id: 'cancel', label: this._t('hud.cancel', 'Cancel'), w: 146, sepBefore: true },
        { id: 'save', label: this._t('hud.save', 'Save'), w: 158, primary: true }
    ];
    var gap = 10;
    var sepGap = 16;
    var padX = 18;
    var totalW = padX * 2;
    for (var i = 0; i < specs.length; i++) {
        totalW += specs[i].w;
        if (i > 0) totalW += specs[i].sepBefore ? (gap + sepGap) : gap;
    }
    var scale = totalW > (W - 36) ? (W - 36) / totalW : 1;
    var dockW = totalW * scale;
    var dockH = 92;
    var dockX = (W - dockW) * 0.5;
    var dockY = H - dockH - 22;
    var btnH = 68;
    var btnY = dockY + (dockH - btnH) * 0.5;

    var curX = dockX + padX * scale;
    var out = [];
    for (var j = 0; j < specs.length; j++) {
        if (j > 0) curX += (specs[j].sepBefore ? (gap + sepGap) : gap) * scale;
        var bw = specs[j].w * scale;
        out.push({
            id: specs[j].id,
            label: specs[j].label,
            icon: specs[j].icon || null,
            primary: Boolean(specs[j].primary),
            x: curX,
            y: btnY,
            w: bw,
            h: btnH
        });
        curX += bw;
    }
    return {
        dock: { x: dockX, y: dockY, w: dockW, h: dockH },
        buttons: out
    };
};

/* ---------------- Frame Drawing ---------------- */

FrameRenderer.prototype.redraw = function () {
    if (!this.ready || !this.gpu || !this.shown) return false;
    try {
        var d = new DrawBuf();
        var W = this.screen.w;
        var H = this.screen.h;

        d.clear(this._inputPulse ? COLOR_BLACK_ALT : COLOR_BLACK);

        if (this.mode === 'viewer') {
            this._drawViewer(d, W, H);
        } else if (this.mode === 'editor') {
            this._drawEditor(d, W, H);
        }

        return this.gpu.frameWords(d.words());
    } catch (e) {
        this.log.warn('FrameRenderer redraw failed: ' + (e && e.message ? e.message : e));
        return false;
    }
};

FrameRenderer.prototype._drawPhoto = function (d, slotId, photo, view, alpha) {
    if (!photo || !this.slotMeta[slotId]) return null;
    var W = this.screen.w;
    var H = this.screen.h;
    var rect = viewport.computeDrawRect(view || photo.view, photo.w, photo.h, W, H);
    d.clip(0, 0, W, H);
    if (alpha !== undefined && alpha < 0.999) {
        d.alpha(alpha);
    }
    d.image(slotId, rect.x, rect.y, rect.w, rect.h, 0);
    if (alpha !== undefined && alpha < 0.999) {
        d.alpha(1.0);
    }
    d.noclip();
    return rect;
};

FrameRenderer.prototype._drawViewer = function (d, W, H) {
    if (this.viewerFading && this.viewerPrevPhoto && this.viewerPhoto) {
        var elapsed = this.now() - this.viewerFadeStart;
        var t = Math.max(0, Math.min(1, elapsed / FADE_DURATION_MS));
        // Smooth ease-out curve
        var ease = t * (2 - t);
        this._drawPhoto(d, this.prevSlot, this.viewerPrevPhoto, this.viewerPrevPhoto.view, 1.0);
        this._drawPhoto(d, this.activeSlot, this.viewerPhoto, this.viewerPhoto.view, ease);
        if (t >= 1) {
            this.viewerFading = false;
            this.viewerPrevPhoto = null;
        }
    } else if (this.viewerPhoto) {
        this._drawPhoto(d, this.activeSlot, this.viewerPhoto, this.viewerPhoto.view, 1.0);
    }

    if (!this.viewerMenuOpen) return;

    var fonts = this.fonts;
    // Top translucent photo pill
    var topH = 54;
    var topY = 20;
    var topW = Math.min(W - 60, 860);
    var topX = (W - topW) * 0.5;
    var borderCol = this._inputPulse ? COLOR_HUD_BORDER_ALT : COLOR_HUD_BORDER;
    d.rrect(topX, topY, topW, topH, 16, COLOR_HUD_BG);
    d.rstroke(topX, topY, topW, topH, 16, 1.5, borderCol);

    if (fonts) {
        var semiFb = this._fallbacksFor('semi');
        var regFb = this._fallbacksFor('reg');
        var idxTxt = this.viewerMeta.total > 0
            ? (this.viewerMeta.index + ' / ' + this.viewerMeta.total)
            : '';
        var pName = this.viewerPhoto ? this.viewerPhoto.name : '';
        var titleTxt = idxTxt ? (idxTxt + '  ·  ' + pName) : pName;
        if (this.viewerMeta.paused) titleTxt += '  ·  ' + this._t('hud.paused', 'Paused');
        var clipped = truncateText(fonts.semi, titleTxt, 24, topW - 220, semiFb);
        d.text(fonts.semi, clipped, topX + 24, topY + 35, 24, COLOR_TEXT, 'left', semiFb);
        d.text(fonts.reg, this._t('hud.tapHide', 'Tap photo to hide'), topX + topW - 24, topY + 34, 20, COLOR_TEXT_DIM, 'right', regFb);
    }

    // Bottom glass control dock
    var layout = this.getViewerButtons();
    d.rrect(layout.dock.x, layout.dock.y, layout.dock.w, layout.dock.h, 22, COLOR_HUD_BG);
    d.rstroke(layout.dock.x, layout.dock.y, layout.dock.w, layout.dock.h, 22, 1.5, borderCol);

    var btnSemiFb = this._fallbacksFor('semi');
    for (var i = 0; i < layout.buttons.length; i++) {
        var b = layout.buttons[i];
        var focused = (i === this.viewerFocusIdx);
        var pressed = (this.viewerPressedId === b.id);
        var fill = pressed ? COLOR_BTN_ACTIVE : (focused ? COLOR_BTN_ACTIVE : COLOR_BTN_BG);
        d.rrect(b.x, b.y, b.w, b.h, 14, fill);
        if (focused || pressed) {
            d.rstroke(b.x, b.y, b.w, b.h, 14, 2.5, COLOR_FOCUS_RING);
        }
        var txtCol = b.disabled ? COLOR_TEXT_DIM : COLOR_TEXT;
        if (fonts && b.label) {
            var labelX = b.x + b.w * 0.5;
            if (b.icon === 'left') {
                drawArrowGlyph(d, 'left', b.x + 28, b.y + b.h * 0.5, 22, txtCol);
                labelX += 10;
            } else if (b.icon === 'right') {
                drawArrowGlyph(d, 'right', b.x + b.w - 28, b.y + b.h * 0.5, 22, txtCol);
                labelX -= 10;
            }
            d.text(fonts.semi, b.label, labelX, b.y + b.h * 0.5 + 8, 24, txtCol, 'center', btnSemiFb);
        }
    }
};

FrameRenderer.prototype._drawEditor = function (d, W, H) {
    var rect = null;
    if (this.editorPhoto && this.editorView) {
        rect = this._drawPhoto(d, this.activeSlot, this.editorPhoto, this.editorView, 1.0);
    }

    // Show subtle photo frame outline when zoomed below Cover (Fit mode)
    if (rect && (rect.w < W - 2 || rect.h < H - 2)) {
        d.rstroke(Math.max(0, rect.x), Math.max(0, rect.y), Math.min(W, rect.w), Math.min(H, rect.h), 0, 2, COLOR_PHOTO_BORDER);
    }

    // Rule-of-thirds composition guide while actively adjusting
    var showGrid = (this.now() < this.editorGridUntil) || Object.keys(this._fingers).length > 0;
    if (showGrid) {
        d.line(W / 3, 0, W / 3, H, 1.2, COLOR_GRID);
        d.line((W * 2) / 3, 0, (W * 2) / 3, H, 1.2, COLOR_GRID);
        d.line(0, H / 3, W, H / 3, 1.2, COLOR_GRID);
        d.line(0, (H * 2) / 3, W, (H * 2) / 3, 1.2, COLOR_GRID);
    }

    var fonts = this.fonts;
    // Top translucent neutral bar
    var topH = 54;
    var topY = 18;
    var topX = 28;
    var topW = W - 56;
    var borderCol = this._inputPulse ? COLOR_HUD_BORDER_ALT : COLOR_HUD_BORDER;
    d.rrect(topX, topY, topW, topH, 16, COLOR_HUD_BG);
    d.rstroke(topX, topY, topW, topH, 16, 1.5, borderCol);

    var edSemiFb = this._fallbacksFor('semi');
    var edRegFb = this._fallbacksFor('reg');
    if (fonts && this.editorPhoto && this.editorView) {
        var adjPrefix = this._t('hud.adjustTitle', 'Adjust View') + '  ·  ';
        var nameStr = truncateText(fonts.semi, adjPrefix + this.editorPhoto.name, 24, topW * 0.34, edSemiFb);
        d.text(fonts.semi, nameStr, topX + 24, topY + 35, 24, COLOR_TEXT, 'left', edSemiFb);

        var desc = (this.editorLimitNote && this.now() < this.editorLimitUntil)
            ? this.editorLimitNote
            : viewport.describeView(this.editorView, this.editorPhoto.w, this.editorPhoto.h, W, H, this.lang);
        d.text(fonts.semi, desc, W * 0.5, topY + 35, 23, COLOR_TEXT, 'center', edSemiFb);

        var hint = this.editorDockFocus
            ? this._t('hud.hintDock', 'Turn knob: Pick button  ·  Press: Select  ·  Tilt Up: Frame')
            : (this.info && this.info.fingers
                ? this._t('hud.hintFingers', 'Pinch or turn knob: Zoom  ·  Drag or tilt: Move')
                : this._t('hud.hintDrag', 'Drag or tilt: Move  ·  Turn knob or buttons: Zoom'));
        var clippedHint = truncateText(fonts.reg, hint, 20, topW * 0.36, edRegFb);
        d.text(fonts.reg, clippedHint, topX + topW - 24, topY + 34, 20, COLOR_TEXT_DIM, 'right', edRegFb);
    }

    // Bottom glass control dock
    var layout = this.getEditorButtons();
    d.rrect(layout.dock.x, layout.dock.y, layout.dock.w, layout.dock.h, 22, COLOR_HUD_BG);
    d.rstroke(layout.dock.x, layout.dock.y, layout.dock.w, layout.dock.h, 22, 1.5, borderCol);

    var curRect = (this.editorPhoto && this.editorView)
        ? viewport.computeDrawRect(this.editorView, this.editorPhoto.w, this.editorPhoto.h, W, H)
        : null;

    for (var i = 0; i < layout.buttons.length; i++) {
        var b = layout.buttons[i];
        var focused = this.editorDockFocus && (i === this.editorFocusIdx);
        var pressed = (this.editorPressedId === b.id);
        var isActiveMode = (b.id === 'fill' && curRect && curRect.isCover) ||
            (b.id === 'fit' && curRect && curRect.isFit && curRect.fitZoom < 0.98);
        var fill = b.primary
            ? (pressed ? COLOR_BTN_PRIMARY_PRESS : COLOR_BTN_PRIMARY)
            : (pressed || isActiveMode ? COLOR_BTN_ACTIVE : COLOR_BTN_BG);

        d.rrect(b.x, b.y, b.w, b.h, 14, fill);
        if (focused || pressed) {
            d.rstroke(b.x, b.y, b.w, b.h, 14, 2.8, COLOR_FOCUS_RING);
        } else if (isActiveMode) {
            d.rstroke(b.x, b.y, b.w, b.h, 14, 1.8, COLOR_FOCUS_RING);
        }

        var fgCol = b.primary ? COLOR_TEXT_DARK : COLOR_TEXT;
        if (b.icon) {
            drawArrowGlyph(d, b.icon, b.x + b.w * 0.5, b.y + b.h * 0.5, 28, fgCol);
        } else if (fonts && b.label) {
            d.text(fonts.semi, b.label, b.x + b.w * 0.5, b.y + b.h * 0.5 + 8, 24, fgCol, 'center', edSemiFb);
        }
    }
};

/* ---------------- Touch & Multi-Touch Handling ---------------- */

FrameRenderer.prototype._clearGestures = function () {
    this._fingers = Object.create(null);
    this._pinchPrev = null;
    this._dragPrev = null;
    this._tapCandidate = null;
    this.viewerPressedId = null;
    this.editorPressedId = null;
};

FrameRenderer.prototype._activeCanvasFingers = function () {
    var ids = Object.keys(this._fingers);
    var out = [];
    for (var i = 0; i < ids.length; i++) {
        var f = this._fingers[ids[i]];
        if (f && !f.btnId) out.push(f);
    }
    return out;
};

FrameRenderer.prototype._hitButton = function (buttons, x, y) {
    for (var i = 0; i < buttons.length; i++) {
        if (hitRect(buttons[i], x, y)) return buttons[i];
    }
    return null;
};

FrameRenderer.prototype.handleFingerEvent = function (phase, id, x, y) {
    if (!this.shown || this.mode === 'idle') return;
    if (!isFinite(x) || !isFinite(y)) return;
    try {
        if (this.mode === 'viewer') {
            this._handleViewerTouch(phase, id, x, y);
        } else if (this.mode === 'editor') {
            this._handleEditorTouch(phase, id, x, y);
        }
    } catch (e) {
        this.log.warn('FrameRenderer touch error: ' + (e && e.message ? e.message : e));
    }
};

FrameRenderer.prototype._handleViewerTouch = function (phase, id, x, y) {
    if (phase === 'down') {
        if (this._tapCandidate) return;
        this._inputPulse = (this._inputPulse + 1) & 1;
        var hitBtn = null;
        if (this.viewerMenuOpen) {
            var layout = this.getViewerButtons();
            hitBtn = this._hitButton(layout.buttons, x, y);
            this._resetMenuAutoHide();
        }
        this._tapCandidate = {
            id: id,
            x: x,
            y: y,
            moved: false,
            btnId: hitBtn ? hitBtn.id : null
        };
        if (hitBtn) {
            this.viewerPressedId = hitBtn.id;
            this.redraw();
        }
        return;
    }

    if (!this._tapCandidate || this._tapCandidate.id !== id) return;

    if (phase === 'move') {
        var dx = x - this._tapCandidate.x;
        var dy = y - this._tapCandidate.y;
        if (dx * dx + dy * dy > 36 * 36) {
            this._tapCandidate.moved = true;
        }
        return;
    }

    if (phase === 'cancel') {
        this._tapCandidate = null;
        if (this.viewerPressedId) {
            this.viewerPressedId = null;
            this.redraw();
        }
        return;
    }

    if (phase === 'up') {
        this._inputPulse = (this._inputPulse + 1) & 1;
        var cand = this._tapCandidate;
        this._tapCandidate = null;
        this.viewerPressedId = null;

        if (!this.viewerMenuOpen) {
            // Clicking anywhere on the photo brings up the menu overlay
            this.setViewerMenuOpen(true);
            return;
        }

        var lay = this.getViewerButtons();
        var btn = this._hitButton(lay.buttons, x, y);
        if (btn && cand.btnId === btn.id) {
            if (!btn.disabled) {
                this._triggerViewerAction(btn.id);
            } else {
                this.redraw();
            }
            return;
        }
        // Tapping outside the bottom dock hides the menu overlay
        if (!hitRect(lay.dock, x, y)) {
            this.setViewerMenuOpen(false);
        } else {
            this.redraw();
        }
    }
};

FrameRenderer.prototype._handleEditorTouch = function (phase, id, x, y) {
    var key = String(id);
    var lay = this.getEditorButtons();

    if (phase === 'down') {
        this._inputPulse = (this._inputPulse + 1) & 1;
        var hitBtn = this._hitButton(lay.buttons, x, y);
        var inDock = hitRect(lay.dock, x, y);
        this._fingers[key] = {
            id: id,
            x: x,
            y: y,
            startX: x,
            startY: y,
            btnId: hitBtn ? hitBtn.id : (inDock ? '__dock__' : null)
        };
        if (hitBtn) {
            this.editorDockFocus = false;
            this.editorPressedId = hitBtn.id;
            this.redraw();
            return;
        }
        this.editorDockFocus = false;
        this._syncEditorGestureAnchors();
        this._flashEditorGrid();
        this.redraw();
        return;
    }

    if (phase === 'move') {
        var f = this._fingers[key];
        if (!f) return;
        f.x = x;
        f.y = y;
        if (f.btnId) return;

        var canvasFingers = this._activeCanvasFingers();
        if (canvasFingers.length >= 2 && this.editorPhoto && this.editorView) {
            var f0 = canvasFingers[0];
            var f1 = canvasFingers[1];
            var mx = (f0.x + f1.x) * 0.5;
            var my = (f0.y + f1.y) * 0.5;
            var dist = Math.hypot(f1.x - f0.x, f1.y - f0.y);
            if (this._pinchPrev && this._pinchPrev.dist > 12 && dist > 12) {
                var factor = dist / this._pinchPrev.dist;
                var panDx = mx - this._pinchPrev.mx;
                var panDy = my - this._pinchPrev.my;
                var prevV = this.editorView;
                this.editorView = viewport.applyZoomAtPoint(
                    this.editorView,
                    factor,
                    this._pinchPrev.mx,
                    this._pinchPrev.my,
                    panDx,
                    panDy,
                    this.editorPhoto.w,
                    this.editorPhoto.h,
                    this.screen.w,
                    this.screen.h
                );
                this._noteEditorInput(prevV, this.editorView, factor > 1
                    ? this._t('hud.limitMaxZoom', 'At Maximum Zoom')
                    : this._t('hud.limitMinZoom', 'At Minimum Zoom'));
                this._flashEditorGrid();
                this._requestRedraw();
            }
            this._pinchPrev = { mx: mx, my: my, dist: dist };
            this._dragPrev = null;
        } else if (canvasFingers.length === 1 && this.editorPhoto && this.editorView) {
            var only = canvasFingers[0];
            if (this._dragPrev && this._dragPrev.id === only.id) {
                var dx = only.x - this._dragPrev.x;
                var dy = only.y - this._dragPrev.y;
                if (dx !== 0 || dy !== 0) {
                    var prevPan = this.editorView;
                    this.editorView = viewport.applyPanDelta(
                        this.editorView,
                        dx,
                        dy,
                        this.editorPhoto.w,
                        this.editorPhoto.h,
                        this.screen.w,
                        this.screen.h
                    );
                    this._noteEditorInput(prevPan, this.editorView, this._t('hud.limitEdge', 'At Photo Edge'));
                    this._flashEditorGrid();
                    this._requestRedraw();
                }
            }
            this._dragPrev = { id: only.id, x: only.x, y: only.y };
            this._pinchPrev = null;
        }
        return;
    }

    if (phase === 'cancel') {
        delete this._fingers[key];
        this.editorPressedId = null;
        this._syncEditorGestureAnchors();
        this.redraw();
        return;
    }

    if (phase === 'up') {
        this._inputPulse = (this._inputPulse + 1) & 1;
        var lifted = this._fingers[key];
        delete this._fingers[key];
        if (lifted && lifted.btnId && lifted.btnId !== '__dock__') {
            this.editorPressedId = null;
            var upBtn = this._hitButton(lay.buttons, x, y);
            if (upBtn && upBtn.id === lifted.btnId) {
                this._triggerEditorAction(upBtn.id);
            } else {
                this.redraw();
            }
            return;
        }
        this._syncEditorGestureAnchors();
        this._flashEditorGrid();
        this.redraw();
    }
};

FrameRenderer.prototype._syncEditorGestureAnchors = function () {
    var cf = this._activeCanvasFingers();
    if (cf.length >= 2) {
        var mx = (cf[0].x + cf[1].x) * 0.5;
        var my = (cf[0].y + cf[1].y) * 0.5;
        var dist = Math.hypot(cf[1].x - cf[0].x, cf[1].y - cf[0].y);
        this._pinchPrev = { mx: mx, my: my, dist: dist };
        this._dragPrev = null;
    } else if (cf.length === 1) {
        this._dragPrev = { id: cf[0].id, x: cf[0].x, y: cf[0].y };
        this._pinchPrev = null;
    } else {
        this._pinchPrev = null;
        this._dragPrev = null;
    }
};

/* ---------------- iDrive Controller Handling (X_CCU + FrontCCU) ---------------- */

FrameRenderer.prototype.handleFrontCcuFallback = function (v) {
    if (!v || !this.shown || this.mode === 'idle') return;
    if (this.now() - this._lastCcuEventAt < 1000) return; // mgu-render X_CCU is live
    var knob = typeof v.frontRotaryEncoderOperation === 'number' ? v.frontRotaryEncoderOperation : null;
    var press = PUSH_DOWN[v.frontRotaryEncoderPushButton] ? 1 : 0;
    var tilt = TILT_DIR[v.frontRotaryEncoderDeflection] || null;
    if (knob === null && !press && !tilt) return;
    this._processControllerState(knob, Boolean(press), tilt);
};

FrameRenderer.prototype.handleCcuEvent = function (ev) {
    if (!ev || !this.shown || this.mode === 'idle') return;
    var knob = typeof ev.knob === 'number' ? ev.knob : null;
    var pressed = Boolean(PUSH_DOWN[ev.press]);
    var tilt = TILT_DIR[ev.tilt] || null;
    this._processControllerState(knob, pressed, tilt);
};

FrameRenderer.prototype._processControllerState = function (knobPos, pressed, tilt) {
    try {
        var knobDelta = 0;
        if (knobPos !== null && knobPos !== 65535) {
            if (this._ccuPos !== null) {
                var d = ((knobPos - this._ccuPos + 32768) & 0xffff) - 32768;
                if (Math.abs(d) <= 64) knobDelta = d;
            }
            this._ccuPos = knobPos;
        }

        var justPressed = pressed && !this._ccuPressed;
        this._ccuPressed = pressed;

        var prevTilt = this._ccuTilt;
        this._ccuTilt = tilt;

        if (knobDelta !== 0 || justPressed || (tilt && tilt !== prevTilt)) {
            this._inputPulse = (this._inputPulse + 1) & 1;
        }

        if (this.mode === 'viewer') {
            this._stopTiltRepeat();
            this._handleViewerController(knobDelta, justPressed, tilt, prevTilt);
        } else if (this.mode === 'editor') {
            this._handleEditorController(knobDelta, justPressed, tilt, prevTilt);
        }
    } catch (e) {
        this.log.warn('FrameRenderer CCU error: ' + (e && e.message ? e.message : e));
    }
};

FrameRenderer.prototype._handleViewerController = function (knobDelta, justPressed, tilt, prevTilt) {
    if (!this.viewerMenuOpen) {
        if (justPressed) {
            this.viewerFocusIdx = 4; // Menu
            this.setViewerMenuOpen(true);
            return;
        }
        if (knobDelta > 0 || (tilt === 'E' && prevTilt !== 'E')) {
            this.emit('action', 'next');
            return;
        }
        if (knobDelta < 0 || (tilt === 'W' && prevTilt !== 'W')) {
            this.emit('action', 'prev');
        }
        return;
    }

    var lay = this.getViewerButtons();
    if (knobDelta !== 0) {
        var count = lay.buttons.length;
        this.viewerFocusIdx = ((this.viewerFocusIdx + (knobDelta > 0 ? 1 : -1)) % count + count) % count;
        this._resetMenuAutoHide();
        this.redraw();
        return;
    }
    if (tilt === 'N' && prevTilt !== 'N') {
        this.setViewerMenuOpen(false);
        return;
    }
    if (justPressed) {
        var btn = lay.buttons[this.viewerFocusIdx];
        if (btn && !btn.disabled) {
            this._triggerViewerAction(btn.id);
        }
    }
};

FrameRenderer.prototype._handleEditorController = function (knobDelta, justPressed, tilt, prevTilt) {
    var lay = this.getEditorButtons();

    if (!this.editorDockFocus) {
        // Frame Adjust Mode: knob zooms, tilt pans smoothly, press enters Dock Focus (on Save)
        if (justPressed) {
            this._stopTiltRepeat();
            this.editorDockFocus = true;
            this.editorFocusIdx = lay.buttons.length - 1; // Save
            this.redraw();
            return;
        }
        if (knobDelta !== 0 && this.editorPhoto && this.editorView) {
            var factor = Math.pow(1.07, knobDelta);
            var prevK = this.editorView;
            this.editorView = viewport.applyZoomAtPoint(
                this.editorView,
                factor,
                this.screen.w * 0.5,
                this.screen.h * 0.5,
                0,
                0,
                this.editorPhoto.w,
                this.editorPhoto.h,
                this.screen.w,
                this.screen.h
            );
            this._noteEditorInput(prevK, this.editorView, knobDelta > 0
                ? this._t('hud.limitMaxZoom', 'At Maximum Zoom')
                : this._t('hud.limitMinZoom', 'At Minimum Zoom'));
            this._flashEditorGrid();
            this._requestRedraw();
        }
        if (tilt && tilt !== prevTilt) {
            this._applyTiltPan(tilt, 36);
            this._startTiltRepeat(tilt);
        } else if (!tilt && prevTilt) {
            this._stopTiltRepeat();
        }
        return;
    }

    // Dock Focus Mode: knob picks button, press activates, tilt North returns to Frame Adjust Mode
    this._stopTiltRepeat();
    if (tilt === 'N' && prevTilt !== 'N') {
        this.editorDockFocus = false;
        this.redraw();
        return;
    }
    if (knobDelta !== 0) {
        var count = lay.buttons.length;
        this.editorFocusIdx = ((this.editorFocusIdx + (knobDelta > 0 ? 1 : -1)) % count + count) % count;
        this.redraw();
        return;
    }
    if (justPressed) {
        var btn = lay.buttons[this.editorFocusIdx];
        if (btn) {
            this._triggerEditorAction(btn.id);
        }
    }
};

FrameRenderer.prototype._applyTiltPan = function (dir, stepPx) {
    if (!this.editorPhoto || !this.editorView) return;
    var dx = dir === 'E' ? -stepPx : (dir === 'W' ? stepPx : 0);
    var dy = dir === 'S' ? -stepPx : (dir === 'N' ? stepPx : 0);
    var prevT = this.editorView;
    this.editorView = viewport.applyPanDelta(
        this.editorView,
        dx,
        dy,
        this.editorPhoto.w,
        this.editorPhoto.h,
        this.screen.w,
        this.screen.h
    );
    this._noteEditorInput(prevT, this.editorView, this._t('hud.limitEdge', 'At Photo Edge'));
    this._flashEditorGrid();
    this._requestRedraw();
};

FrameRenderer.prototype._startTiltRepeat = function (dir) {
    this._stopTiltRepeat();
    var self = this;
    this._ccuTiltTimer = setInterval(function () {
        if (self.mode !== 'editor' || self.editorDockFocus || self._ccuTilt !== dir) {
            self._stopTiltRepeat();
            return;
        }
        self._applyTiltPan(dir, 26);
    }, 55);
    if (this._ccuTiltTimer.unref) this._ccuTiltTimer.unref();
};

FrameRenderer.prototype._stopTiltRepeat = function () {
    if (this._ccuTiltTimer) {
        clearInterval(this._ccuTiltTimer);
        this._ccuTiltTimer = null;
    }
};

/* ---------------- Action Dispatch ---------------- */

FrameRenderer.prototype._triggerViewerAction = function (actionId) {
    if (actionId === 'prev' || actionId === 'next' || actionId === 'pause') {
        this._resetMenuAutoHide();
    } else {
        this.setViewerMenuOpen(false);
    }
    this.emit('action', actionId);
};

FrameRenderer.prototype._triggerEditorAction = function (actionId) {
    if (!this.editorPhoto || !this.editorView) return;
    var W = this.screen.w;
    var H = this.screen.h;
    var pw = this.editorPhoto.w;
    var ph = this.editorPhoto.h;

    var prevAct = this.editorView;
    if (actionId === 'zoom_in') {
        this.editorView = viewport.applyZoomAtPoint(this.editorView, 1.15, W * 0.5, H * 0.5, 0, 0, pw, ph, W, H);
        this._noteEditorInput(prevAct, this.editorView, this._t('hud.limitMaxZoom', 'At Maximum Zoom'));
        this._flashEditorGrid();
        this._requestRedraw();
        return;
    }
    if (actionId === 'zoom_out') {
        this.editorView = viewport.applyZoomAtPoint(this.editorView, 1 / 1.15, W * 0.5, H * 0.5, 0, 0, pw, ph, W, H);
        this._noteEditorInput(prevAct, this.editorView, this._t('hud.limitMinZoom', 'At Minimum Zoom'));
        this._flashEditorGrid();
        this._requestRedraw();
        return;
    }
    if (actionId === 'pan_left') {
        this.editorView = viewport.applyPanDelta(this.editorView, -64, 0, pw, ph, W, H);
        this._noteEditorInput(prevAct, this.editorView, this._t('hud.limitEdge', 'At Photo Edge'));
        this._flashEditorGrid();
        this._requestRedraw();
        return;
    }
    if (actionId === 'pan_right') {
        this.editorView = viewport.applyPanDelta(this.editorView, 64, 0, pw, ph, W, H);
        this._noteEditorInput(prevAct, this.editorView, this._t('hud.limitEdge', 'At Photo Edge'));
        this._flashEditorGrid();
        this._requestRedraw();
        return;
    }
    if (actionId === 'pan_up') {
        this.editorView = viewport.applyPanDelta(this.editorView, 0, -64, pw, ph, W, H);
        this._noteEditorInput(prevAct, this.editorView, this._t('hud.limitEdge', 'At Photo Edge'));
        this._flashEditorGrid();
        this._requestRedraw();
        return;
    }
    if (actionId === 'pan_down') {
        this.editorView = viewport.applyPanDelta(this.editorView, 0, 64, pw, ph, W, H);
        this._noteEditorInput(prevAct, this.editorView, this._t('hud.limitEdge', 'At Photo Edge'));
        this._flashEditorGrid();
        this._requestRedraw();
        return;
    }
    if (actionId === 'fill') {
        this.editorView = viewport.makeFillView(pw, ph, W, H);
        this._noteEditorInput(prevAct, this.editorView, this._t('hud.noteFill', 'Fill Screen'));
        this._flashEditorGrid();
        this._requestRedraw();
        return;
    }
    if (actionId === 'fit') {
        this.editorView = viewport.makeFitView(pw, ph, W, H);
        this._noteEditorInput(prevAct, this.editorView, this._t('hud.noteFit', 'Fit Whole Photo'));
        this._flashEditorGrid();
        this._requestRedraw();
        return;
    }
    if (actionId === 'reset') {
        this.editorView = Object.assign({}, this.editorOrigView);
        this._noteEditorInput(prevAct, this.editorView, this._t('hud.noteReset', 'Reset to Saved View'));
        this._flashEditorGrid();
        this._requestRedraw();
        return;
    }
    if (actionId === 'save') {
        var saved = Object.assign({}, this.editorView);
        this.emit('editorSave', this.editorPhoto.id, saved);
        return;
    }
    if (actionId === 'cancel') {
        this.emit('editorCancel', this.editorPhoto.id);
    }
};

module.exports = {
    FrameRenderer: FrameRenderer,
    DrawBuf: DrawBuf,
    PALETTE: PALETTE,
    loadHudFonts: loadHudFonts,
    loadCjkHudFonts: loadCjkHudFonts,
    measureText: measureText,
    truncateText: truncateText,
    PIX_SLOT_A: PIX_SLOT_A,
    PIX_SLOT_B: PIX_SLOT_B,
    ATLAS_REG_23: ATLAS_REG_23,
    ATLAS_BOLD_25: ATLAS_BOLD_25,
    ATLAS_BOLD_33: ATLAS_BOLD_33,
    ATLAS_CJK_REG_23: ATLAS_CJK_REG_23,
    ATLAS_CJK_BOLD_25: ATLAS_CJK_BOLD_25,
    ATLAS_CJK_BOLD_33: ATLAS_CJK_BOLD_33
};
