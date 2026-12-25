'use strict';
/**
 * slideshow.js - Playback sequencing and cycle timer for Picture Frame.
 *
 * Supports all 3 startup & playback order modes:
 *   - 'ordered'              : Start at photo #1 and cycle in the user's chosen order.
 *   - 'shuffle'              : Start on a random photo and shuffle through the album without
 *                              repeating until every photo has been shown (avoiding boundary repeats).
 *   - 'random_start_ordered' : Start on a random photo, then cycle forward in the user's
 *                              predetermined order.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */

var i18n = require('./i18n');

var ORDER_MODES = ['ordered', 'shuffle', 'random_start_ordered'];
var INTERVAL_CHOICES = [0, 5, 10, 15, 30, 60, 120, 300];

function normalizeOrderMode(mode) {
    return ORDER_MODES.indexOf(mode) >= 0 ? mode : 'ordered';
}

function formatInterval(sec, lang) {
    var s = Number(sec) || 0;
    if (s <= 0) return i18n.tr(lang, 'slideshow.interval.off', 'Off (Manual)');
    if (s < 60) return i18n.tr(lang, 'slideshow.interval.sec', '{0} seconds', s);
    var m = Math.round(s / 60);
    return m === 1
        ? i18n.tr(lang, 'slideshow.interval.minOne', '1 minute')
        : i18n.tr(lang, 'slideshow.interval.minMany', '{0} minutes', m);
}

function formatOrderMode(mode, lang) {
    if (mode === 'shuffle') return i18n.tr(lang, 'slideshow.order.shuffle', 'Random Start & Shuffle');
    if (mode === 'random_start_ordered') return i18n.tr(lang, 'slideshow.order.rstart', 'Random Start, Then Ordered');
    return i18n.tr(lang, 'slideshow.order.ordered', 'Default Order');
}

function shuffleArray(arr, rng) {
    var out = arr.slice();
    for (var i = out.length - 1; i > 0; i--) {
        var j = Math.floor(rng() * (i + 1));
        if (j < 0) j = 0;
        if (j > i) j = i;
        var tmp = out[i];
        out[i] = out[j];
        out[j] = tmp;
    }
    return out;
}

function SlideshowController(opts) {
    opts = opts || {};
    this.rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
    this.orderMode = 'ordered';
    this.photos = []; // active photos in user's predetermined order
    this.sequence = []; // current playback order of photo IDs
    this.cursor = 0;
    this.paused = false;
    this.cycleSec = 15;
    this._timer = null;
    this._onAdvance = null;
}

SlideshowController.prototype._buildSequence = function (startPhotoId, avoidFirstId) {
    var ids = this.photos.map(function (p) { return p.id; });
    if (ids.length === 0) {
        this.sequence = [];
        this.cursor = 0;
        return;
    }

    if (this.orderMode === 'shuffle') {
        var shuffled = shuffleArray(ids, this.rng);
        if (avoidFirstId && shuffled.length > 1 && shuffled[0] === avoidFirstId) {
            var swapIdx = 1 + Math.floor(this.rng() * (shuffled.length - 1));
            var tmp = shuffled[0];
            shuffled[0] = shuffled[swapIdx];
            shuffled[swapIdx] = tmp;
        }
        if (startPhotoId) {
            var pos = shuffled.indexOf(startPhotoId);
            if (pos > 0) {
                shuffled.splice(pos, 1);
                shuffled.unshift(startPhotoId);
            }
        }
        this.sequence = shuffled;
        this.cursor = 0;
        return;
    }

    // 'ordered' or 'random_start_ordered'
    this.sequence = ids;
    if (startPhotoId) {
        var exact = ids.indexOf(startPhotoId);
        if (exact >= 0) {
            this.cursor = exact;
            return;
        }
    }
    if (this.orderMode === 'random_start_ordered' && ids.length > 1) {
        var startIdx = Math.floor(this.rng() * ids.length);
        if (startIdx < 0) startIdx = 0;
        if (startIdx >= ids.length) startIdx = ids.length - 1;
        this.cursor = startIdx;
    } else {
        this.cursor = 0;
    }
};

/**
 * Initializes playback sequence for a fresh launch / boot into Picture Frame Mode.
 */
SlideshowController.prototype.resetForBoot = function (photos, orderMode, opts) {
    opts = opts || {};
    this.photos = Array.isArray(photos) ? photos.slice() : [];
    this.orderMode = normalizeOrderMode(orderMode);
    this.paused = false;
    this._buildSequence(opts.startPhotoId || null, null);
    return this.current();
};

/**
 * Syncs photo list after user edits (reorder/add/remove/enable/disable) while preserving
 * the currently viewed photo if it still exists.
 */
SlideshowController.prototype.syncPhotos = function (photos, orderMode) {
    var cur = this.current();
    var keepId = cur ? cur.id : null;
    this.photos = Array.isArray(photos) ? photos.slice() : [];
    this.orderMode = normalizeOrderMode(orderMode || this.orderMode);
    if (!this.photos.length) {
        this.sequence = [];
        this.cursor = 0;
        return null;
    }
    this._buildSequence(keepId, null);
    return this.current();
};

SlideshowController.prototype._photoById = function (id) {
    for (var i = 0; i < this.photos.length; i++) {
        if (this.photos[i].id === id) return this.photos[i];
    }
    return null;
};

SlideshowController.prototype.current = function () {
    if (!this.sequence.length) return null;
    var idx = ((this.cursor % this.sequence.length) + this.sequence.length) % this.sequence.length;
    return this._photoById(this.sequence[idx]);
};

SlideshowController.prototype.peekNext = function () {
    if (this.sequence.length < 2) return null;
    var nextIdx = (this.cursor + 1) % this.sequence.length;
    return this._photoById(this.sequence[nextIdx]);
};

SlideshowController.prototype.next = function () {
    if (!this.sequence.length) return null;
    if (this.sequence.length === 1) return this.current();
    var prevId = this.sequence[this.cursor];
    this.cursor += 1;
    if (this.cursor >= this.sequence.length) {
        if (this.orderMode === 'shuffle') {
            this._buildSequence(null, prevId);
        } else {
            this.cursor = 0;
        }
    }
    return this.current();
};

SlideshowController.prototype.prev = function () {
    if (!this.sequence.length) return null;
    if (this.sequence.length === 1) return this.current();
    this.cursor = (this.cursor - 1 + this.sequence.length) % this.sequence.length;
    return this.current();
};

SlideshowController.prototype.jumpToId = function (id) {
    var idx = this.sequence.indexOf(id);
    if (idx < 0) return null;
    this.cursor = idx;
    return this.current();
};

SlideshowController.prototype.positionInfo = function () {
    var cur = this.current();
    var albumIdx = -1;
    if (cur) {
        for (var i = 0; i < this.photos.length; i++) {
            if (this.photos[i].id === cur.id) {
                albumIdx = i;
                break;
            }
        }
    }
    return {
        photo: cur,
        index: albumIdx >= 0 ? (albumIdx + 1) : 0,
        sequenceIndex: this.sequence.length ? (this.cursor + 1) : 0,
        total: this.photos.length,
        paused: this.paused
    };
};

SlideshowController.prototype.stopTimer = function () {
    if (this._timer) {
        clearInterval(this._timer);
        this._timer = null;
    }
};

SlideshowController.prototype.startTimer = function (cycleSec, onAdvance) {
    this.stopTimer();
    this.cycleSec = Math.max(0, Number(cycleSec) || 0);
    if (typeof onAdvance === 'function') this._onAdvance = onAdvance;
    if (this.paused || this.cycleSec <= 0 || this.sequence.length <= 1 || !this._onAdvance) {
        return;
    }
    var self = this;
    this._timer = setInterval(function () {
        if (self.paused || self.sequence.length <= 1) return;
        var nextPhoto = self.next();
        if (nextPhoto && self._onAdvance) {
            self._onAdvance(nextPhoto);
        }
    }, this.cycleSec * 1000);
    if (this._timer.unref) this._timer.unref();
};

SlideshowController.prototype.restartTimer = function () {
    if (!this.paused && this.cycleSec > 0 && this._onAdvance) {
        this.startTimer(this.cycleSec, this._onAdvance);
    }
};

SlideshowController.prototype.setPaused = function (paused) {
    this.paused = Boolean(paused);
    if (this.paused) {
        this.stopTimer();
    } else {
        this.restartTimer();
    }
    return this.paused;
};

SlideshowController.prototype.togglePause = function () {
    return this.setPaused(!this.paused);
};

module.exports = {
    ORDER_MODES: ORDER_MODES,
    INTERVAL_CHOICES: INTERVAL_CHOICES,
    normalizeOrderMode: normalizeOrderMode,
    formatInterval: formatInterval,
    formatOrderMode: formatOrderMode,
    SlideshowController: SlideshowController
};
