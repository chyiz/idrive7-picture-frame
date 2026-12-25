'use strict';
/**
 * ui_controller.js - End-to-end BMW iDrive 7 RHMI & full-screen GPU controller for Picture Frame.
 *
 * Orchestrates:
 *   - Unified HOME screen & automatic FRAME entry-state switching for BMW shortcuts/bookmarks
 *   - Always-visible Photos screen (USB & optional LocalSend import, live cropped previews,
 *     enable/disable toggle, Photo Detail, Reorder, & Remove All)
 *   - Full-screen 1920x720 GPU Picture Frame Mode (click anywhere for overlay menu) + RHMI fallback
 *   - Full-screen GPU Adjust View Editor (multi-touch + HUD + iDrive controller) + RHMI fallback
 *   - Slideshow Settings (duration, startup/playback order, transition) & clean Exit App
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */

var fs = require('fs');
var path = require('path');
var codec = require('./image_codec');
var viewport = require('./viewport');
var slideshowMod = require('./slideshow');
var lsBridge = require('./localsend_bridge');
var i18n = require('./i18n');

var PAGE_SIZE = 8;
var SHOW_DELAY_MS = 320;
var FALLBACK_FRAME_W = 1600;
var FALLBACK_FRAME_H = 520;
var PREVIEW_W = 520;
var PREVIEW_H = 195;

var APP_SCREENS = [
    'HOME', 'FRAME', 'PHOTOS', 'SETTINGS', 'PHOTO_DETAIL', 'REORDER_PHOTOS',
    'USB_BROWSER', 'LOCALSEND_RECEIVE', 'EDITOR', 'EDITOR_FALLBACK', 'ABOUT',
    'FRAME_MENU', 'INCOMING_POPUP', 'INTERVAL_POPUP', 'ORDER_POPUP', 'LANGUAGE_POPUP',
    'CONFIRM_POPUP', 'NOTICE_POPUP'
];
var POPUP_SCREENS = [
    'FRAME_MENU', 'INCOMING_POPUP', 'INTERVAL_POPUP', 'ORDER_POPUP', 'LANGUAGE_POPUP',
    'CONFIRM_POPUP', 'NOTICE_POPUP'
];
var STATIC_RHMI_COMPS = [
    'HOME_TITLE', 'FRAME_TITLE', 'PHOTOS_TITLE', 'SETTINGS_TITLE', 'PHOTO_DETAIL_TITLE',
    'REORDER_PHOTOS_TITLE', 'USB_BROWSER_TITLE', 'LOCALSEND_RECEIVE_TITLE',
    'EDITOR_TITLE', 'EDITOR_FALLBACK_TITLE', 'ABOUT_TITLE',
    'BTN_HOME_EXIT',
    'BTN_PHOTOS_ADD_USB', 'LIB_EMPTY', 'BTN_LIB_PREV', 'BTN_LIB_NEXT',
    'BTN_LIB_REORDER', 'BTN_PHOTOS_CLEAR_ALL',
    'SET_HDR',
    'BTN_DET_VIEW_NOW', 'BTN_DET_MOVE_UP', 'BTN_DET_MOVE_DOWN', 'BTN_DET_MOVE_FIRST', 'BTN_DET_DELETE',
    'BTN_REO_UP', 'BTN_REO_DOWN', 'BTN_REO_DONE', 'BTN_REO_PREV', 'BTN_REO_NEXT',
    'BTN_USB_UP', 'BTN_USB_PREV', 'BTN_USB_NEXT', 'BTN_USB_REFRESH',
    'BTN_LS_INCOMING', 'BTN_LS_CANCEL', 'BTN_LS_RECHECK', 'BTN_LS_DONE',
    'EDITOR_GFX',
    'BTN_EDF_ZOOM_IN', 'BTN_EDF_ZOOM_OUT', 'BTN_EDF_UP', 'BTN_EDF_DOWN',
    'BTN_EDF_LEFT', 'BTN_EDF_RIGHT', 'BTN_EDF_FILL', 'BTN_EDF_FIT', 'BTN_EDF_RESET', 'BTN_EDF_SAVE',
    'BTN_FM_PREV', 'BTN_FM_NEXT', 'BTN_FM_CROP', 'BTN_FM_MENU', 'BTN_FM_EXIT',
    'BTN_LS_ACCEPT', 'BTN_LS_DECLINE',
    'INT_POP_TITLE', 'BTN_INT_0', 'BTN_INT_5', 'BTN_INT_10', 'BTN_INT_15',
    'BTN_INT_30', 'BTN_INT_60', 'BTN_INT_120', 'BTN_INT_300',
    'ORD_POP_TITLE', 'BTN_ORD_ORDERED', 'BTN_ORD_SHUFFLE', 'BTN_ORD_RSTART',
    'LANG_POP_TITLE', 'BTN_LANG_AUTO', 'BTN_LANG_EN', 'BTN_LANG_ZH_CN',
    'BTN_CNF_NO', 'BTN_NTC_OK'
];
var LS_PROBE_THROTTLE_MS = 2000;

function formatBytes(n) {
    var num = Number(n) || 0;
    if (num < 1024) return num + ' B';
    if (num < 1024 * 1024) return (num / 1024).toFixed(num < 10 * 1024 ? 1 : 0) + ' KB';
    return (num / (1024 * 1024)).toFixed(1) + ' MB';
}

function formatCountdown(sec) {
    var s = Math.max(0, Math.floor(Number(sec) || 0));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return m + ':' + (r < 10 ? '0' + r : String(r));
}

function friendlyImportError(err, lang) {
    var code = err && err.code ? String(err.code) : '';
    var msg = err && err.message ? String(err.message) : '';
    if (code === 'ENOSPC' || /ENOSPC|no space|Not enough storage/i.test(msg)) {
        return i18n.tr(lang, 'err.import.noSpace', 'Not enough storage space left in Picture Frame. Remove some photos first.');
    }
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EIO' || code === 'EPERM' || /could not be read/i.test(msg)) {
        return i18n.tr(lang, 'err.import.unreadable', 'Could not read the photo file.');
    }
    if (/empty or unreadable/i.test(msg)) {
        return i18n.tr(lang, 'err.import.empty', 'Photo file is empty or unreadable.');
    }
    if (/too large/i.test(msg)) {
        return i18n.tr(lang, 'err.import.tooLarge', 'Photo is too large to import.');
    }
    if (/limit reached/i.test(msg)) {
        return i18n.tr(lang, 'err.import.limitReached', 'Photo limit reached. Remove some photos before adding more.');
    }
    if (/Unsupported or unreadable/i.test(msg)) {
        return i18n.tr(lang, 'err.import.unsupported', 'Unsupported or unreadable photo format.');
    }
    if (/^(Photo |Not enough storage|Unsupported or unreadable)/.test(msg)) {
        return msg;
    }
    return i18n.tr(lang, 'err.import.generic', 'Could not import the selected photo.');
}

function PictureFrameController(opts) {
    opts = opts || {};
    this.ui = opts.ui;
    this.settings = opts.settings;
    this.album = opts.album;
    this.usb = opts.usb;
    this.slideshow = opts.slideshow || new slideshowMod.SlideshowController();
    this.renderer = opts.renderer || null;
    this.probeLocalSendFn = opts.probeLocalSend || lsBridge.probeLocalSend;
    this.createReceiverFn = opts.createReceiver || function (o) { return new lsBridge.LocalSendPhotoReceiver(o); };
    this.dataDir = opts.dataDir || process.cwd();
    this.version = opts.version || '0.1.0';
    this.log = opts.log || { info: function () {}, warn: function () {}, error: function () {} };
    this.showDelayMs = opts.showDelayMs !== undefined ? Number(opts.showDelayMs) : SHOW_DELAY_MS;

    this._runTag = Date.now().toString(36);
    this._stageSeq = 0;
    this._stageUseRam = true;
    this._uid = process.getuid ? process.getuid() : 0;
    this._tmpStageDir = opts.tmpStageDir || path.join('/tmp', 'mgu-pf-' + this._uid);
    this._rhmiResDir = opts.rhmiResDir || path.resolve(this.dataDir, '..', 'rhmiData', 'resources');
    this._rhmiTextsDir = opts.rhmiTextsDir || '';
    this._stagedHandles = Object.create(null); // compName -> { live: [], pathCache: {} }

    // Language & i18n state
    this._cliLang = opts.cliLang !== undefined ? opts.cliLang : i18n.parseCliLanguage(opts.argv);
    this._hmiLang = null;
    this._activeLang = 'en';
    this._lastBundleLang = null;
    this._sidBaseChecked = false;
    this._cachedSidBase = null;

    // Navigation & selection state
    this.libPage = 0;
    this.selectedPhotoId = null;
    this.reorderPage = 0;
    this.reorderPickedId = null;

    // USB browser state
    this.usbDrives = [];
    this.usbDrive = null;
    this.usbRelPath = '';
    this.usbEntries = [];
    this.usbPage = 0;
    this.usbSelected = Object.create(null); // fullPath -> entry
    this.usbPreviewCache = Object.create(null); // fullPath -> stagedPngPath
    this._usbImporting = false;
    this._usbPreviewReqId = 0;

    // LocalSend state
    this.lsProbe = null; // last probeLocalSend result
    this.lsReceiver = null;
    this.lsState = null;
    this.lsStatusNotice = '';
    this.lsLastPromptedId = null;
    this.lsPopupOpen = false;
    this._lsTick = null;
    this._lsImportQueue = Promise.resolve();
    this._lsImporting = false;

    // Frame / Editor active state
    this._frameActive = false;
    this._frameShowTimer = null;
    this._framePreserveSequence = false;
    this._frameStartPhotoId = null;
    this._editorOrigin = 'PHOTO_DETAIL'; // 'PHOTO_DETAIL' | 'FRAME'
    this._editorSession = null;          // { photoId, origin, draftView }
    this._editorActive = false;
    this._editorOpening = false;
    this._editorShowTimer = null;
    this._editorOpenSeq = 0;
    this._editorFallbackPhotoId = null;
    this._editorFallbackView = null;
    this._editorFallbackImg = null;
    this._confirmAction = null;
    this._predecodeTimer = null;
    this._fallbackCcuPressed = false;
    this._fallbackCcuPos = null;
    this._screenStack = [];
    this._exiting = false;
    this._stateIdToName = Object.create(null);
    this._hasRhmiStack = false;
    this._rhmiTopState = null;
    this._rhmiHasNonRootOverlay = false;
    this._fgSyncQueued = false;
    this._lastLsProbeAt = 0;
    this._lsProbeInflight = null;
}

PictureFrameController.prototype.getCycleSec = function () {
    var v = this.settings && typeof this.settings.get === 'function' ? Number(this.settings.get('cycleSec')) : 15;
    return isFinite(v) && v >= 0 ? v : 15;
};

PictureFrameController.prototype.getOrderMode = function () {
    var v = this.settings && typeof this.settings.get === 'function' ? this.settings.get('orderMode') : 'ordered';
    return slideshowMod.normalizeOrderMode(v);
};

PictureFrameController.prototype.getTransition = function () {
    var v = this.settings && typeof this.settings.get === 'function' ? this.settings.get('transition') : 'fade';
    return v === 'none' ? 'none' : 'fade';
};

PictureFrameController.prototype.getLanguageSetting = function () {
    var v = this.settings && typeof this.settings.get === 'function' ? this.settings.get('language') : 'auto';
    return i18n.normalizeLanguageSetting(v);
};

PictureFrameController.prototype.getActiveLanguage = function () {
    return i18n.resolveLanguage(this.getLanguageSetting(), this._hmiLang, this._cliLang);
};

PictureFrameController.prototype._t = function (key, fallback) {
    var args = Array.prototype.slice.call(arguments, 2);
    return i18n.tr.apply(null, [this.getActiveLanguage(), key, fallback].concat(args));
};

PictureFrameController.prototype._formatLanguageSetting = function (settingVal, lang) {
    var mode = i18n.normalizeLanguageSetting(settingVal);
    if (mode === 'en') return i18n.tr(lang, 'lang.en', 'English');
    if (mode === 'zh-CN') return i18n.tr(lang, 'lang.zhCN', '简体中文');
    return i18n.tr(lang, 'lang.auto', 'Auto (iDrive)');
};

PictureFrameController.prototype._loadBaseSidStrings = function () {
    if (this._sidBaseChecked) return this._cachedSidBase;
    this._sidBaseChecked = true;
    var candidates = [];
    if (this._rhmiTextsDir) {
        candidates.push(path.join(this._rhmiTextsDir, 'en_GB.json'));
    }
    candidates.push(
        path.join(__dirname, '..', 'rhmiData', 'variantGroups', 'Common', 'texts', 'en_GB.json'),
        path.join(__dirname, '..', '..', 'rhmiData', 'strings', 'en_GB.json'),
        path.join(__dirname, '..', '..', 'dist', 'picture_frame', 'source', 'rhmiData', 'variantGroups', 'Common', 'texts', 'en_GB.json')
    );
    for (var i = 0; i < candidates.length; i++) {
        try {
            if (fs.existsSync(candidates[i])) {
                this._cachedSidBase = JSON.parse(fs.readFileSync(candidates[i], 'utf8'));
                return this._cachedSidBase;
            }
        } catch (e) {}
    }
    return null;
};

PictureFrameController.prototype._findStringBundle = function () {
    var probeIds = ['HOME', 'SETTINGS', 'PHOTOS', 'BTN_HOME_EXIT'];
    for (var i = 0; i < probeIds.length; i++) {
        var c = this.ui && typeof this.ui.comp === 'function' ? this.ui.comp(probeIds[i]) : null;
        if (c && typeof c.getStringBundle === 'function') {
            try {
                var b = c.getStringBundle();
                if (b && typeof b.setStrings === 'function') return b;
            } catch (e) {}
        }
    }
    return null;
};

PictureFrameController.prototype._refreshStaticRhmiLabels = function () {
    var tasks = [];
    for (var i = 0; i < STATIC_RHMI_COMPS.length; i++) {
        var name = STATIC_RHMI_COMPS[i];
        var comp = this.ui && typeof this.ui.comp === 'function' ? this.ui.comp(name) : null;
        if (!comp || typeof comp.setValue !== 'function') continue;
        var row0 = comp._uiDescription && comp._uiDescription.rows && comp._uiDescription.rows[0];
        if (!row0) continue;
        var keys = ['Text', 'Text1stRow', 'Text2ndRow'];
        for (var k = 0; k < keys.length; k++) {
            var ck = keys[k];
            var entry = row0[ck];
            if (entry && entry.type === 'StringId' && typeof entry.value === 'string' && entry.value) {
                tasks.push(Promise.resolve(comp.setValue(0, ck, entry.value, 'StringId')).catch(function () {}));
            }
        }
    }
    return Promise.all(tasks);
};

PictureFrameController.prototype.applyLanguage = function (force) {
    var targetLang = this.getActiveLanguage();
    var langChanged = this._lastBundleLang !== targetLang;
    this._activeLang = targetLang;

    if (this.renderer && typeof this.renderer.setLanguage === 'function') {
        this.renderer.setLanguage(targetLang);
    }

    var self = this;
    var bundlePromise = Promise.resolve();
    if (langChanged || force) {
        var baseSids = this._loadBaseSidStrings();
        var bundle = this._findStringBundle();
        if (baseSids && bundle) {
            var patch = {};
            var keys = Object.keys(baseSids);
            for (var i = 0; i < keys.length; i++) {
                var k = keys[i];
                if (k.indexOf('SID_CN_DYNAMIC_') === 0) continue;
                var val = baseSids[k];
                if (!val) continue;
                patch[k] = targetLang !== 'en' ? i18n.trRhmi(targetLang, val) : val;
            }
            try {
                bundlePromise = Promise.resolve(bundle.setStrings(patch)).catch(function () {});
            } catch (e) {}
        }
        this._lastBundleLang = targetLang;
    }

    return bundlePromise.then(function () {
        var tasks = [];
        if (langChanged || force) {
            tasks.push(self._refreshStaticRhmiLabels());
        }
        tasks.push(self.renderHome());
        tasks.push(self.renderSettings());
        tasks.push(self.renderPhotos());
        if (self.ui.isVisible('PHOTO_DETAIL')) tasks.push(self.renderPhotoDetail());
        if (self.ui.isVisible('REORDER_PHOTOS')) tasks.push(self.renderReorder());
        if (self.ui.isVisible('USB_BROWSER')) tasks.push(self.renderUsbBrowser());
        if (self.ui.isVisible('LOCALSEND_RECEIVE')) tasks.push(self.renderLocalSend());
        if (self.ui.isVisible('EDITOR_FALLBACK')) tasks.push(self.renderFallbackEditor());
        if (self.ui.isVisible('ABOUT')) tasks.push(self.renderAbout());
        return Promise.all(tasks);
    });
};

PictureFrameController.prototype.onHmiLanguage = function (rawVal, sourceName) {
    var parsed = i18n.parseHmiLanguage(rawVal);
    if (!parsed) return Promise.resolve();
    parsed.source = sourceName || 'HMIContext';
    if (!parsed.valid && this._hmiLang && this._hmiLang.valid) {
        return Promise.resolve();
    }
    this._hmiLang = parsed;
    if (this.getLanguageSetting() === 'auto') {
        return this.applyLanguage(false);
    }
    return Promise.resolve();
};

PictureFrameController.prototype.onSelectLanguage = function (mode) {
    var norm = i18n.normalizeLanguageSetting(mode);
    if (this.settings) {
        this.settings.set('language', norm, 'user');
    }
    var self = this;
    return this.applyLanguage(true).then(function () {
        return self.ui.close('LANGUAGE_POPUP');
    });
};

/* ---------------- Initialization & Wiring ---------------- */

PictureFrameController.prototype.init = function () {
    var self = this;
    var ui = this.ui;

    this._cleanupTempDir();
    this._cleanupInboxDir();

    // Home screen (single consistent top-level menu)
    ui.onClick('BTN_HOME_START', function () { return self.startOrResumeFrame(); });
    ui.onClick('BTN_HOME_PHOTOS', function () { return self.openPhotos(); });
    ui.onClick('BTN_HOME_SLIDESHOW', function () { return self.openSettings(); });
    ui.onClick('BTN_HOME_ABOUT', function () { return self.openAbout(); });
    ui.onClick('BTN_HOME_EXIT', function () { return self.exitApp(); });

    // Slideshow Settings screen
    ui.onClick('BTN_SET_INTERVAL', function () { return ui.open('INTERVAL_POPUP'); });
    ui.onClick('BTN_SET_ORDER', function () { return ui.open('ORDER_POPUP'); });
    ui.onClick('BTN_SET_TRANSITION', function () { return self.onToggleTransition(); });
    ui.onClick('BTN_SET_LANGUAGE', function () { return ui.open('LANGUAGE_POPUP'); });

    // Photos library (single place for adding, browsing, reordering, and clearing photos)
    for (var li = 0; li < PAGE_SIZE; li++) {
        (function (slotIdx) {
            ui.onClick('LIB_SLOT_' + slotIdx, function () { return self.onLibrarySlotClick(slotIdx); });
            var c = ui.comp('LIB_SLOT_' + slotIdx);
            if (c && typeof c.on === 'function') {
                c.on('focus', function (ev) {
                    if (ev && (ev.focus === true || ev.value === true || (ev.focus !== false && ev.row !== undefined))) {
                        self.onLibrarySlotFocus(slotIdx);
                    }
                });
            }
        })(li);
    }
    ui.onClick('BTN_LIB_PREV', function () {
        if (self.libPage > 0) { self.libPage--; self.renderPhotos(); }
    });
    ui.onClick('BTN_LIB_NEXT', function () {
        var maxP = Math.max(0, Math.ceil(self.album.listPhotos().length / PAGE_SIZE) - 1);
        if (self.libPage < maxP) { self.libPage++; self.renderPhotos(); }
    });
    ui.onClick('BTN_LIB_REORDER', function () { return self.openReorder(); });
    ui.onClick('BTN_PHOTOS_ADD_USB', function () { return self.openUsbBrowser(); });
    ui.onClick('BTN_PHOTOS_ADD_LS', function () { return self.openLocalSend(); });
    ui.onClick('BTN_PHOTOS_CLEAR_ALL', function () { return self.promptClearAll(); });

    // Photo Detail
    ui.onClick('BTN_DET_SHOW', function () { return self.onToggleDetailEnabled(); });
    ui.onClick('BTN_DET_CROP', function () { return self.openCropEditor(self.selectedPhotoId, 'PHOTO_DETAIL'); });
    ui.onClick('BTN_DET_VIEW_NOW', function () { return self.viewPhotoFullScreen(self.selectedPhotoId); });
    ui.onClick('BTN_DET_MOVE_UP', function () { return self.onMoveDetail(-1); });
    ui.onClick('BTN_DET_MOVE_DOWN', function () { return self.onMoveDetail(1); });
    ui.onClick('BTN_DET_MOVE_FIRST', function () { return self.onMoveDetailFirst(); });
    ui.onClick('BTN_DET_DELETE', function () { return self.promptDeleteDetail(); });

    // Reorder Photos
    for (var ri = 0; ri < PAGE_SIZE; ri++) {
        (function (slotIdx) {
            ui.onClick('REO_SLOT_' + slotIdx, function () { return self.onReorderSlotClick(slotIdx); });
            var rc = ui.comp('REO_SLOT_' + slotIdx);
            if (rc && typeof rc.on === 'function') {
                rc.on('focus', function (ev) {
                    if (ev && (ev.focus === true || ev.value === true || (ev.focus !== false && ev.row !== undefined))) {
                        self.onReorderSlotFocus(slotIdx);
                    }
                });
            }
        })(ri);
    }
    ui.onClick('BTN_REO_UP', function () { return self.onReorderStep(-1); });
    ui.onClick('BTN_REO_DOWN', function () { return self.onReorderStep(1); });
    ui.onClick('BTN_REO_DONE', function () {
        self.reorderPickedId = null;
        return self.renderReorder();
    });
    ui.onClick('BTN_REO_PREV', function () {
        if (self.reorderPage > 0) { self.reorderPage--; self.renderReorder(); }
    });
    ui.onClick('BTN_REO_NEXT', function () {
        var maxP = Math.max(0, Math.ceil(self.album.listPhotos().length / PAGE_SIZE) - 1);
        if (self.reorderPage < maxP) { self.reorderPage++; self.renderReorder(); }
    });

    // USB Browser
    for (var uiIdx = 0; uiIdx < PAGE_SIZE; uiIdx++) {
        (function (slotIdx) {
            ui.onClick('USB_SLOT_' + slotIdx, function () { return self.onUsbSlotClick(slotIdx); });
            var uc = ui.comp('USB_SLOT_' + slotIdx);
            if (uc && typeof uc.on === 'function') {
                uc.on('focus', function (ev) {
                    if (ev && (ev.focus === true || ev.value === true || (ev.focus !== false && ev.row !== undefined))) {
                        self.onUsbSlotFocus(slotIdx);
                    }
                });
            }
        })(uiIdx);
    }
    ui.onClick('BTN_USB_UP', function () { return self.onUsbUp(); });
    ui.onClick('BTN_USB_PREV', function () {
        if (self.usbPage > 0) { self.usbPage--; self.renderUsbBrowser(); }
    });
    ui.onClick('BTN_USB_NEXT', function () {
        var list = self.usbDrive ? self.usbEntries : self.usbDrives;
        var maxP = Math.max(0, Math.ceil(list.length / PAGE_SIZE) - 1);
        if (self.usbPage < maxP) { self.usbPage++; self.renderUsbBrowser(); }
    });
    ui.onClick('BTN_USB_IMPORT_SEL', function () { return self.onUsbImportSelected(); });
    ui.onClick('BTN_USB_IMPORT_ALL', function () { return self.onUsbImportAllInFolder(); });
    ui.onClick('BTN_USB_REFRESH', function () { return self.refreshUsb(); });

    // LocalSend Receive screen
    ui.onClick('BTN_LS_TOGGLE', function () { return self.onLocalSendToggle(); });
    ui.onClick('BTN_LS_INCOMING', function () { return self.openIncomingPopup(); });
    ui.onClick('BTN_LS_CANCEL', function () { return self.onLocalSendCancel(); });
    ui.onClick('BTN_LS_RECHECK', function () { return self.recheckLocalSend(); });
    ui.onClick('BTN_LS_DONE', function () { return ui.close('LOCALSEND_RECEIVE'); });

    // Software fallback Crop Editor
    ui.onClick('BTN_EDF_ZOOM_IN', function () { return self.onFallbackEditorZoom(1.15); });
    ui.onClick('BTN_EDF_ZOOM_OUT', function () { return self.onFallbackEditorZoom(1 / 1.15); });
    ui.onClick('BTN_EDF_UP', function () { return self.onFallbackEditorPan(0, -56); });
    ui.onClick('BTN_EDF_DOWN', function () { return self.onFallbackEditorPan(0, 56); });
    ui.onClick('BTN_EDF_LEFT', function () { return self.onFallbackEditorPan(-56, 0); });
    ui.onClick('BTN_EDF_RIGHT', function () { return self.onFallbackEditorPan(56, 0); });
    ui.onClick('BTN_EDF_FILL', function () { return self.onFallbackEditorFill(); });
    ui.onClick('BTN_EDF_FIT', function () { return self.onFallbackEditorFit(); });
    ui.onClick('BTN_EDF_RESET', function () { return self.onFallbackEditorReset(); });
    ui.onClick('BTN_EDF_SAVE', function () { return self.onFallbackEditorSave(); });

    // Software fallback Frame Menu popup
    ui.onClick('BTN_FM_PREV', function () {
        return ui.close('FRAME_MENU').then(function () { return self.stepSlideshow(-1); });
    });
    ui.onClick('BTN_FM_NEXT', function () {
        return ui.close('FRAME_MENU').then(function () { return self.stepSlideshow(1); });
    });
    ui.onClick('BTN_FM_PAUSE', function () {
        self.slideshow.togglePause();
        return ui.close('FRAME_MENU');
    });
    ui.onClick('BTN_FM_CROP', function () {
        var cur = self.slideshow.current();
        return ui.close('FRAME_MENU').then(function () {
            if (cur) return self.openCropEditor(cur.id, 'FRAME');
        });
    });
    ui.onClick('BTN_FM_MENU', function () {
        self._framePreserveSequence = true;
        return ui.close('FRAME_MENU').then(function () { return self.openHome(); });
    });
    ui.onClick('BTN_FM_EXIT', function () {
        return ui.close('FRAME_MENU').then(function () { return self.exitApp(); });
    });

    // LocalSend Incoming Transfer popup
    ui.onClick('BTN_LS_ACCEPT', function () { return self.onRespondIncoming(true); });
    ui.onClick('BTN_LS_DECLINE', function () { return self.onRespondIncoming(false); });

    // Interval popup
    slideshowMod.INTERVAL_CHOICES.forEach(function (sec) {
        ui.onClick('BTN_INT_' + sec, function () {
            if (self.settings) self.settings.set('cycleSec', sec, 'user');
            self.renderSettings();
            self.renderHome();
            return ui.close('INTERVAL_POPUP');
        });
    });

    // Order popup
    ui.onClick('BTN_ORD_ORDERED', function () { return self.onSelectOrder('ordered'); });
    ui.onClick('BTN_ORD_SHUFFLE', function () { return self.onSelectOrder('shuffle'); });
    ui.onClick('BTN_ORD_RSTART', function () { return self.onSelectOrder('random_start_ordered'); });

    // Language popup
    ui.onClick('BTN_LANG_AUTO', function () { return self.onSelectLanguage('auto'); });
    ui.onClick('BTN_LANG_EN', function () { return self.onSelectLanguage('en'); });
    ui.onClick('BTN_LANG_ZH_CN', function () { return self.onSelectLanguage('zh-CN'); });

    // Reusable confirm & notice popups
    ui.onClick('BTN_CNF_YES', function () { return self.onConfirmYes(); });
    ui.onClick('BTN_CNF_NO', function () {
        self._confirmAction = null;
        return ui.close('CONFIRM_POPUP');
    });
    ui.onClick('BTN_NTC_OK', function () { return ui.close('NOTICE_POPUP'); });

    // GPU FrameRenderer events
    if (this.renderer) {
        this.renderer.on('ready', function (ok) {
            if (ok && self._frameActive && self._isFrameForeground()) {
                self._presentCurrentFrame(false);
            } else if (ok && self._editorActive && self._isEditorForeground() && self._editorSession) {
                self._presentEditor();
            }
        });
        this.renderer.on('action', function (act) { self.onRendererAction(act); });
        this.renderer.on('editorSave', function (photoId, newView) { self.onGpuEditorSave(photoId, newView); });
        this.renderer.on('editorCancel', function () { self.onGpuEditorCancel(); });
        this.renderer.on('closedByHmi', function (prevMode) { self.onRendererClosedByHmi(prevMode); });
        this.renderer.on('disconnected', function () { self.onRendererDisconnected(); });
        this.renderer.on('needReload', function () { self._reloadGpuCurrent(); });
    }

    // Build container-ID -> screen-name map for real BMW RHMI applicationStackChanged tracking
    for (var si = 0; si < APP_SCREENS.length; si++) {
        var sName = APP_SCREENS[si];
        var sComp = ui.comp(sName);
        if (sComp && typeof sComp.getId === 'function') {
            this._stateIdToName[Number(sComp.getId())] = sName;
        }
    }
    if (ui.rhmi && typeof ui.rhmi.on === 'function') {
        ui.rhmi.on('applicationStackChanged', function (stack) {
            self._onApplicationStackChanged(stack);
        });
    }

    // Screen visibility & focus lifecycle
    ui.onVisible(function (name, visible) {
        self._onScreenVisible(name, visible);
    });
    if (typeof ui.onFocus === 'function') {
        ui.onFocus(function (name, focused) {
            self._onScreenFocus(name, focused);
        });
    }

    var initLangPromise = this.applyLanguage(true);

    // Sync initial entry state (FRAME if already configured, HOME on first launch)
    var entryPromise = this.syncEntryState();
    // Probe optional LocalSend availability in background
    this.refreshLocalSendProbe(true);
    return Promise.all([initLangPromise, entryPromise]);
};

PictureFrameController.prototype.syncEntryState = function () {
    var target = this.album.isSetupComplete() ? 'FRAME' : 'HOME';
    if (this.ui && typeof this.ui.setEntryState === 'function') {
        return Promise.resolve(this.ui.setEntryState(target)).catch(function () {});
    }
    return Promise.resolve();
};

PictureFrameController.prototype._onApplicationStackChanged = function (stack) {
    this._hasRhmiStack = true;
    var rootArr = null;
    if (stack && typeof stack === 'object') {
        var keys = Object.keys(stack);
        for (var i = 0; i < keys.length; i++) {
            var k = keys[i];
            var arr = stack[k];
            if (k === 'ROOT_APP' && Array.isArray(arr)) {
                rootArr = arr;
            }
        }
    }
    if (rootArr && rootArr.length > 0) {
        var topId = Number(rootArr[rootArr.length - 1]);
        this._rhmiTopState = this._stateIdToName[topId] || null;
        // Keep _screenStack aligned with real RHMI ROOT_APP stack
        var nextStack = [];
        for (var r = 0; r < rootArr.length; r++) {
            var nm = this._stateIdToName[Number(rootArr[r])];
            if (nm && nextStack.indexOf(nm) < 0) nextStack.push(nm);
        }
        if (nextStack.length > 0) this._screenStack = nextStack;
    } else {
        this._rhmiTopState = null;
    }
    this._scheduleForegroundSync();
};

PictureFrameController.prototype._getTopScreen = function () {
    for (var p = 0; p < POPUP_SCREENS.length; p++) {
        if (this.ui.isVisible(POPUP_SCREENS[p])) {
            return POPUP_SCREENS[p];
        }
    }
    if (this._hasRhmiStack) {
        return this._rhmiTopState;
    }
    for (var i = this._screenStack.length - 1; i >= 0; i--) {
        if (this.ui.isVisible(this._screenStack[i])) {
            return this._screenStack[i];
        }
    }
    return null;
};

PictureFrameController.prototype._isEditorOnFrame = function () {
    return Boolean(this._editorSession && this._editorSession.hostScreen === 'FRAME');
};

PictureFrameController.prototype._isFrameForeground = function () {
    if (this._exiting) return false;
    if (!this.ui.isVisible('FRAME')) return false;
    if (typeof this.ui.hasFocus === 'function' && !this.ui.hasFocus('FRAME')) return false;
    return this._getTopScreen() === 'FRAME';
};

PictureFrameController.prototype._isEditorForeground = function () {
    if (this._exiting) return false;
    if (this._isEditorOnFrame()) {
        return this._isFrameForeground();
    }
    if (!this.ui.isVisible('EDITOR')) return false;
    if (typeof this.ui.hasFocus === 'function' && !this.ui.hasFocus('EDITOR')) return false;
    return this._getTopScreen() === 'EDITOR';
};

PictureFrameController.prototype._scheduleForegroundSync = function () {
    if (this._fgSyncQueued) return;
    this._fgSyncQueued = true;
    var self = this;
    Promise.resolve().then(function () {
        self._syncForeground();
    });
};

PictureFrameController.prototype._syncForeground = function () {
    this._fgSyncQueued = false;
    if (this._exiting) return;

    var editorOnFrame = this._isEditorOnFrame();
    var frameTop = !editorOnFrame && this._isFrameForeground();
    if (frameTop) {
        if (!this._frameActive) {
            this._enterFrameScreen();
        } else if (this.renderer && this.renderer.isAvailable() && !this.renderer.shown && !this._frameShowTimer) {
            this._presentCurrentFrame(false);
        }
    } else if (this._frameActive) {
        // Preserve current slide if FRAME is still on the stack underneath (e.g. popup/voice/Menu/Editor)
        var stillOnStack = this.ui.isVisible('FRAME');
        this._leaveFrameScreen();
        if (stillOnStack) this._framePreserveSequence = true;
    }

    var editorTop = this._isEditorForeground();
    var hostName = editorOnFrame ? 'FRAME' : 'EDITOR';
    if (editorTop && this._editorSession) {
        if (!this._editorActive) {
            this._enterEditorScreen();
        } else if (this.renderer && this.renderer.isAvailable() && !this.renderer.shown && !this._editorShowTimer) {
            this._presentEditor();
        }
    } else if (this._editorActive) {
        if (this.renderer && this.renderer.editorView && this._editorSession) {
            this._editorSession.draftView = this.renderer.getEditorView();
        }
        var editorStillOnStack = this.ui.isVisible(hostName);
        this._leaveEditorScreen();
        if (!editorStillOnStack) {
            this._editorSession = null;
            if (this.renderer) this.renderer.editorPhoto = null;
        }
    } else if (!editorTop) {
        if (!this.ui.isVisible(hostName) && this._editorSession && !this._editorOpening) {
            this._editorSession = null;
            if (this.renderer) this.renderer.editorPhoto = null;
        }
        if (this.renderer && this.renderer.mode === 'editor') {
            this.renderer.hide();
        }
    }
};

PictureFrameController.prototype._onScreenVisible = function (name, visible) {
    if (visible) {
        if (this._exiting) return;
        var si = this._screenStack.indexOf(name);
        if (si >= 0) this._screenStack.splice(si, 1);
        this._screenStack.push(name);
    }

    if (name === 'HOME' && visible) {
        this.renderHome();
    } else if (name === 'SETTINGS' && visible) {
        this.renderSettings();
    } else if (name === 'PHOTOS' && visible) {
        this.renderPhotos();
        this.refreshLocalSendProbe(false);
    } else if (name === 'PHOTO_DETAIL' && visible) {
        this.renderPhotoDetail();
    } else if (name === 'REORDER_PHOTOS' && visible) {
        this.renderReorder();
    } else if (name === 'LOCALSEND_RECEIVE' && !visible && !this.lsPopupOpen) {
        // Stop idle receive cleanly when user navigates away from LocalSend screen
        if (this.lsReceiver) {
            this.lsReceiver.stopReceiving({ ifIdle: true });
        }
        this._stopLsTick();
    }

    this._scheduleForegroundSync();
};

PictureFrameController.prototype._onScreenFocus = function (name, focused) {
    if (name === 'FRAME' || name === 'EDITOR') {
        if (!focused) {
            // Hide immediately when losing focus to a system overlay/popup/voice assistant
            if (name === 'FRAME') {
                this.slideshow.stopTimer();
                this._cancelFrameShowTimer();
                if (this._isEditorOnFrame()) {
                    if (this.renderer && this.renderer.editorView && this._editorSession) {
                        this._editorSession.draftView = this.renderer.getEditorView();
                    }
                    this._cancelEditorShowTimer();
                }
                if (this.renderer && (this.renderer.mode === 'viewer' || (this._isEditorOnFrame() && this.renderer.mode === 'editor'))) {
                    this.renderer.hide();
                }
            } else if (name === 'EDITOR') {
                if (this.renderer && this.renderer.editorView && this._editorSession) {
                    this._editorSession.draftView = this.renderer.getEditorView();
                }
                this._cancelEditorShowTimer();
                if (this.renderer && this.renderer.mode === 'editor') {
                    this.renderer.hide();
                }
            }
        }
        this._scheduleForegroundSync();
    }
};

/* ---------------- Full-Screen Picture Frame Lifecycle ---------------- */

PictureFrameController.prototype._closeNonFrameScreens = function () {
    var toClose = [];
    for (var i = this._screenStack.length - 1; i >= 0; i--) {
        if (this._screenStack[i] !== 'FRAME') {
            toClose.push(this._screenStack[i]);
        }
    }
    this._screenStack = this._screenStack.indexOf('FRAME') >= 0 ? ['FRAME'] : [];
    var ui = this.ui;
    return Promise.all(toClose.map(function (name) {
        return Promise.resolve(ui.close(name)).catch(function () {});
    }));
};

PictureFrameController.prototype.startOrResumeFrame = function () {
    if (this._framePreserveSequence && this.slideshow.current()) {
        return this.resumeOrStartFrame();
    }
    return this.completeSetupAndStartFrame();
};

PictureFrameController.prototype.completeSetupAndStartFrame = function () {
    var active = this.album.listEnabledPhotos();
    if (!active.length) {
        return this.showNotice(
            this._t('notice.noActive.title', 'No Active Photos'),
            this._t('notice.noActive.bodyStart', 'Add at least one photo and turn it on under Photos.')
        );
    }
    var self = this;
    this.album.setSetupComplete(true);
    this._framePreserveSequence = false;
    this._frameStartPhotoId = null;
    return this.syncEntryState().then(function () {
        return self.ui.open('FRAME');
    }).then(function () {
        return self._closeNonFrameScreens();
    });
};

PictureFrameController.prototype.resumeOrStartFrame = function () {
    var active = this.album.listEnabledPhotos();
    if (!active.length) {
        return this.showNotice(
            this._t('notice.noActive.title', 'No Active Photos'),
            this._t('notice.noActive.bodyResume', 'Add at least one photo to start Picture Frame.')
        );
    }
    var self = this;
    this.album.setSetupComplete(true);
    this._framePreserveSequence = true;
    this._frameStartPhotoId = null;
    return this.syncEntryState().then(function () {
        return self.ui.open('FRAME');
    }).then(function () {
        return self._closeNonFrameScreens();
    });
};

PictureFrameController.prototype.viewPhotoFullScreen = function (photoId) {
    var photo = this.album.getPhoto(photoId);
    if (!photo) return Promise.resolve();
    if (!photo.enabled) {
        this.album.setPhotoEnabled(photo.id, true);
    }
    var self = this;
    this.album.setSetupComplete(true);
    this._framePreserveSequence = false;
    this._frameStartPhotoId = photo.id;
    return this.syncEntryState().then(function () {
        return self.ui.open('FRAME');
    }).then(function () {
        return self._closeNonFrameScreens();
    });
};

PictureFrameController.prototype._cancelFrameShowTimer = function () {
    if (this._frameShowTimer) {
        clearTimeout(this._frameShowTimer);
        this._frameShowTimer = null;
    }
};

PictureFrameController.prototype._enterFrameScreen = function () {
    var enabled = this.album.listEnabledPhotos();
    if (!enabled.length) {
        this.album.setSetupComplete(false);
        this.syncEntryState();
        this.renderHome();
        this.ui.open('HOME');
        return;
    }

    this._frameActive = true;
    var orderMode = this.getOrderMode();

    if (this._framePreserveSequence && this.slideshow.current()) {
        this.slideshow.syncPhotos(enabled, orderMode);
    } else {
        this.slideshow.resetForBoot(enabled, orderMode, {
            startPhotoId: this._frameStartPhotoId || null
        });
    }
    this._framePreserveSequence = false;
    this._frameStartPhotoId = null;

    var self = this;
    this._cancelFrameShowTimer();
    var showNow = function () {
        self._frameShowTimer = null;
        if (!self._frameActive || !self._isFrameForeground()) return;
        self._presentCurrentFrame(false);
    };

    if (this.showDelayMs > 0 && this.renderer && !this.renderer.shown) {
        this._frameShowTimer = setTimeout(showNow, this.showDelayMs);
        if (this._frameShowTimer.unref) this._frameShowTimer.unref();
    } else {
        showNow();
    }
};

PictureFrameController.prototype._leaveFrameScreen = function () {
    this._frameActive = false;
    this._cancelFrameShowTimer();
    this._cancelPredecode();
    this.slideshow.stopTimer();
    if (this.renderer && this.renderer.mode === 'viewer') {
        this.renderer.hide();
    }
};

PictureFrameController.prototype._presentCurrentFrame = function (useFade) {
    if (!this._frameActive || !this._isFrameForeground()) return;
    var photo = this.slideshow.current();
    if (!photo) return;
    var img = this.album.decodePhoto(photo.id);
    if (!img) {
        this.log.warn('could not decode photo: ' + photo.name);
        return;
    }

    var pos = this.slideshow.positionInfo();
    var cycleSec = this.getCycleSec();
    var meta = {
        index: pos.index,
        total: pos.total,
        paused: pos.paused,
        canPause: cycleSec > 0 && pos.total > 1
    };

    if (this.renderer && this.renderer.isAvailable()) {
        this.renderer.showViewerPhoto(photo, img, meta, {
            fade: Boolean(useFade && this.getTransition() === 'fade')
        });
    } else {
        // Software RHMI fallback on FRAME_GFX
        var png = codec.renderViewportPng(img, photo.view, FALLBACK_FRAME_W, FALLBACK_FRAME_H, { level: 2 });
        this._setGraphicPng('FRAME_GFX', 'Graphic', png);
    }

    var self = this;
    this.slideshow.startTimer(cycleSec, function () {
        self._presentCurrentFrame(true);
    });
    this._schedulePredecodeNext();
};

PictureFrameController.prototype._cancelPredecode = function () {
    if (this._predecodeTimer) {
        clearTimeout(this._predecodeTimer);
        this._predecodeTimer = null;
    }
};

PictureFrameController.prototype._schedulePredecodeNext = function () {
    this._cancelPredecode();
    var nextPhoto = this.slideshow.peekNext();
    if (!nextPhoto) return;
    var self = this;
    this._predecodeTimer = setTimeout(function () {
        self._predecodeTimer = null;
        if (!self._frameActive) return;
        var nextImg = self.album.decodePhoto(nextPhoto.id);
        if (nextImg && self.renderer && self.renderer.isAvailable()) {
            self.renderer.preuploadNext(nextPhoto.id, nextImg);
        }
    }, 600);
    if (this._predecodeTimer.unref) this._predecodeTimer.unref();
};

PictureFrameController.prototype.stepSlideshow = function (dir) {
    var next = dir < 0 ? this.slideshow.prev() : this.slideshow.next();
    if (!next) return;
    this._presentCurrentFrame(true);
};

PictureFrameController.prototype._reloadGpuCurrent = function () {
    if (!this.renderer || !this.renderer.isAvailable()) return;
    if (this._isEditorForeground() && this._editorSession) {
        this._presentEditor();
    } else if (this._isFrameForeground() && this._frameActive) {
        this._presentCurrentFrame(false);
    }
};

PictureFrameController.prototype.onRendererAction = function (actionId) {
    if (actionId === 'prev') {
        this.stepSlideshow(-1);
        return;
    }
    if (actionId === 'next') {
        this.stepSlideshow(1);
        return;
    }
    if (actionId === 'pause') {
        var paused = this.slideshow.togglePause();
        if (this.renderer) {
            this.renderer.updateViewerMeta({ paused: paused });
        }
        return;
    }
    if (actionId === 'adjust') {
        var cur = this.slideshow.current();
        if (cur) {
            this.openCropEditor(cur.id, 'FRAME');
        }
        return;
    }
    if (actionId === 'menu' || actionId === 'settings') {
        this._framePreserveSequence = true;
        this.slideshow.stopTimer();
        if (this.renderer) this.renderer.hide();
        this.openHome();
        return;
    }
    if (actionId === 'exit') {
        this.exitApp();
    }
};

PictureFrameController.prototype.onRendererClosedByHmi = function (prevMode) {
    this.slideshow.stopTimer();
    this._cancelFrameShowTimer();
    this._cancelEditorShowTimer();
    if (prevMode === 'editor' && this._editorSession) {
        if (this.renderer && this.renderer.editorView) {
            this._editorSession.draftView = this.renderer.getEditorView();
        }
        var wasOnFrame = this._isEditorOnFrame();
        this._editorActive = false;
        if (wasOnFrame) {
            this._editorSession = null;
            if (this.renderer) this.renderer.editorPhoto = null;
        } else if (this._isEditorForeground()) {
            // Avoid leaving the user on the EDITOR host screen if the overlay was closed
            this.onGpuEditorCancel();
        }
    }
};

PictureFrameController.prototype.onRendererDisconnected = function () {
    this.slideshow.stopTimer();
    this._cancelFrameShowTimer();
    this._cancelEditorShowTimer();
    if (this._editorActive && this._editorSession && this._isEditorForeground()) {
        var wasOnFrame = this._isEditorOnFrame();
        var sess = this._editorSession;
        var draft = (this.renderer && this.renderer.editorView) ? this.renderer.getEditorView() : sess.draftView;
        var photo = this.album.getPhoto(sess.photoId);
        var img = photo ? this.album.decodePhoto(photo.id) : null;
        this._editorActive = false;
        this._editorOpening = false;
        this._editorSession = null;
        if (this.renderer) this.renderer.editorPhoto = null;
        if (wasOnFrame) {
            this._framePreserveSequence = true;
            this._scheduleForegroundSync();
        } else if (photo && img) {
            this._fallbackFromGpuEditor(photo, img, draft);
        } else {
            this.ui.close('EDITOR');
        }
    }
};

/**
 * Handles FrontCCU rotary controller events (used both as fallback when mgu-inputgate isn't
 * installed and to open FRAME_MENU / navigate in software fallback mode).
 */
PictureFrameController.prototype.onFrontCcu = function (v) {
    if (!v) return;
    if (this.renderer && this.renderer.isAvailable() && this.renderer.shown) {
        this.renderer.handleFrontCcuFallback(v);
        return;
    }
    // Software fallback controller handling on FRAME screen
    if (!this.ui.isVisible('FRAME') || this.ui.isVisible('FRAME_MENU')) return;
    var push = v.frontRotaryEncoderPushButton;
    var pressed = push === 1 || push === 2 || push === 'DREHGEBER_KURZ_GEDRUECKT' || push === 'DREHGEBER_LANG_GEDRUECKT';
    var justPressed = pressed && !this._fallbackCcuPressed;
    this._fallbackCcuPressed = pressed;

    if (justPressed) {
        this.openFallbackFrameMenu();
        return;
    }

    var pos = v.frontRotaryEncoderOperation;
    if (typeof pos === 'number' && pos !== 65535) {
        if (this._fallbackCcuPos !== null) {
            var d = ((pos - this._fallbackCcuPos + 32768) & 0xffff) - 32768;
            if (d > 0 && d <= 32) this.stepSlideshow(1);
            else if (d < 0 && d >= -32) this.stepSlideshow(-1);
        }
        this._fallbackCcuPos = pos;
    }
};

PictureFrameController.prototype.openFallbackFrameMenu = function () {
    var pos = this.slideshow.positionInfo();
    var title = pos.photo ? pos.photo.name : this._t('home.title', 'Picture Frame');
    var sub = pos.total > 0 ? this._t('frameMenu.sub', 'Photo {0} of {1}', pos.index, pos.total) : '';
    var pauseTxt = pos.paused
        ? this._t('frameMenu.resume', 'Resume Slideshow')
        : this._t('frameMenu.pause', 'Pause Slideshow');
    var self = this;
    return Promise.all([
        this.ui.text('FM_TITLE', title),
        this.ui.text('FM_SUB', sub),
        this.ui.text('BTN_FM_PAUSE', pauseTxt),
        this.ui.visible('BTN_FM_PAUSE', this.getCycleSec() > 0 && pos.total > 1)
    ]).then(function () {
        return self.ui.open('FRAME_MENU');
    });
};

PictureFrameController.prototype.exitApp = function () {
    this._exiting = true;
    this._editorOpening = false;
    this._editorSession = null;
    this._leaveEditorScreen();
    this._leaveFrameScreen();
    if (this.renderer) this.renderer.hide();
    if (this.lsReceiver) {
        this.lsReceiver.stopReceiving({ ifIdle: true });
    }
    this._stopLsTick();

    var ui = this.ui;
    var seen = Object.create(null);
    var toClose = [];
    for (var s = this._screenStack.length - 1; s >= 0; s--) {
        var sn = this._screenStack[s];
        if (!seen[sn]) {
            seen[sn] = true;
            toClose.push(sn);
        }
    }
    for (var i = APP_SCREENS.length - 1; i >= 0; i--) {
        var name = APP_SCREENS[i];
        if (!seen[name] && ui.isVisible(name)) {
            seen[name] = true;
            toClose.push(name);
        }
    }
    if (!toClose.length) {
        toClose.push('FRAME');
    }
    this._screenStack = [];

    var self = this;
    var p = Promise.resolve();
    toClose.forEach(function (name) {
        p = p.then(function () {
            return Promise.resolve(ui.close(name)).catch(function () {});
        });
    });
    return p.then(function () {
        self._exiting = false;
    }, function (err) {
        self._exiting = false;
        throw err;
    });
};

/* ---------------- Home & Slideshow Settings Screens ---------------- */

PictureFrameController.prototype._localSendSubtitle = function () {
    if (!this.lsProbe) return this._t('ls.subDefault', 'Send photos wirelessly from your phone');
    if (this.lsProbe.status === 'ready') return this._t('ls.subReady', 'Send photos wirelessly over car Wi-Fi');
    if (this.lsProbe.status === 'upgrade_required') {
        return this._t('ls.subUpgrade', 'Update required (v{0}+ from {1})', lsBridge.MIN_REQUIRED_VERSION, lsBridge.STORE_REPO);
    }
    return this._t('ls.subNotInstalled', 'Not installed · Install from {0}', lsBridge.STORE_REPO);
};

PictureFrameController.prototype.openHome = function () {
    if (this.renderer) this.renderer.hide();
    var self = this;
    return this.renderHome().then(function () {
        return self.ui.open('HOME');
    });
};

PictureFrameController.prototype.renderHome = function () {
    var lang = this.getActiveLanguage();
    var stats = this.album.getStats();
    var hasPhotos = stats.totalCount > 0;
    var hasActive = stats.enabledCount > 0;
    var transLabel = this.getTransition() === 'fade'
        ? i18n.tr(lang, 'slideshow.transition.fade', 'Smooth Fade')
        : i18n.tr(lang, 'slideshow.transition.none', 'Instant');
    var intLabel = slideshowMod.formatInterval(this.getCycleSec(), lang);
    var ordLabel = slideshowMod.formatOrderMode(this.getOrderMode(), lang);
    var slideshowSummary = intLabel + ' · ' + ordLabel + ' · ' + transLabel;

    var hdr = hasPhotos
        ? i18n.tr(lang, 'home.title', 'Picture Frame')
        : i18n.tr(lang, 'home.welcome', 'Welcome to Picture Frame');
    var photoWord = stats.totalCount === 1
        ? i18n.tr(lang, 'home.photoOne', 'photo')
        : i18n.tr(lang, 'home.photoMany', 'photos');
    var sub = hasPhotos
        ? i18n.tr(lang, 'home.subWithPhotos', '{0} of {1} {2} shown · {3} · {4}', stats.enabledCount, stats.totalCount, photoWord, intLabel, ordLabel)
        : i18n.tr(lang, 'home.subEmpty', 'Add photos in Photos to display them full-screen on your iDrive display.');

    var photosSub = hasPhotos
        ? i18n.tr(lang, 'home.photosSubCount', '{0} {1} ({2} shown) · Add, reorder & frame', stats.totalCount, photoWord, stats.enabledCount)
        : i18n.tr(lang, 'home.photosSubEmpty', 'No photos yet · Add from USB or LocalSend');

    var startTitle = this.album.isSetupComplete()
        ? i18n.tr(lang, 'home.startView', 'View Picture Frame')
        : i18n.tr(lang, 'home.startFirst', 'Start Picture Frame');

    return Promise.all([
        this.ui.text('HOME_HDR', hdr),
        this.ui.text('HOME_SUB', sub),
        this.ui.visible('BTN_HOME_START', hasActive),
        this.ui.cells('BTN_HOME_START', 0, {
            Text1stRow: startTitle,
            Text2ndRow: i18n.tr(lang, 'home.startSub', 'Show your photos full-screen')
        }),
        this.ui.cells('BTN_HOME_PHOTOS', 0, {
            Text1stRow: i18n.tr(lang, 'home.photosTitle', 'Photos'),
            Text2ndRow: photosSub
        }),
        this.ui.cells('BTN_HOME_SLIDESHOW', 0, {
            Text1stRow: i18n.tr(lang, 'home.slideshowTitle', 'Slideshow'),
            Text2ndRow: slideshowSummary
        }),
        this.ui.cells('BTN_HOME_ABOUT', 0, {
            Text1stRow: i18n.tr(lang, 'home.aboutTitle', 'About'),
            Text2ndRow: i18n.tr(lang, 'home.aboutSub', 'Picture Frame v{0}', this.version)
        })
    ]);
};

PictureFrameController.prototype.openSettings = function () {
    if (this.renderer) this.renderer.hide();
    var self = this;
    return this.renderSettings().then(function () {
        return self.ui.open('SETTINGS');
    });
};

PictureFrameController.prototype.renderSettings = function () {
    var lang = this.getActiveLanguage();
    var transLabel = this.getTransition() === 'fade'
        ? i18n.tr(lang, 'slideshow.transition.fade', 'Smooth Fade')
        : i18n.tr(lang, 'slideshow.transition.none', 'Instant');

    return Promise.all([
        this.ui.cells('BTN_SET_INTERVAL', 0, {
            Text1stRow: i18n.tr(lang, 'settings.interval', 'Slide Duration'),
            Text2ndRow: slideshowMod.formatInterval(this.getCycleSec(), lang)
        }),
        this.ui.cells('BTN_SET_ORDER', 0, {
            Text1stRow: i18n.tr(lang, 'settings.order', 'Startup & Playback Order'),
            Text2ndRow: slideshowMod.formatOrderMode(this.getOrderMode(), lang)
        }),
        this.ui.cells('BTN_SET_TRANSITION', 0, {
            Text1stRow: i18n.tr(lang, 'settings.transition', 'Transition'),
            Text2ndRow: transLabel
        }),
        this.ui.cells('BTN_SET_LANGUAGE', 0, {
            Text1stRow: i18n.tr(lang, 'lang.label', 'Language'),
            Text2ndRow: this._formatLanguageSetting(this.getLanguageSetting(), lang)
        })
    ]);
};

PictureFrameController.prototype.onSelectOrder = function (mode) {
    if (this.settings) {
        this.settings.set('orderMode', slideshowMod.normalizeOrderMode(mode), 'user');
    }
    this.renderSettings();
    this.renderHome();
    return this.ui.close('ORDER_POPUP');
};

PictureFrameController.prototype.onToggleTransition = function () {
    var next = this.getTransition() === 'fade' ? 'none' : 'fade';
    if (this.settings) this.settings.set('transition', next, 'user');
    return Promise.all([this.renderSettings(), this.renderHome()]);
};

PictureFrameController.prototype.renderAbout = function () {
    var fallbackBody = [
        'Picture Frame v{0}',
        '',
        'Turn your BMW iDrive display into a full-screen digital picture frame for your favorite photos.',
        '',
        'Tip: Press and hold any physical preset button (1-8) while highlighting Picture Frame in Apps to save it as a one-touch shortcut.',
        '',
        'Photos are stored locally inside this app. Supported photo formats: JPG, PNG, and BMP.',
        '',
        'Optional wireless receiving uses MGU LocalSend Service (v{1}+) available from {2} in MGU Store.',
        '',
        'Open-source software (GPL-3.0-only).'
    ].join('\n');
    var body = this._t('about.body', fallbackBody, this.version, lsBridge.MIN_REQUIRED_VERSION, lsBridge.STORE_REPO);
    return this.ui.text('ABT_BODY', body);
};

PictureFrameController.prototype.openAbout = function () {
    var self = this;
    return this.renderAbout().then(function () {
        return self.ui.open('ABOUT');
    });
};

/* ---------------- Photos Library & Photo Detail ---------------- */

PictureFrameController.prototype.openPhotos = function () {
    this.libPage = 0;
    var self = this;
    return this.renderPhotos().then(function () {
        return self.ui.open('PHOTOS');
    });
};

PictureFrameController.prototype.renderPhotos = function () {
    var lang = this.getActiveLanguage();
    var photos = this.album.listPhotos();
    var stats = this.album.getStats();
    var totalPages = Math.max(1, Math.ceil(photos.length / PAGE_SIZE));
    if (this.libPage >= totalPages) this.libPage = totalPages - 1;
    var start = this.libPage * PAGE_SIZE;

    var hdr = photos.length > 0
        ? i18n.tr(lang, 'photos.headerCount', 'Photos ({0} of {1} shown · {2})', stats.enabledCount, stats.totalCount, formatBytes(stats.totalBytes))
        : i18n.tr(lang, 'photos.headerEmpty', 'Photos');

    var tasks = [
        this.ui.text('LIB_HDR', hdr),
        this.ui.cells('BTN_PHOTOS_ADD_LS', 0, {
            Text1stRow: i18n.tr(lang, 'photos.addLsTitle', 'Receive via LocalSend'),
            Text2ndRow: this._localSendSubtitle()
        }),
        this.ui.visible('LIB_EMPTY', photos.length === 0),
        this.ui.visible('BTN_LIB_PREV', this.libPage > 0),
        this.ui.visible('BTN_LIB_NEXT', this.libPage < totalPages - 1),
        this.ui.visible('BTN_LIB_REORDER', photos.length >= 2),
        this.ui.visible('BTN_PHOTOS_CLEAR_ALL', photos.length > 0)
    ];

    for (var i = 0; i < PAGE_SIZE; i++) {
        var idx = start + i;
        var slot = 'LIB_SLOT_' + i;
        if (idx < photos.length) {
            var p = photos[idx];
            var status = p.enabled
                ? i18n.tr(lang, 'photos.statusShown', 'Shown')
                : i18n.tr(lang, 'photos.statusHidden', 'Hidden');
            var framing = viewport.describeView(p.view, p.width, p.height, viewport.DEFAULT_VP_W, viewport.DEFAULT_VP_H, lang);
            tasks.push(this.ui.visible(slot, true));
            tasks.push(this.ui.cells(slot, 0, {
                Text1stRow: (idx + 1) + '. ' + p.name,
                Text2ndRow: status + ' · ' + framing
            }));
        } else {
            tasks.push(this.ui.visible(slot, false));
        }
    }

    if (photos.length > 0 && start < photos.length) {
        tasks.push(this._setPreviewFromFile('LIB_PREVIEW', this.album.getThumbPath(photos[start])));
    } else {
        tasks.push(this._clearPreview('LIB_PREVIEW'));
    }

    return Promise.all(tasks);
};

PictureFrameController.prototype.onLibrarySlotFocus = function (slotIdx) {
    var photos = this.album.listPhotos();
    var idx = this.libPage * PAGE_SIZE + slotIdx;
    if (idx < 0 || idx >= photos.length) return;
    this._setPreviewFromFile('LIB_PREVIEW', this.album.getThumbPath(photos[idx]));
};

PictureFrameController.prototype.onLibrarySlotClick = function (slotIdx) {
    var photos = this.album.listPhotos();
    var idx = this.libPage * PAGE_SIZE + slotIdx;
    if (idx < 0 || idx >= photos.length) return Promise.resolve();
    this.selectedPhotoId = photos[idx].id;
    var self = this;
    return this.renderPhotoDetail().then(function () {
        return self.ui.open('PHOTO_DETAIL');
    });
};

PictureFrameController.prototype.renderPhotoDetail = function () {
    var lang = this.getActiveLanguage();
    var photo = this.album.getPhoto(this.selectedPhotoId);
    if (!photo) return Promise.resolve();
    var photos = this.album.listPhotos();
    var idx = this.album.getPhotoIndex(photo.id);
    var srcLabel = photo.source === 'localsend'
        ? i18n.tr(lang, 'detail.srcLocalSend', 'Received via LocalSend')
        : i18n.tr(lang, 'detail.srcUsb', 'Copied from USB');
    var framing = viewport.describeView(photo.view, photo.width, photo.height, viewport.DEFAULT_VP_W, viewport.DEFAULT_VP_H, lang);
    var meta = i18n.tr(lang, 'detail.meta', 'Position {0} of {1} · {2}x{3} · {4}\n{5} · {6}',
        idx + 1, photos.length, photo.origWidth, photo.origHeight, formatBytes(photo.fileBytes), srcLabel, framing);

    return Promise.all([
        this.ui.text('DET_HDR', photo.name),
        this.ui.text('DET_META', meta),
        this.ui.cells('BTN_DET_SHOW', 0, {
            Text1stRow: i18n.tr(lang, 'detail.showTitle', 'Show in Slideshow'),
            Text2ndRow: photo.enabled
                ? i18n.tr(lang, 'detail.showOn', 'On — Included in Picture Frame')
                : i18n.tr(lang, 'detail.showOff', 'Off — Hidden from Picture Frame')
        }),
        this.ui.cells('BTN_DET_CROP', 0, {
            Text1stRow: i18n.tr(lang, 'detail.adjustTitle', 'Adjust View'),
            Text2ndRow: framing
        }),
        this.ui.visible('BTN_DET_MOVE_UP', idx > 0),
        this.ui.visible('BTN_DET_MOVE_DOWN', idx >= 0 && idx < photos.length - 1),
        this.ui.visible('BTN_DET_MOVE_FIRST', idx > 0),
        this._setPreviewFromFile('DET_PREVIEW', this.album.getThumbPath(photo))
    ]);
};

PictureFrameController.prototype.onToggleDetailEnabled = function () {
    var photo = this.album.getPhoto(this.selectedPhotoId);
    if (!photo) return Promise.resolve();
    this.album.setPhotoEnabled(photo.id, !photo.enabled);
    this.syncEntryState();
    return Promise.all([this.renderPhotoDetail(), this.renderPhotos(), this.renderHome()]);
};

PictureFrameController.prototype.onMoveDetail = function (delta) {
    if (!this.selectedPhotoId) return Promise.resolve();
    this.album.movePhoto(this.selectedPhotoId, delta);
    return Promise.all([this.renderPhotoDetail(), this.renderPhotos()]);
};

PictureFrameController.prototype.onMoveDetailFirst = function () {
    if (!this.selectedPhotoId) return Promise.resolve();
    this.album.movePhotoToFirst(this.selectedPhotoId);
    return Promise.all([this.renderPhotoDetail(), this.renderPhotos()]);
};

PictureFrameController.prototype.promptDeleteDetail = function () {
    var photo = this.album.getPhoto(this.selectedPhotoId);
    if (!photo) return Promise.resolve();
    var self = this;
    return this.openConfirm(
        this._t('detail.deleteConfirm.title', 'Delete Photo?'),
        this._t('detail.deleteConfirm.body', 'Remove "{0}" from Picture Frame?', photo.name),
        this._t('detail.deleteConfirm.yes', 'Delete Photo'),
        function () {
            self.album.deletePhoto(photo.id);
            self.selectedPhotoId = null;
            self.syncEntryState();
            return Promise.all([
                self.renderPhotos(),
                self.renderHome()
            ]).then(function () {
                return self.ui.close('PHOTO_DETAIL');
            });
        }
    );
};

PictureFrameController.prototype.promptClearAll = function () {
    var stats = this.album.getStats();
    if (!stats.totalCount) return Promise.resolve();
    var self = this;
    var countPhrase = stats.totalCount === 1
        ? this._t('photos.clearConfirm.bodyOne', 'Delete 1 saved photo from Picture Frame?')
        : this._t('photos.clearConfirm.bodyMany', 'Delete all {0} saved photos from Picture Frame?', stats.totalCount);
    return this.openConfirm(
        this._t('photos.clearConfirm.title', 'Remove All Photos?'),
        countPhrase,
        this._t('photos.clearConfirm.yes', 'Remove All'),
        function () {
            self.album.clearAll();
            self.selectedPhotoId = null;
            self.syncEntryState();
            return Promise.all([
                self.renderPhotos(),
                self.renderHome()
            ]);
        }
    );
};

/* ---------------- Reorder Photos Screen ---------------- */

PictureFrameController.prototype.openReorder = function () {
    this.reorderPage = 0;
    this.reorderPickedId = null;
    var self = this;
    return this.renderReorder().then(function () {
        return self.ui.open('REORDER_PHOTOS');
    });
};

PictureFrameController.prototype.renderReorder = function () {
    var lang = this.getActiveLanguage();
    var photos = this.album.listPhotos();
    var totalPages = Math.max(1, Math.ceil(photos.length / PAGE_SIZE));
    if (this.reorderPage >= totalPages) this.reorderPage = totalPages - 1;
    var start = this.reorderPage * PAGE_SIZE;

    var picked = this.reorderPickedId ? this.album.getPhoto(this.reorderPickedId) : null;
    var pickedIdx = picked ? this.album.getPhotoIndex(picked.id) : -1;
    if (!picked) this.reorderPickedId = null;

    var hint = picked
        ? i18n.tr(lang, 'reorder.hintMoving', 'Moving #{0} "{1}" — move up/down or tap destination', pickedIdx + 1, picked.name)
        : i18n.tr(lang, 'reorder.hintIdle', 'Tap a photo to pick it up and change its order.');

    var tasks = [
        this.ui.text('REO_HDR', i18n.tr(lang, 'reorder.header', 'Reorder Photos ({0})', photos.length)),
        this.ui.text('REO_HINT', hint),
        this.ui.visible('BTN_REO_UP', Boolean(picked && pickedIdx > 0)),
        this.ui.visible('BTN_REO_DOWN', Boolean(picked && pickedIdx >= 0 && pickedIdx < photos.length - 1)),
        this.ui.visible('BTN_REO_DONE', Boolean(picked)),
        this.ui.visible('BTN_REO_PREV', this.reorderPage > 0),
        this.ui.visible('BTN_REO_NEXT', this.reorderPage < totalPages - 1)
    ];

    for (var i = 0; i < PAGE_SIZE; i++) {
        var idx = start + i;
        var slot = 'REO_SLOT_' + i;
        if (idx < photos.length) {
            var p = photos[idx];
            var isPicked = picked && picked.id === p.id;
            var sub = isPicked
                ? i18n.tr(lang, 'reorder.subSelected', 'Selected to move')
                : (picked
                    ? i18n.tr(lang, 'reorder.subPlaceHere', 'Tap to place here')
                    : (p.enabled
                        ? i18n.tr(lang, 'reorder.subShown', 'Shown in slideshow')
                        : i18n.tr(lang, 'reorder.subHidden', 'Hidden')));
            var prefix = isPicked ? i18n.tr(lang, 'reorder.movingPrefix', '[Moving] ') : '';
            tasks.push(this.ui.visible(slot, true));
            tasks.push(this.ui.cells(slot, 0, {
                Text1stRow: prefix + (idx + 1) + '. ' + p.name,
                Text2ndRow: sub
            }));
        } else {
            tasks.push(this.ui.visible(slot, false));
        }
    }

    var previewPhoto = picked || (photos.length > start ? photos[start] : null);
    if (previewPhoto) {
        tasks.push(this._setPreviewFromFile('REO_PREVIEW', this.album.getThumbPath(previewPhoto)));
    } else {
        tasks.push(this._clearPreview('REO_PREVIEW'));
    }

    return Promise.all(tasks);
};

PictureFrameController.prototype.onReorderSlotFocus = function (slotIdx) {
    var photos = this.album.listPhotos();
    var idx = this.reorderPage * PAGE_SIZE + slotIdx;
    if (idx < 0 || idx >= photos.length) return;
    this._setPreviewFromFile('REO_PREVIEW', this.album.getThumbPath(photos[idx]));
};

PictureFrameController.prototype.onReorderSlotClick = function (slotIdx) {
    var photos = this.album.listPhotos();
    var idx = this.reorderPage * PAGE_SIZE + slotIdx;
    if (idx < 0 || idx >= photos.length) return Promise.resolve();
    var clicked = photos[idx];

    if (!this.reorderPickedId) {
        this.reorderPickedId = clicked.id;
        return this.renderReorder();
    }
    if (this.reorderPickedId === clicked.id) {
        this.reorderPickedId = null;
        return this.renderReorder();
    }
    this.album.movePhotoToIndex(this.reorderPickedId, idx);
    this.reorderPickedId = null;
    return Promise.all([this.renderReorder(), this.renderPhotos()]);
};

PictureFrameController.prototype.onReorderStep = function (delta) {
    if (!this.reorderPickedId) return Promise.resolve();
    var nextIdx = this.album.movePhoto(this.reorderPickedId, delta);
    if (nextIdx >= 0) {
        this.reorderPage = Math.floor(nextIdx / PAGE_SIZE);
    }
    return Promise.all([this.renderReorder(), this.renderPhotos()]);
};

/* ---------------- Crop & Position Editor (GPU + Software Fallback) ---------------- */

PictureFrameController.prototype._cancelEditorShowTimer = function () {
    if (this._editorShowTimer) {
        clearTimeout(this._editorShowTimer);
        this._editorShowTimer = null;
    }
};

PictureFrameController.prototype._enterEditorScreen = function () {
    if (!this._editorSession) return;
    this._editorOpening = false;
    this._editorActive = true;
    this._cancelEditorShowTimer();
    var self = this;
    var showNow = function () {
        self._editorShowTimer = null;
        if (!self._editorActive || !self._isEditorForeground() || !self._editorSession) return;
        self._presentEditor();
    };
    if (this.showDelayMs > 0 && this.renderer && !this.renderer.shown) {
        this._editorShowTimer = setTimeout(showNow, this.showDelayMs);
        if (this._editorShowTimer.unref) this._editorShowTimer.unref();
    } else {
        showNow();
    }
};

PictureFrameController.prototype._leaveEditorScreen = function () {
    this._editorActive = false;
    this._cancelEditorShowTimer();
    if (this.renderer && this.renderer.mode === 'editor') {
        this.renderer.hide();
    }
};

PictureFrameController.prototype._presentEditor = function () {
    if (!this._editorActive || !this._isEditorForeground() || !this._editorSession) return;
    var sess = this._editorSession;
    var photo = this.album.getPhoto(sess.photoId);
    if (!photo) {
        this.onGpuEditorCancel();
        return;
    }
    var img = this.album.decodePhoto(photo.id);
    if (!img) {
        this.log.warn('editor photo unavailable: ' + photo.name);
        this.onGpuEditorCancel();
        return;
    }
    if (this.renderer && this.renderer.isAvailable()) {
        this.renderer.showEditor(photo, img, sess.draftView);
    } else {
        this._fallbackFromGpuEditor(photo, img, sess.draftView);
    }
};

PictureFrameController.prototype._openFallbackEditorWithImage = function (photo, img, draftView) {
    this._editorFallbackPhotoId = photo.id;
    this._editorFallbackImg = img;
    this._editorFallbackView = viewport.normalizeView(
        draftView || photo.view,
        img.w,
        img.h,
        viewport.DEFAULT_VP_W,
        viewport.DEFAULT_VP_H
    );
};

PictureFrameController.prototype._fallbackFromGpuEditor = function (photo, img, draftView) {
    this._openFallbackEditorWithImage(photo, img, draftView);
    var self = this;
    return this.renderFallbackEditor().then(function () {
        return self.ui.open('EDITOR_FALLBACK');
    }).then(function () {
        return Promise.resolve(self.ui.close('EDITOR')).catch(function () {});
    });
};

PictureFrameController.prototype.openCropEditor = function (photoId, origin) {
    var photo = this.album.getPhoto(photoId);
    if (!photo) return Promise.resolve();
    var seq = ++this._editorOpenSeq;
    var self = this;
    this.slideshow.stopTimer();
    this._cancelFrameShowTimer();

    return this.album.decodePhotoAsync(photo.id).then(function (img) {
        if (seq !== self._editorOpenSeq || self._exiting) return;
        var freshPhoto = self.album.getPhoto(photo.id);
        if (!freshPhoto || !img) {
            return self.showNotice(
                self._t('notice.photoUnavail.title', 'Photo Unavailable'),
                self._t('notice.photoUnavail.body', 'Could not open this photo for framing.')
            );
        }

        self._editorOrigin = origin || 'PHOTO_DETAIL';

        if (self.renderer && self.renderer.isAvailable()) {
            self._cancelEditorShowTimer();

            // When Adjust View is launched from full-screen FRAME, keep FRAME as the active RHMI
            // host state and switch the GPU layer directly from viewer -> editor with zero state flicker.
            if (self._editorOrigin === 'FRAME' && self._isFrameForeground()) {
                self._frameActive = false;
                self._framePreserveSequence = true;
                self._editorOpening = false;
                self._editorActive = true;
                self._editorSession = {
                    photoId: freshPhoto.id,
                    origin: 'FRAME',
                    hostScreen: 'FRAME',
                    draftView: null
                };
                self.log.info('openCropEditor in-place on FRAME: ' + freshPhoto.name);
                self.renderer.showEditor(freshPhoto, img, null);
                return Promise.resolve();
            }

            // From PHOTO_DETAIL, open child state EDITOR (ParentState: PHOTO_DETAIL) so BMW RHMI
            // pushes it cleanly onto the stack and BACK returns directly to PHOTO_DETAIL.
            self._editorActive = false;
            self._editorOpening = true;
            self._editorSession = {
                photoId: freshPhoto.id,
                origin: self._editorOrigin,
                hostScreen: 'EDITOR',
                draftView: null
            };
            if (self.renderer.shown) {
                self.renderer.hide();
            }
            self.log.info('openCropEditor opening EDITOR from ' + self._editorOrigin + ': ' + freshPhoto.name);
            return self.ui.open('EDITOR').then(function () {
                if (seq !== self._editorOpenSeq) return;
                if (self._isEditorForeground()) {
                    self._syncForeground();
                } else {
                    self._scheduleForegroundSync();
                }
            }).catch(function (err) {
                self._editorOpening = false;
                self._editorSession = null;
                self.log.warn('open EDITOR failed: ' + (err && err.message ? err.message : err));
            });
        }

        // Software fallback editor via native RHMI listWithPreview
        self._openFallbackEditorWithImage(freshPhoto, img, null);
        return self.renderFallbackEditor().then(function () {
            return self.ui.open('EDITOR_FALLBACK');
        });
    }).catch(function (err) {
        self.log.warn('openCropEditor error: ' + (err && err.message ? err.message : err));
        return self.showNotice(
            self._t('notice.photoUnavail.title', 'Photo Unavailable'),
            self._t('notice.photoUnavail.body', 'Could not open this photo for framing.')
        );
    });
};

PictureFrameController.prototype.onGpuEditorSave = function (photoId, newView) {
    var wasOnFrame = this._isEditorOnFrame();
    this._editorOpening = false;
    this._editorActive = false;
    this._editorSession = null;
    this._cancelEditorShowTimer();
    try {
        this.album.setPhotoView(photoId, newView);
    } catch (err) {
        this.log.warn('save photo view error: ' + (err && err.message ? err.message : err));
    }
    if (this.renderer) {
        this.renderer.editorPhoto = null;
        if (!wasOnFrame) {
            this.renderer.hide();
        }
    }
    if (wasOnFrame) {
        return this._finishEditorReturn();
    }
    var self = this;
    return this.ui.close('EDITOR').then(function () {
        return self._finishEditorReturn();
    });
};

PictureFrameController.prototype.onGpuEditorCancel = function () {
    var wasOnFrame = this._isEditorOnFrame();
    this._editorOpening = false;
    this._editorActive = false;
    this._editorSession = null;
    this._cancelEditorShowTimer();
    if (this.renderer) {
        this.renderer.editorPhoto = null;
        if (!wasOnFrame) {
            this.renderer.hide();
        }
    }
    if (wasOnFrame) {
        return this._finishEditorReturn();
    }
    var self = this;
    return this.ui.close('EDITOR').then(function () {
        return self._finishEditorReturn();
    });
};

PictureFrameController.prototype._finishEditorReturn = function () {
    if (this._editorOrigin === 'FRAME') {
        this._framePreserveSequence = true;
        if (this.ui.isVisible('FRAME')) {
            this._scheduleForegroundSync();
            return Promise.resolve();
        }
        return this.ui.open('FRAME');
    }
    return Promise.all([this.renderPhotoDetail(), this.renderPhotos()]);
};

PictureFrameController.prototype.renderFallbackEditor = function () {
    var lang = this.getActiveLanguage();
    var photo = this.album.getPhoto(this._editorFallbackPhotoId);
    var img = this._editorFallbackImg;
    if (!photo || !img || !this._editorFallbackView) return Promise.resolve();

    var desc = viewport.describeView(this._editorFallbackView, img.w, img.h, viewport.DEFAULT_VP_W, viewport.DEFAULT_VP_H, lang);
    var png = codec.renderViewportPng(img, this._editorFallbackView, PREVIEW_W, PREVIEW_H, { level: 2 });
    return Promise.all([
        this.ui.text('EDF_HDR', i18n.tr(lang, 'editorFallback.hdr', 'Adjust: {0}', photo.name)),
        this.ui.text('EDF_INFO', desc),
        this._setGraphicPng('EDF_PREVIEW', 'Illustration', png)
    ]);
};

PictureFrameController.prototype.onFallbackEditorZoom = function (factor) {
    var img = this._editorFallbackImg;
    if (!img || !this._editorFallbackView) return Promise.resolve();
    this._editorFallbackView = viewport.applyZoomAtPoint(
        this._editorFallbackView,
        factor,
        viewport.DEFAULT_VP_W * 0.5,
        viewport.DEFAULT_VP_H * 0.5,
        0,
        0,
        img.w,
        img.h,
        viewport.DEFAULT_VP_W,
        viewport.DEFAULT_VP_H
    );
    return this.renderFallbackEditor();
};

PictureFrameController.prototype.onFallbackEditorPan = function (dx, dy) {
    var img = this._editorFallbackImg;
    if (!img || !this._editorFallbackView) return Promise.resolve();
    this._editorFallbackView = viewport.applyPanDelta(
        this._editorFallbackView,
        dx,
        dy,
        img.w,
        img.h,
        viewport.DEFAULT_VP_W,
        viewport.DEFAULT_VP_H
    );
    return this.renderFallbackEditor();
};

PictureFrameController.prototype.onFallbackEditorFill = function () {
    var img = this._editorFallbackImg;
    if (!img) return Promise.resolve();
    this._editorFallbackView = viewport.makeFillView(img.w, img.h, viewport.DEFAULT_VP_W, viewport.DEFAULT_VP_H);
    return this.renderFallbackEditor();
};

PictureFrameController.prototype.onFallbackEditorFit = function () {
    var img = this._editorFallbackImg;
    if (!img) return Promise.resolve();
    this._editorFallbackView = viewport.makeFitView(img.w, img.h, viewport.DEFAULT_VP_W, viewport.DEFAULT_VP_H);
    return this.renderFallbackEditor();
};

PictureFrameController.prototype.onFallbackEditorReset = function () {
    var photo = this.album.getPhoto(this._editorFallbackPhotoId);
    var img = this._editorFallbackImg;
    if (!photo || !img) return Promise.resolve();
    this._editorFallbackView = viewport.normalizeView(photo.view, img.w, img.h, viewport.DEFAULT_VP_W, viewport.DEFAULT_VP_H);
    return this.renderFallbackEditor();
};

PictureFrameController.prototype.onFallbackEditorSave = function () {
    if (this._editorFallbackPhotoId && this._editorFallbackView) {
        this.album.setPhotoView(this._editorFallbackPhotoId, this._editorFallbackView);
    }
    this._editorFallbackImg = null;
    var self = this;
    return this.ui.close('EDITOR_FALLBACK').then(function () {
        return self._finishEditorReturn();
    });
};

/* ---------------- USB Photo Importer ---------------- */

PictureFrameController.prototype.openUsbBrowser = function () {
    this.usbSelected = Object.create(null);
    this.usbPage = 0;
    this.usbRelPath = '';
    this.usbDrive = null;
    var self = this;
    return this.refreshUsb().then(function () {
        return self.ui.open('USB_BROWSER');
    });
};

PictureFrameController.prototype.refreshUsb = function () {
    this.usbDrives = this.usb ? this.usb.listDrives() : [];
    if (this.usbDrives.length === 1) {
        this.usbDrive = this.usbDrives[0].name;
        this.usbEntries = this.usb.browse(this.usbDrive, this.usbRelPath);
    } else if (this.usbDrive) {
        var exists = this.usbDrives.some(function (d) { return d.name === this.usbDrive; }, this);
        if (exists) {
            this.usbEntries = this.usb.browse(this.usbDrive, this.usbRelPath);
        } else {
            this.usbDrive = null;
            this.usbRelPath = '';
            this.usbEntries = [];
        }
    } else {
        this.usbEntries = [];
    }
    this.usbPage = 0;
    return this.renderUsbBrowser();
};

PictureFrameController.prototype.renderUsbBrowser = function () {
    var lang = this.getActiveLanguage();
    var selCount = Object.keys(this.usbSelected).length;
    var tasks = [];

    if (!this.usbDrives.length) {
        tasks.push(this.ui.text('USB_HDR', i18n.tr(lang, 'usb.hdr', 'USB Drive')));
        tasks.push(this.ui.text('USB_STATUS', i18n.tr(lang, 'usb.noDrive', 'No USB drive detected. Plug in a USB drive containing JPG, PNG, or BMP photos and tap Refresh USB Drives.')));
        tasks.push(this.ui.visible('BTN_USB_UP', false));
        tasks.push(this.ui.visible('BTN_USB_PREV', false));
        tasks.push(this.ui.visible('BTN_USB_NEXT', false));
        tasks.push(this.ui.visible('BTN_USB_IMPORT_SEL', false));
        tasks.push(this.ui.visible('BTN_USB_IMPORT_ALL', false));
        for (var k = 0; k < PAGE_SIZE; k++) tasks.push(this.ui.visible('USB_SLOT_' + k, false));
        tasks.push(this._clearPreview('USB_PREVIEW'));
        return Promise.all(tasks);
    }

    if (!this.usbDrive) {
        // Multiple USB drives mounted -> let user choose drive
        var dPages = Math.max(1, Math.ceil(this.usbDrives.length / PAGE_SIZE));
        if (this.usbPage >= dPages) this.usbPage = dPages - 1;
        var dStart = this.usbPage * PAGE_SIZE;
        tasks.push(this.ui.text('USB_HDR', i18n.tr(lang, 'usb.selectDriveHdr', 'Select USB Drive')));
        tasks.push(this.ui.text('USB_STATUS', i18n.tr(lang, 'usb.selectDriveStatus', 'Choose a USB drive to browse for photos.')));
        tasks.push(this.ui.visible('BTN_USB_UP', false));
        tasks.push(this.ui.visible('BTN_USB_PREV', this.usbPage > 0));
        tasks.push(this.ui.visible('BTN_USB_NEXT', this.usbPage < dPages - 1));
        tasks.push(this.ui.visible('BTN_USB_IMPORT_SEL', false));
        tasks.push(this.ui.visible('BTN_USB_IMPORT_ALL', false));
        for (var di = 0; di < PAGE_SIZE; di++) {
            var idx = dStart + di;
            var slot = 'USB_SLOT_' + di;
            if (idx < this.usbDrives.length) {
                tasks.push(this.ui.visible(slot, true));
                tasks.push(this.ui.cells(slot, 0, {
                    Text1stRow: this.usbDrives[idx].name,
                    Text2ndRow: i18n.tr(lang, 'usb.driveOpen', 'USB Drive · Open')
                }));
            } else {
                tasks.push(this.ui.visible(slot, false));
            }
        }
        tasks.push(this._clearPreview('USB_PREVIEW'));
        return Promise.all(tasks);
    }

    var folderPhotos = this.usbEntries.filter(function (e) { return !e.isDir; });
    var totalPages = Math.max(1, Math.ceil(this.usbEntries.length / PAGE_SIZE));
    if (this.usbPage >= totalPages) this.usbPage = totalPages - 1;
    var start = this.usbPage * PAGE_SIZE;
    var loc = this.usbRelPath ? (this.usbDrive + '/' + this.usbRelPath) : this.usbDrive;

    var statusMsg = this.usbEntries.length === 0
        ? i18n.tr(lang, 'usb.emptyFolder', 'No folders or supported photos (JPG, PNG, BMP) in this folder.')
        : (selCount > 0
            ? (selCount === 1
                ? i18n.tr(lang, 'usb.selectedOne', '1 photo selected · Tap Import Selected Photos below')
                : i18n.tr(lang, 'usb.selectedMany', '{0} photos selected · Tap Import Selected Photos below', selCount))
            : i18n.tr(lang, 'usb.tapToSelect', 'Tap photos to select them, or import all {0} photos in this folder.', folderPhotos.length));

    tasks.push(this.ui.text('USB_HDR', loc));
    tasks.push(this.ui.text('USB_STATUS', statusMsg));
    tasks.push(this.ui.visible('BTN_USB_UP', Boolean(this.usbRelPath || this.usbDrives.length > 1)));
    tasks.push(this.ui.visible('BTN_USB_PREV', this.usbPage > 0));
    tasks.push(this.ui.visible('BTN_USB_NEXT', this.usbPage < totalPages - 1));
    tasks.push(this.ui.visible('BTN_USB_IMPORT_SEL', selCount > 0));
    tasks.push(this.ui.cells('BTN_USB_IMPORT_SEL', 0, {
        Text1stRow: i18n.tr(lang, 'usb.importSelTitle', 'Import Selected ({0})', selCount),
        Text2ndRow: i18n.tr(lang, 'usb.importSelSub', 'Copy selected photos into Picture Frame')
    }));
    tasks.push(this.ui.visible('BTN_USB_IMPORT_ALL', folderPhotos.length > 0));
    tasks.push(this.ui.cells('BTN_USB_IMPORT_ALL', 0, {
        Text1stRow: i18n.tr(lang, 'usb.importAllTitle', 'Import All Photos Here ({0})', folderPhotos.length),
        Text2ndRow: i18n.tr(lang, 'usb.importAllSub', 'Copy all supported photos in this folder')
    }));

    var firstPhotoEntry = null;
    for (var i = 0; i < PAGE_SIZE; i++) {
        var eIdx = start + i;
        var slotName = 'USB_SLOT_' + i;
        if (eIdx < this.usbEntries.length) {
            var ent = this.usbEntries[eIdx];
            tasks.push(this.ui.visible(slotName, true));
            if (ent.isDir) {
                tasks.push(this.ui.cells(slotName, 0, {
                    Text1stRow: ent.name + '/',
                    Text2ndRow: i18n.tr(lang, 'usb.folderSub', 'Folder · Tap to open')
                }));
            } else {
                if (!firstPhotoEntry) firstPhotoEntry = ent;
                var isSel = Boolean(this.usbSelected[ent.fullPath]);
                var selPrefix = isSel ? i18n.tr(lang, 'usb.selectedPrefix', '[Selected] ') : '';
                var sizeStr = formatBytes(ent.size);
                tasks.push(this.ui.cells(slotName, 0, {
                    Text1stRow: selPrefix + ent.name,
                    Text2ndRow: isSel
                        ? i18n.tr(lang, 'usb.tapDeselect', '{0} · Tap to deselect', sizeStr)
                        : i18n.tr(lang, 'usb.tapSelect', '{0} · Tap to select', sizeStr)
                }));
            }
        } else {
            tasks.push(this.ui.visible(slotName, false));
        }
    }

    if (firstPhotoEntry) {
        tasks.push(this._previewUsbEntry(firstPhotoEntry));
    } else {
        tasks.push(this._clearPreview('USB_PREVIEW'));
    }

    return Promise.all(tasks);
};

PictureFrameController.prototype._previewUsbEntry = function (entry) {
    if (!entry || entry.isDir) return this._clearPreview('USB_PREVIEW');
    if (entry.size && entry.size > codec.MAX_FILE_BYTES) {
        return this._clearPreview('USB_PREVIEW');
    }
    try {
        var cached = this.usbPreviewCache[entry.fullPath];
        if (cached && fs.existsSync(cached)) {
            return this._setPreviewFromFile('USB_PREVIEW', cached);
        }
    } catch (e) {}

    var reqId = ++this._usbPreviewReqId;
    var self = this;
    return codec.decodePhotoFileAsync(entry.fullPath, { maxSide: 640 }).then(function (decoded) {
        if (reqId !== self._usbPreviewReqId) return;
        if (!decoded) return self._clearPreview('USB_PREVIEW');
        var defView = viewport.makeFillView(decoded.w, decoded.h, PREVIEW_W, PREVIEW_H);
        var png = codec.renderViewportPng(decoded, defView, PREVIEW_W, PREVIEW_H, { level: 1 });
        var staged = self._stageBytes('usb_prev_' + (++self._stageSeq) + '.png', png);
        if (staged) self.usbPreviewCache[entry.fullPath] = staged;
        return self._setGraphicPng('USB_PREVIEW', 'Illustration', png);
    }).catch(function () {
        if (reqId !== self._usbPreviewReqId) return;
        return self._clearPreview('USB_PREVIEW');
    });
};

PictureFrameController.prototype.onUsbSlotFocus = function (slotIdx) {
    if (!this.usbDrive) return;
    var idx = this.usbPage * PAGE_SIZE + slotIdx;
    if (idx < 0 || idx >= this.usbEntries.length) return;
    var ent = this.usbEntries[idx];
    if (ent.isDir) {
        this._clearPreview('USB_PREVIEW');
    } else {
        this._previewUsbEntry(ent);
    }
};

PictureFrameController.prototype.onUsbSlotClick = function (slotIdx) {
    if (!this.usbDrive) {
        var dIdx = this.usbPage * PAGE_SIZE + slotIdx;
        if (dIdx < 0 || dIdx >= this.usbDrives.length) return Promise.resolve();
        this.usbDrive = this.usbDrives[dIdx].name;
        this.usbRelPath = '';
        this.usbEntries = this.usb.browse(this.usbDrive, '');
        this.usbPage = 0;
        return this.renderUsbBrowser();
    }

    var idx = this.usbPage * PAGE_SIZE + slotIdx;
    if (idx < 0 || idx >= this.usbEntries.length) return Promise.resolve();
    var ent = this.usbEntries[idx];
    if (ent.isDir) {
        this.usbRelPath = ent.relPath;
        this.usbEntries = this.usb.browse(this.usbDrive, this.usbRelPath);
        this.usbPage = 0;
        return this.renderUsbBrowser();
    }

    if (this.usbSelected[ent.fullPath]) {
        delete this.usbSelected[ent.fullPath];
    } else {
        this.usbSelected[ent.fullPath] = ent;
    }
    return this.renderUsbBrowser();
};

PictureFrameController.prototype.onUsbUp = function () {
    if (!this.usbDrive) return Promise.resolve();
    if (!this.usbRelPath) {
        if (this.usbDrives.length > 1) {
            this.usbDrive = null;
            this.usbEntries = [];
            this.usbPage = 0;
        }
        return this.renderUsbBrowser();
    }
    var slash = this.usbRelPath.lastIndexOf('/');
    this.usbRelPath = slash >= 0 ? this.usbRelPath.slice(0, slash) : '';
    this.usbEntries = this.usb.browse(this.usbDrive, this.usbRelPath);
    this.usbPage = 0;
    return this.renderUsbBrowser();
};

PictureFrameController.prototype._importUsbBatch = function (entries) {
    if (this._usbImporting || !entries || !entries.length) return Promise.resolve();
    this._usbImporting = true;
    var self = this;
    var added = 0;
    var failed = 0;
    var lastErr = '';
    var total = entries.length;

    function importNext(idx) {
        if (idx >= total) return Promise.resolve();
        var ent = entries[idx];
        var prog = total === 1
            ? self._t('usb.importingOne', 'Importing photo...')
            : self._t('usb.importingProgress', 'Importing photo {0} of {1}...', idx + 1, total);
        return Promise.resolve(self.ui.text('USB_STATUS', prog)).catch(function () {}).then(function () {
            return self.album.importFromFileAsync(ent.fullPath, {
                source: 'usb',
                displayName: ent.name,
                deleteSource: false
            });
        }).then(function () {
            added++;
        }, function (err) {
            failed++;
            var rawErr = err && err.message ? err.message : String(err || 'unreadable');
            lastErr = friendlyImportError(err, self.getActiveLanguage());
            self.log.warn('USB import failed for ' + ent.name + ': ' + rawErr);
        }).then(function () {
            return importNext(idx + 1);
        });
    }

    return importNext(0).then(function () {
        self._usbImporting = false;
        self.usbSelected = Object.create(null);
        return Promise.all([
            self.renderUsbBrowser(),
            self.renderPhotos(),
            self.renderHome()
        ]);
    }).then(function () {
        if (added > 0) {
            var msg = added === 1
                ? self._t('usb.addedOne', '1 photo was copied to Picture Frame.')
                : self._t('usb.addedMany', '{0} photos were copied to Picture Frame.', added);
            if (failed > 0) {
                msg += failed === 1
                    ? self._t('usb.skippedOne', ' 1 file was skipped.')
                    : self._t('usb.skippedMany', ' {0} files were skipped.', failed);
            }
            return self.showNotice(self._t('usb.addedTitle', 'Photos Added'), msg);
        }
        return self.showNotice(
            self._t('usb.failedTitle', 'Import Failed'),
            lastErr || self._t('err.import.generic', 'Could not import the selected photo.')
        );
    }).catch(function (err) {
        self._usbImporting = false;
        self.log.warn('USB batch import error: ' + (err && err.message ? err.message : err));
        return self.renderUsbBrowser();
    });
};

PictureFrameController.prototype.onUsbImportSelected = function () {
    var keys = Object.keys(this.usbSelected);
    if (!keys.length) return Promise.resolve();
    var list = keys.map(function (k) { return this.usbSelected[k]; }, this);
    return this._importUsbBatch(list);
};

PictureFrameController.prototype.onUsbImportAllInFolder = function () {
    if (!this.usbDrive) return Promise.resolve();
    var photos = this.usb.listPhotosInFolder(this.usbDrive, this.usbRelPath);
    if (!photos.length) return Promise.resolve();
    return this._importUsbBatch(photos);
};

/* ---------------- Optional LocalSend Photo Receiver ---------------- */

PictureFrameController.prototype.refreshLocalSendProbe = function (force) {
    var now = Date.now();
    if (!force && this.lsProbe && (now - this._lastLsProbeAt) < LS_PROBE_THROTTLE_MS) {
        return Promise.resolve(this.lsProbe);
    }
    if (!force && this._lsProbeInflight) {
        return this._lsProbeInflight;
    }
    var self = this;
    this._lastLsProbeAt = now;
    var p = Promise.resolve(this.probeLocalSendFn({ lang: this.getActiveLanguage() })).then(function (res) {
        self._lsProbeInflight = null;
        self._lastLsProbeAt = Date.now();
        self.lsProbe = res;
        self.renderPhotos();
        if (self.ui.isVisible('LOCALSEND_RECEIVE')) self.renderLocalSend();
        return res;
    }).catch(function () {
        self._lsProbeInflight = null;
        return self.lsProbe;
    });
    this._lsProbeInflight = p;
    return p;
};

PictureFrameController.prototype.openLocalSend = function () {
    var self = this;
    this.lsStatusNotice = '';
    return this.refreshLocalSendProbe(true).then(function (res) {
        if (!res || res.status !== 'ready') {
            var lang = self.getActiveLanguage();
            var formatted = lsBridge.formatProbeNotice(res, lang);
            var title = (lang === 'en' && res && res.title) ? res.title : formatted.title;
            var msg = (lang === 'en' && res && res.message) ? res.message : formatted.message;
            return self.showNotice(title, msg);
        }
        return self.renderLocalSend().then(function () {
            return self.ui.open('LOCALSEND_RECEIVE');
        }).then(function () {
            return self._startLocalSendSession();
        });
    });
};

PictureFrameController.prototype.recheckLocalSend = function () {
    var self = this;
    return this.refreshLocalSendProbe(true).then(function (res) {
        if (res && res.status === 'ready') {
            return self._startLocalSendSession();
        }
        return self.renderLocalSend();
    });
};

PictureFrameController.prototype._ensureLsReceiver = function () {
    if (this.lsReceiver) return this.lsReceiver;
    var self = this;
    var rec = this.createReceiverFn({ log: this.log });
    this.lsReceiver = rec;

    rec.on('state', function (st) {
        self.lsState = st;
        self._handleLsStateChange(st);
    });

    rec.on('transfer_done', function (ev) {
        self._handleLsTransferDone(ev);
    });

    rec.on('receive_revoked', function () {
        self.lsStatusNotice = self._t('ls.revoked', 'Another app took over LocalSend receiving. Tap Start Receiving to resume.');
        self.renderLocalSend();
    });

    rec.on('error', function (err) {
        self.lsStatusNotice = lsBridge.friendlyReceiveError(err, self.getActiveLanguage());
        self.renderLocalSend();
    });

    rec.on('disconnected', function () {
        self.renderLocalSend();
    });

    return rec;
};

PictureFrameController.prototype._startLocalSendSession = function () {
    var self = this;
    var rec = this._ensureLsReceiver();
    this.lsStatusNotice = '';
    this._startLsTick();
    return rec.startReceiving(lsBridge.RECEIVE_DURATION_SEC).then(function () {
        return self.renderLocalSend();
    }).catch(function (err) {
        self.lsStatusNotice = lsBridge.friendlyReceiveError(err, self.getActiveLanguage());
        return self.renderLocalSend();
    });
};

PictureFrameController.prototype.onLocalSendToggle = function () {
    var self = this;
    if (this.lsReceiver && this.lsReceiver.active) {
        return this.lsReceiver.stopReceiving({ ifIdle: false }).then(function () {
            self.lsStatusNotice = self._t('ls.stopped', 'Receiving stopped.');
            return self.renderLocalSend();
        });
    }
    return this._startLocalSendSession();
};

PictureFrameController.prototype.onLocalSendCancel = function () {
    var self = this;
    if (!this.lsReceiver) return Promise.resolve();
    return this.lsReceiver.cancelTransfer().then(function () {
        self.lsStatusNotice = self._t('ls.cancelled', 'Transfer cancelled.');
        return self.renderLocalSend();
    }).catch(function () {});
};

PictureFrameController.prototype._handleLsStateChange = function (st) {
    if (st && st.pendingIncoming && st.pendingIncoming.transferId) {
        if (this.lsLastPromptedId !== st.pendingIncoming.transferId) {
            this.lsLastPromptedId = st.pendingIncoming.transferId;
            this.openIncomingPopup();
        }
    } else if (this.lsPopupOpen) {
        this.lsPopupOpen = false;
        this.ui.close('INCOMING_POPUP');
    }
    if (this.ui.isVisible('LOCALSEND_RECEIVE')) {
        this.renderLocalSend();
    }
};

PictureFrameController.prototype.openIncomingPopup = function () {
    var pend = this.lsState && this.lsState.pendingIncoming;
    if (!pend) return Promise.resolve();
    this.lsPopupOpen = true;
    var lang = this.getActiveLanguage();
    var sender = pend.senderAlias || i18n.tr(lang, 'ls.nearbyDevice', 'Nearby device');
    var cnt = Number(pend.fileCount) || 1;
    var sizeStr = pend.totalSize ? (' (' + formatBytes(pend.totalSize) + ')') : '';
    var body = cnt === 1
        ? i18n.tr(lang, 'ls.incomingBodyOne', '{0} wants to send 1 photo{1} to Picture Frame.', sender, sizeStr)
        : i18n.tr(lang, 'ls.incomingBodyMany', '{0} wants to send {1} photos{2} to Picture Frame.', sender, cnt, sizeStr);
    var self = this;
    return Promise.all([
        this.ui.text('LS_POP_TITLE', i18n.tr(lang, 'ls.incomingTitle', 'Incoming Photos')),
        this.ui.text('LS_POP_BODY', body)
    ]).then(function () {
        return self.ui.open('INCOMING_POPUP');
    });
};

PictureFrameController.prototype.onRespondIncoming = function (accept) {
    var pend = this.lsState && this.lsState.pendingIncoming;
    this.lsPopupOpen = false;
    var self = this;
    var p = (this.lsReceiver && pend && pend.transferId)
        ? this.lsReceiver.respondIncoming(pend.transferId, accept).catch(function (err) {
            self.lsStatusNotice = lsBridge.friendlyReceiveError(err, self.getActiveLanguage());
        })
        : Promise.resolve();
    return p.then(function () {
        return self.ui.close('INCOMING_POPUP');
    }).then(function () {
        return self.renderLocalSend();
    });
};

PictureFrameController.prototype._handleLsTransferDone = function (ev) {
    if (!ev) return Promise.resolve();
    if (!ev.ok) {
        this.lsStatusNotice = lsBridge.friendlyReceiveError({ message: ev.error || 'Transfer failed' }, this.getActiveLanguage());
        return this.renderLocalSend();
    }
    var files = (Array.isArray(ev.files) ? ev.files : []).filter(function (f) { return f && f.path; });
    if (!files.length) return this.renderLocalSend();

    var self = this;
    this._lsImportQueue = this._lsImportQueue.then(function () {
        self._lsImporting = true;
        var added = 0;
        var skipped = 0;
        var lastErr = '';
        var total = files.length;

        self.lsStatusNotice = total === 1
            ? self._t('ls.procOne', 'Processing received photo...')
            : self._t('ls.procMany', 'Processing {0} received photos...', total);
        self.renderLocalSend();

        function processNext(idx) {
            if (idx >= total) return Promise.resolve();
            var f = files[idx];
            if (total > 1) {
                self.lsStatusNotice = self._t('ls.procStep', 'Processing photo {0} of {1}...', idx + 1, total);
                self.renderLocalSend();
            }
            return self.album.importFromFileAsync(f.path, {
                source: 'localsend',
                displayName: f.fileName || path.basename(f.path),
                deleteSource: true
            }).then(function () {
                added++;
            }, function (err) {
                skipped++;
                lastErr = friendlyImportError(err, self.getActiveLanguage());
                try { fs.unlinkSync(f.path); } catch (e) {}
                self.log.warn('LocalSend photo import skipped ' + (f.fileName || '') + ': ' + err);
            }).then(function () {
                return processNext(idx + 1);
            });
        }

        return processNext(0).then(function () {
            self._lsImporting = false;
            if (added > 0) {
                var addedMsg = added === 1
                    ? self._t('ls.addedOne', 'Added 1 photo to Picture Frame.')
                    : self._t('ls.addedMany', 'Added {0} photos to Picture Frame.', added);
                self.lsStatusNotice = addedMsg + (skipped > 0 ? self._t('ls.addedSkipped', ' {0} skipped.', skipped) : '');
            } else if (skipped > 0) {
                self.lsStatusNotice = lastErr || self._t('ls.unsupportedFiles', 'Received files were not supported photo formats (use JPG, PNG, or BMP).');
            }

            return Promise.all([
                self.renderPhotos(),
                self.renderHome(),
                self.renderLocalSend()
            ]).then(function () {
                if (added > 0 && self.ui.isVisible('LOCALSEND_RECEIVE')) {
                    return self.showNotice(self._t('ls.receivedTitle', 'Photos Received'), self.lsStatusNotice);
                }
            });
        }, function (err) {
            self._lsImporting = false;
            self.log.warn('LocalSend import queue error: ' + err);
            self.lsStatusNotice = self._t('ls.importErr', 'Could not import the received photo.');
            return self.renderLocalSend();
        });
    });
    return this._lsImportQueue;
};

PictureFrameController.prototype.renderLocalSend = function () {
    var lang = this.getActiveLanguage();
    var probe = this.lsProbe;
    if (!probe || probe.status !== 'ready') {
        var formatted = lsBridge.formatProbeNotice(probe, lang);
        var title = (lang === 'en' && probe && probe.title) ? probe.title : formatted.title;
        var msg = (lang === 'en' && probe && probe.message) ? probe.message : formatted.message;
        return Promise.all([
            this.ui.text('LS_HDR', title),
            this.ui.text('LS_STATUS', msg),
            this.ui.text('LS_HINT', i18n.tr(lang, 'ls.hintUsbFallback', 'You can still add photos anytime using a USB drive.')),
            this.ui.visible('BTN_LS_TOGGLE', false),
            this.ui.visible('BTN_LS_INCOMING', false),
            this.ui.visible('BTN_LS_CANCEL', false),
            this.ui.visible('BTN_LS_RECHECK', true),
            this.ui.visible('BTN_LS_DONE', true)
        ]);
    }

    var st = this.lsState || {};
    var receiving = Boolean(st.receiving);
    var activeTr = st.activeTransfer || null;
    var pending = st.pendingIncoming || null;
    var alias = st.alias || 'BMW';

    var statusLine;
    var hintLine;
    if (this._lsImporting) {
        statusLine = this.lsStatusNotice || i18n.tr(lang, 'ls.procOne', 'Processing received photo...');
        hintLine = i18n.tr(lang, 'ls.procHint', 'Preparing photo for your display...');
    } else if (activeTr && activeTr.direction === 'in') {
        var pct = Number(activeTr.percent) || 0;
        var done = Number(activeTr.filesDone) || 0;
        var total = Number(activeTr.filesTotal) || 1;
        statusLine = i18n.tr(lang, 'ls.receivingStatus', 'Receiving photos... {0} / {1} ({2}%)', done, total, pct);
        hintLine = i18n.tr(lang, 'ls.receivingHint', 'Keep your phone near the car until the transfer completes.');
    } else if (receiving) {
        var rem = formatCountdown(st.remainingSec || 0);
        statusLine = i18n.tr(lang, 'ls.readyStatus', 'Ready to receive as "{0}" ({1} remaining)', alias, rem);
        hintLine = this.lsStatusNotice ||
            i18n.tr(lang, 'ls.readyHint', 'Open LocalSend on your phone or computer on the same Wi-Fi (or Wireless CarPlay), select "{0}", and send JPG, PNG, or BMP photos.', alias);
    } else {
        statusLine = this.lsStatusNotice || i18n.tr(lang, 'ls.pausedStatus', 'Receiving is paused.');
        hintLine = i18n.tr(lang, 'ls.pausedHint', 'Tap Start Receiving to make this car visible to LocalSend on your phone or computer.');
    }

    return Promise.all([
        this.ui.text('LS_HDR', i18n.tr(lang, 'ls.hdr', 'Receive Photos')),
        this.ui.text('LS_STATUS', statusLine),
        this.ui.text('LS_HINT', hintLine),
        this.ui.visible('BTN_LS_TOGGLE', true),
        this.ui.cells('BTN_LS_TOGGLE', 0, {
            Text1stRow: receiving
                ? i18n.tr(lang, 'ls.btnStop', 'Stop Receiving')
                : i18n.tr(lang, 'ls.btnStart', 'Start Receiving'),
            Text2ndRow: receiving
                ? i18n.tr(lang, 'ls.btnStopSub', 'Turn off wireless receiving')
                : i18n.tr(lang, 'ls.btnStartSub', 'Listen for photos for 5 minutes')
        }),
        this.ui.visible('BTN_LS_INCOMING', Boolean(pending)),
        this.ui.visible('BTN_LS_CANCEL', Boolean(activeTr && activeTr.direction === 'in')),
        this.ui.visible('BTN_LS_RECHECK', false),
        this.ui.visible('BTN_LS_DONE', true)
    ]);
};

PictureFrameController.prototype._startLsTick = function () {
    if (this._lsTick) return;
    var self = this;
    this._lsTick = setInterval(function () {
        if (!self.ui.isVisible('LOCALSEND_RECEIVE')) {
            self._stopLsTick();
            return;
        }
        if (self.lsState && self.lsState.receiving && self.lsState.remainingSec > 0) {
            self.lsState.remainingSec = Math.max(0, self.lsState.remainingSec - 1);
            self.renderLocalSend();
        }
    }, 1000);
    if (this._lsTick.unref) this._lsTick.unref();
};

PictureFrameController.prototype._stopLsTick = function () {
    if (this._lsTick) {
        clearInterval(this._lsTick);
        this._lsTick = null;
    }
};

/* ---------------- Reusable Modal Popups ---------------- */

PictureFrameController.prototype.showNotice = function (title, body) {
    var self = this;
    return Promise.all([
        this.ui.text('NTC_TITLE', title || this._t('notice.defaultTitle', 'Notice')),
        this.ui.text('NTC_BODY', body || '')
    ]).then(function () {
        return self.ui.open('NOTICE_POPUP');
    });
};

PictureFrameController.prototype.openConfirm = function (title, body, yesLabel, onYes) {
    this._confirmAction = onYes;
    var self = this;
    return Promise.all([
        this.ui.text('CNF_TITLE', title || this._t('confirm.defaultTitle', 'Confirm')),
        this.ui.text('CNF_BODY', body || ''),
        this.ui.text('BTN_CNF_YES', yesLabel || this._t('confirm.defaultYes', 'Confirm'))
    ]).then(function () {
        return self.ui.open('CONFIRM_POPUP');
    });
};

PictureFrameController.prototype.onConfirmYes = function () {
    var fn = this._confirmAction;
    this._confirmAction = null;
    var self = this;
    return this.ui.close('CONFIRM_POPUP').then(function () {
        if (typeof fn === 'function') return fn();
    });
};

/* ---------------- RHMI Preview / Graphic Resource Staging ---------------- */

PictureFrameController.prototype._cleanupTempDir = function () {
    try {
        if (fs.existsSync(this._tmpStageDir)) {
            fs.readdirSync(this._tmpStageDir).forEach(function (f) {
                try { fs.unlinkSync(path.join(this._tmpStageDir, f)); } catch (e) {}
            }, this);
        }
    } catch (e) {}
};

PictureFrameController.prototype._cleanupInboxDir = function () {
    try {
        var inboxDir = path.join(this.dataDir, lsBridge.RECEIVE_SUBDIR);
        if (fs.existsSync(inboxDir)) {
            fs.readdirSync(inboxDir).forEach(function (f) {
                try { fs.unlinkSync(path.join(inboxDir, f)); } catch (e) {}
            });
        }
    } catch (e) {}
};

PictureFrameController.prototype._stageBytes = function (fileName, buf, preferRam) {
    var useRam = preferRam !== undefined ? preferRam : this._stageUseRam;
    if (useRam) {
        try {
            try { fs.mkdirSync(this._tmpStageDir, 493); } catch (e) { if (e.code !== 'EEXIST') throw e; } // 0o755
            try { fs.chmodSync(this._tmpStageDir, 493); } catch (e) {}
            var ramPath = path.join(this._tmpStageDir, 'pf_' + this._runTag + '_' + fileName);
            fs.writeFileSync(ramPath, buf);
            try { fs.chmodSync(ramPath, 420); } catch (e) {} // 0o644
            return ramPath;
        } catch (e) {
            this._stageUseRam = false;
        }
    }
    try {
        try { fs.mkdirSync(this._rhmiResDir, 493); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        var resPath = path.join(this._rhmiResDir, 'dyn_pf_' + this._runTag + '_' + fileName);
        fs.writeFileSync(resPath, buf);
        try { fs.chmodSync(resPath, 420); } catch (e) {}
        return resPath;
    } catch (e) {
        return '';
    }
};

PictureFrameController.prototype._setGraphicPng = function (compName, cellName, pngBuf) {
    var comp = this.ui.comp(compName);
    if (!comp || typeof comp.setValue !== 'function') return Promise.resolve();
    var rhmi = this.ui.rhmi;
    var rb = rhmi && typeof rhmi.getResourceBundle === 'function' ? rhmi.getResourceBundle() : null;
    if (!rb || typeof rb.createResourceHandles !== 'function') return Promise.resolve();

    var st = this._stagedHandles[compName] || (this._stagedHandles[compName] = { n: 0, live: [] });
    var slotName = compName.toLowerCase() + '_' + (st.n++ % 4) + '_' + (++this._stageSeq) + '.png';
    var self = this;

    function push(preferRam) {
        var staged = self._stageBytes(slotName, pngBuf, preferRam);
        if (!staged) return Promise.resolve();
        var uri = cellName === 'Illustration' ? ('file://' + staged) : staged;
        return Promise.resolve(rb.createResourceHandles([uri])).then(function (created) {
            var handle = typeof rb.getResourceHandle === 'function' ? rb.getResourceHandle(uri) : null;
            if (!handle && Array.isArray(created) && created.length > 0) handle = created[0];
            if (!handle) handle = uri;
            return Promise.resolve(comp.setValue(0, cellName, handle, 'Asset')).then(function () {
                if (cellName === 'Illustration') {
                    return comp.setValue(0, 'eParam_Visible', true, 'Bool');
                }
            }).then(function () {
                st.live.push({ uri: uri, path: staged });
                while (st.live.length > 2) {
                    var old = st.live.shift();
                    if (typeof rb.destroyResourceHandles === 'function') {
                        Promise.resolve(rb.destroyResourceHandles([old.uri])).catch(function () {});
                    }
                    try { fs.unlinkSync(old.path); } catch (e) {}
                }
            });
        }).catch(function (err) {
            if (preferRam) {
                self._stageUseRam = false;
                return push(false);
            }
            self.log.warn('graphic update failed (' + compName + '): ' + (err && err.message ? err.message : err));
        });
    }

    return push(this._stageUseRam);
};

PictureFrameController.prototype._setPreviewFromFile = function (compName, filePath) {
    if (!filePath || !fs.existsSync(filePath)) {
        return this._clearPreview(compName);
    }
    try {
        var pngBuf = fs.readFileSync(filePath);
        return this._setGraphicPng(compName, 'Illustration', pngBuf);
    } catch (e) {
        return this._clearPreview(compName);
    }
};

PictureFrameController.prototype._clearPreview = function (compName) {
    var comp = this.ui.comp(compName);
    if (!comp || typeof comp.setValue !== 'function') return Promise.resolve();
    return Promise.resolve(comp.setValue(0, 'eParam_Visible', false, 'Bool')).catch(function () {});
};

/* ---------------- Vehicle Sleep & Shutdown ---------------- */

PictureFrameController.prototype.onVehicleSleep = function () {
    this._editorOpening = false;
    this._editorSession = null;
    this._leaveEditorScreen();
    this._leaveFrameScreen();
    if (this.renderer) this.renderer.hide();
    if (this.lsReceiver) {
        this.lsReceiver.stopReceiving({ ifIdle: false });
        this.lsReceiver.close();
    }
    this._stopLsTick();
};

PictureFrameController.prototype.shutdown = function () {
    this.onVehicleSleep();
    if (this.renderer) {
        this.renderer.close();
    }
    this._cleanupTempDir();
    this._cleanupInboxDir();
};

module.exports = {
    PictureFrameController: PictureFrameController,
    PAGE_SIZE: PAGE_SIZE,
    formatBytes: formatBytes,
    formatCountdown: formatCountdown
};
