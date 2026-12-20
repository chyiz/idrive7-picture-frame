'use strict';
/**
 * album_store.js - Private on-car photo library, atomic album metadata, cropped thumbnails,
 * and decoded RGBA LRU cache for Picture Frame.
 *
 * Storage layout inside <dataDir>:
 *   - album.json        Atomic manifest (setupComplete + ordered photos[] with per-photo view)
 *   - photos/<id>.<ext> Stored photo files owned by this app
 *   - thumbs/<id>.png   Cropped 8:3 (520x195) preview thumbnails matching each photo's saved view
 *
 * Strict Node 8.16.2 (ES2017): no fs.mkdirSync(..., { recursive: true }), no optional chaining,
 * no ??, no object spread.
 */

var fs = require('fs');
var path = require('path');
var codec = require('./image_codec');
var viewport = require('./viewport');

var THUMB_W = 520;
var THUMB_H = 195; // Exact 1920:720 (8:3) BMW iDrive 7 wide display ratio
var MAX_STORAGE_BYTES = 85 * 1024 * 1024;
var MAX_KEEP_ORIGINAL_BYTES = 2 * 1024 * 1024;
var MAX_PHOTOS = 200;
var DECODE_CACHE_MAX = 2;

function mkdirpSync(dir) {
    var target = path.resolve(dir);
    var missing = [];
    var cur = target;
    while (!fs.existsSync(cur)) {
        missing.push(cur);
        var parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    for (var i = missing.length - 1; i >= 0; i--) {
        try {
            fs.mkdirSync(missing[i], 488); // 0o750
        } catch (err) {
            if (!err || err.code !== 'EEXIST') throw err;
        }
    }
}

function writeAtomicSync(filePath, content) {
    var tmp = filePath + '.' + process.pid + '.' + Date.now() + '.tmp';
    try {
        fs.writeFileSync(tmp, content);
        fs.renameSync(tmp, filePath);
    } catch (err) {
        try { fs.unlinkSync(tmp); } catch (e) {}
        throw err;
    }
}

function copyFileAtomicSync(srcPath, dstPath) {
    var part = dstPath + '.' + process.pid + '.part';
    var srcFd = -1;
    var dstFd = -1;
    try {
        srcFd = fs.openSync(srcPath, 'r');
        dstFd = fs.openSync(part, 'w', 416); // 0o640
        var buf = Buffer.allocUnsafe(65536);
        while (true) {
            var n = fs.readSync(srcFd, buf, 0, buf.length, null);
            if (!n) break;
            var off = 0;
            while (off < n) {
                off += fs.writeSync(dstFd, buf, off, n - off);
            }
        }
        fs.fsyncSync(dstFd);
        fs.closeSync(dstFd);
        dstFd = -1;
        fs.closeSync(srcFd);
        srcFd = -1;
        fs.renameSync(part, dstPath);
    } catch (err) {
        if (dstFd >= 0) { try { fs.closeSync(dstFd); } catch (e) {} }
        if (srcFd >= 0) { try { fs.closeSync(srcFd); } catch (e) {} }
        try { fs.unlinkSync(part); } catch (e) {}
        throw err;
    }
}

function sanitizeDisplayName(name) {
    var base = path.basename(String(name || 'Photo')).replace(/[\r\n\t\0]/g, ' ').trim();
    if (!base) base = 'Photo';
    if (base.length > 64) base = base.slice(0, 64);
    return base;
}

function makePhotoId(seq) {
    return 'p_' + Date.now().toString(36) + '_' + String(seq) + '_' + Math.floor(Math.random() * 46656).toString(36);
}

function AlbumStore(opts) {
    opts = opts || {};
    this.dataDir = path.resolve(opts.dataDir || process.cwd());
    this.photosDir = path.join(this.dataDir, 'photos');
    this.thumbsDir = path.join(this.dataDir, 'thumbs');
    this.manifestPath = path.join(this.dataDir, 'album.json');
    this.maxStorageBytes = opts.maxStorageBytes || MAX_STORAGE_BYTES;
    this.maxPhotos = opts.maxPhotos || MAX_PHOTOS;
    this.log = opts.log || { info: function () {}, warn: function () {}, error: function () {} };

    this._seq = 0;
    this._state = {
        version: 1,
        setupComplete: false,
        photos: []
    };
    this._decodeCache = []; // LRU array: [{ id, img }]
    this.load();
}

AlbumStore.prototype._ensureDirs = function () {
    mkdirpSync(this.dataDir);
    mkdirpSync(this.photosDir);
    mkdirpSync(this.thumbsDir);
};

AlbumStore.prototype.load = function () {
    this._state = { version: 1, setupComplete: false, photos: [] };
    try {
        if (!fs.existsSync(this.manifestPath)) return;
        var parsed = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8'));
        if (!parsed || typeof parsed !== 'object') return;
        var rawPhotos = Array.isArray(parsed.photos) ? parsed.photos : [];
        var valid = [];
        for (var i = 0; i < rawPhotos.length; i++) {
            var p = rawPhotos[i];
            if (!p || typeof p.id !== 'string' || typeof p.file !== 'string') continue;
            var full = path.join(this.photosDir, path.basename(p.file));
            if (!fs.existsSync(full)) continue;
            var w = Number(p.width) || 1920;
            var h = Number(p.height) || 1080;
            valid.push({
                id: p.id,
                name: sanitizeDisplayName(p.name || p.file),
                file: path.basename(p.file),
                thumb: p.thumb ? path.basename(p.thumb) : (p.id + '.png'),
                source: p.source === 'localsend' ? 'localsend' : 'usb',
                addedAt: Number(p.addedAt) || Date.now(),
                enabled: p.enabled !== false,
                width: w,
                height: h,
                origWidth: Number(p.origWidth) || w,
                origHeight: Number(p.origHeight) || h,
                fileBytes: Number(p.fileBytes) || 0,
                view: viewport.normalizeView(p.view, w, h, viewport.DEFAULT_VP_W, viewport.DEFAULT_VP_H),
                thumbRev: Number(p.thumbRev) || 1
            });
        }
        this._state.photos = valid;
        this._state.setupComplete = Boolean(parsed.setupComplete) && this.listEnabledPhotos().length > 0;
    } catch (err) {
        this.log.warn('album load warning: ' + (err && err.message ? err.message : String(err)));
    }
};

AlbumStore.prototype.save = function () {
    this._ensureDirs();
    writeAtomicSync(this.manifestPath, JSON.stringify(this._state, null, 2) + '\n');
};

AlbumStore.prototype.isSetupComplete = function () {
    return Boolean(this._state.setupComplete) && this.listEnabledPhotos().length > 0;
};

AlbumStore.prototype.setSetupComplete = function (complete) {
    var next = Boolean(complete) && this.listEnabledPhotos().length > 0;
    if (this._state.setupComplete !== next) {
        this._state.setupComplete = next;
        this.save();
    }
    return this._state.setupComplete;
};

AlbumStore.prototype.listPhotos = function () {
    return this._state.photos.slice();
};

AlbumStore.prototype.listEnabledPhotos = function () {
    return this._state.photos.filter(function (p) { return p.enabled !== false; });
};

AlbumStore.prototype.getPhoto = function (id) {
    for (var i = 0; i < this._state.photos.length; i++) {
        if (this._state.photos[i].id === id) return this._state.photos[i];
    }
    return null;
};

AlbumStore.prototype.getPhotoIndex = function (id) {
    for (var i = 0; i < this._state.photos.length; i++) {
        if (this._state.photos[i].id === id) return i;
    }
    return -1;
};

AlbumStore.prototype.getPhotoPath = function (photo) {
    if (!photo || !photo.file) return '';
    return path.join(this.photosDir, path.basename(photo.file));
};

AlbumStore.prototype.getThumbPath = function (photo) {
    if (!photo || !photo.thumb) return '';
    return path.join(this.thumbsDir, path.basename(photo.thumb));
};

AlbumStore.prototype.getStats = function () {
    var totalBytes = 0;
    var enabledCount = 0;
    for (var i = 0; i < this._state.photos.length; i++) {
        var p = this._state.photos[i];
        totalBytes += Number(p.fileBytes) || 0;
        if (p.enabled !== false) enabledCount++;
    }
    return {
        totalCount: this._state.photos.length,
        enabledCount: enabledCount,
        totalBytes: totalBytes
    };
};

AlbumStore.prototype._cacheGet = function (id) {
    for (var i = 0; i < this._decodeCache.length; i++) {
        if (this._decodeCache[i].id === id) {
            var entry = this._decodeCache.splice(i, 1)[0];
            this._decodeCache.unshift(entry);
            return entry.img;
        }
    }
    return null;
};

AlbumStore.prototype._cachePut = function (id, img) {
    for (var i = 0; i < this._decodeCache.length; i++) {
        if (this._decodeCache[i].id === id) {
            this._decodeCache.splice(i, 1);
            break;
        }
    }
    this._decodeCache.unshift({ id: id, img: img });
    while (this._decodeCache.length > DECODE_CACHE_MAX) {
        this._decodeCache.pop();
    }
};

AlbumStore.prototype._cacheEvict = function (id) {
    for (var i = 0; i < this._decodeCache.length; i++) {
        if (this._decodeCache[i].id === id) {
            this._decodeCache.splice(i, 1);
            return;
        }
    }
};

AlbumStore.prototype.clearDecodeCache = function () {
    this._decodeCache = [];
};

/**
 * Decodes (or returns cached) oriented RGBA pixels for a stored photo, max side 1920.
 */
AlbumStore.prototype.decodePhoto = function (id, maxSide) {
    var photo = this.getPhoto(id);
    if (!photo) return null;
    if (!maxSide || maxSide === codec.DEFAULT_MAX_SIDE) {
        var cached = this._cacheGet(id);
        if (cached) return cached;
    }
    var full = this.getPhotoPath(photo);
    if (!full || !fs.existsSync(full)) return null;
    var decoded = codec.decodePhotoFile(full, { maxSide: maxSide || codec.DEFAULT_MAX_SIDE });
    if (!decoded) return null;
    if (!maxSide || maxSide === codec.DEFAULT_MAX_SIDE) {
        this._cachePut(id, decoded);
    }
    return decoded;
};

AlbumStore.prototype._writeThumbnail = function (photo, decodedImg) {
    this._ensureDirs();
    var png = codec.renderViewportPng(decodedImg, photo.view, THUMB_W, THUMB_H, { level: 3 });
    var thumbFile = photo.id + '_v' + photo.thumbRev + '.png';
    var oldThumb = photo.thumb ? path.join(this.thumbsDir, path.basename(photo.thumb)) : '';
    var newThumb = path.join(this.thumbsDir, thumbFile);
    writeAtomicSync(newThumb, png);
    if (oldThumb && oldThumb !== newThumb) {
        try { fs.unlinkSync(oldThumb); } catch (e) {}
    }
    photo.thumb = thumbFile;
    return newThumb;
};

AlbumStore.prototype.decodePhotoAsync = function (id, maxSide) {
    var photo = this.getPhoto(id);
    if (!photo) return Promise.resolve(null);
    if (!maxSide || maxSide === codec.DEFAULT_MAX_SIDE) {
        var cached = this._cacheGet(id);
        if (cached) return Promise.resolve(cached);
    }
    var full = this.getPhotoPath(photo);
    if (!full || !fs.existsSync(full)) return Promise.resolve(null);
    var self = this;
    return codec.decodePhotoFileAsync(full, { maxSide: maxSide || codec.DEFAULT_MAX_SIDE }).then(function (decoded) {
        if (!decoded) return null;
        if (!maxSide || maxSide === codec.DEFAULT_MAX_SIDE) {
            self._cachePut(id, decoded);
        }
        return decoded;
    });
};

AlbumStore.prototype._validateImportSource = function (srcPath) {
    if (!srcPath || !fs.existsSync(srcPath)) {
        throw new Error('Photo file could not be read.');
    }
    var st = fs.statSync(srcPath);
    if (!st.isFile() || st.size <= 0) {
        throw new Error('Photo file is empty or unreadable.');
    }
    if (st.size > codec.MAX_FILE_BYTES) {
        throw new Error('Photo is too large to import.');
    }
    if (this._state.photos.length >= this.maxPhotos) {
        throw new Error('Photo limit reached. Remove some photos before adding more.');
    }
    return st;
};

AlbumStore.prototype._commitDecodedImport = function (srcPath, st, decoded, opts) {
    if (!decoded) {
        throw new Error('Unsupported or unreadable photo format.');
    }

    this._ensureDirs();
    this._seq += 1;
    var id = makePhotoId(this._seq);

    // Keep small already-oriented display-sized JPEG/PNG as-is; normalize large/high-res/rotated
    // photos to crisp quality-90 display-sized JPEG so 20+ MB camera photos store in ~300-600 KB
    // and load quickly without exceeding head-unit memory limits.
    var origMax = Math.max(decoded.origW || decoded.w, decoded.origH || decoded.h);
    var keepOriginal = st.size <= MAX_KEEP_ORIGINAL_BYTES &&
        origMax <= codec.DEFAULT_MAX_SIDE &&
        (!decoded.orientation || decoded.orientation === 1) &&
        (decoded.kind === 'jpeg' || decoded.kind === 'png');

    var destFile;
    var destPath;
    var storedBytes;
    var stats = this.getStats();

    if (keepOriginal) {
        if (stats.totalBytes + st.size > this.maxStorageBytes) {
            throw new Error('Not enough storage space left in Picture Frame. Remove some photos first.');
        }
        var ext = decoded.kind === 'png' ? '.png' : '.jpg';
        destFile = id + ext;
        destPath = path.join(this.photosDir, destFile);
        copyFileAtomicSync(srcPath, destPath);
        storedBytes = st.size;
    } else {
        var jpgBuf = codec.encodeJpegRgb(decoded.w, decoded.h, decoded.rgba, 90);
        if (stats.totalBytes + jpgBuf.length > this.maxStorageBytes) {
            throw new Error('Not enough storage space left in Picture Frame. Remove some photos first.');
        }
        destFile = id + '.jpg';
        destPath = path.join(this.photosDir, destFile);
        writeAtomicSync(destPath, jpgBuf);
        storedBytes = jpgBuf.length;
    }

    var defaultView = viewport.makeFillView(decoded.w, decoded.h, viewport.DEFAULT_VP_W, viewport.DEFAULT_VP_H);
    var entry = {
        id: id,
        name: sanitizeDisplayName(opts.displayName || path.basename(srcPath)),
        file: destFile,
        thumb: id + '_v1.png',
        source: opts.source === 'localsend' ? 'localsend' : 'usb',
        addedAt: Date.now(),
        enabled: true,
        width: decoded.w,
        height: decoded.h,
        origWidth: decoded.origW || decoded.w,
        origHeight: decoded.origH || decoded.h,
        fileBytes: storedBytes,
        view: defaultView,
        thumbRev: 1
    };

    try {
        this._writeThumbnail(entry, decoded);
    } catch (e) {
        this.log.warn('thumbnail generation failed for ' + entry.name + ': ' + e);
    }

    this._state.photos.push(entry);
    this._cachePut(id, decoded);
    this.save();

    if (opts.deleteSource) {
        try { fs.unlinkSync(srcPath); } catch (e) {}
    }

    return entry;
};

/**
 * Imports a photo file synchronously from USB or LocalSend inbox into app private storage.
 */
AlbumStore.prototype.importFromFile = function (srcPath, opts) {
    opts = opts || {};
    var st = this._validateImportSource(srcPath);
    var decoded = codec.decodePhotoFile(srcPath, { maxSide: codec.DEFAULT_MAX_SIDE });
    return this._commitDecodedImport(srcPath, st, decoded, opts);
};

/**
 * Imports a photo file asynchronously (streaming decode with event-loop yields) so large 20+ MB
 * camera photos import cleanly without freezing RHMI or exceeding head-unit memory limits.
 */
AlbumStore.prototype.importFromFileAsync = function (srcPath, opts) {
    opts = opts || {};
    var self = this;
    var st;
    try {
        st = this._validateImportSource(srcPath);
    } catch (err) {
        return Promise.reject(err);
    }
    return codec.decodePhotoFileAsync(srcPath, { maxSide: codec.DEFAULT_MAX_SIDE }).then(function (decoded) {
        return self._commitDecodedImport(srcPath, st, decoded, opts);
    });
};

AlbumStore.prototype.setPhotoEnabled = function (id, enabled) {
    var photo = this.getPhoto(id);
    if (!photo) return null;
    photo.enabled = Boolean(enabled);
    if (this.listEnabledPhotos().length === 0) {
        this._state.setupComplete = false;
    }
    this.save();
    return photo;
};

AlbumStore.prototype.setPhotoView = function (id, view) {
    var photo = this.getPhoto(id);
    if (!photo) return null;
    photo.view = viewport.normalizeView(view, photo.width, photo.height, viewport.DEFAULT_VP_W, viewport.DEFAULT_VP_H);
    photo.thumbRev = (Number(photo.thumbRev) || 1) + 1;
    var decoded = this.decodePhoto(id);
    if (decoded) {
        try {
            this._writeThumbnail(photo, decoded);
        } catch (e) {
            this.log.warn('thumbnail refresh failed: ' + e);
        }
    }
    this.save();
    return photo;
};

AlbumStore.prototype.movePhoto = function (id, delta) {
    var idx = this.getPhotoIndex(id);
    if (idx < 0) return -1;
    var target = Math.max(0, Math.min(this._state.photos.length - 1, idx + (delta | 0)));
    if (target === idx) return idx;
    var item = this._state.photos.splice(idx, 1)[0];
    this._state.photos.splice(target, 0, item);
    this.save();
    return target;
};

AlbumStore.prototype.movePhotoToIndex = function (id, targetIndex) {
    var idx = this.getPhotoIndex(id);
    if (idx < 0) return -1;
    var target = Math.max(0, Math.min(this._state.photos.length - 1, targetIndex | 0));
    if (target === idx) return idx;
    var item = this._state.photos.splice(idx, 1)[0];
    this._state.photos.splice(target, 0, item);
    this.save();
    return target;
};

AlbumStore.prototype.movePhotoToFirst = function (id) {
    return this.movePhotoToIndex(id, 0);
};

AlbumStore.prototype.deletePhoto = function (id) {
    var idx = this.getPhotoIndex(id);
    if (idx < 0) return false;
    var photo = this._state.photos.splice(idx, 1)[0];
    this._cacheEvict(id);
    try { fs.unlinkSync(this.getPhotoPath(photo)); } catch (e) {}
    try { fs.unlinkSync(this.getThumbPath(photo)); } catch (e) {}
    if (this.listEnabledPhotos().length === 0) {
        this._state.setupComplete = false;
    }
    this.save();
    return true;
};

AlbumStore.prototype.clearAll = function () {
    var list = this._state.photos.slice();
    this._state.photos = [];
    this._state.setupComplete = false;
    this._decodeCache = [];
    for (var i = 0; i < list.length; i++) {
        try { fs.unlinkSync(this.getPhotoPath(list[i])); } catch (e) {}
        try { fs.unlinkSync(this.getThumbPath(list[i])); } catch (e) {}
    }
    this.save();
};

module.exports = {
    AlbumStore: AlbumStore,
    THUMB_W: THUMB_W,
    THUMB_H: THUMB_H,
    MAX_STORAGE_BYTES: MAX_STORAGE_BYTES,
    mkdirpSync: mkdirpSync,
    writeAtomicSync: writeAtomicSync
};
