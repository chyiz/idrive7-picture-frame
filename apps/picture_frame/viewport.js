'use strict';
/**
 * viewport.js - Resolution-independent photo framing, zoom, pan, and pinch math.
 *
 * A photo's saved viewpoint is stored as { zoom, cx, cy }:
 *   - zoom: multiplier relative to coverScale (1.0 = Fill Screen edge-to-edge,
 *           fitZoom = containScale / coverScale <= 1.0 = Fit Whole Photo,
 *           up to MAX_ZOOM = 4.0).
 *   - cx, cy: normalized photo coordinates [0..1] placed at the center of the viewport.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */

var i18n = require('./i18n');

var DEFAULT_VP_W = 1920;
var DEFAULT_VP_H = 720;
var MAX_ZOOM = 4.0;
var MIN_ZOOM_FLOOR = 0.05;

function clamp(v, lo, hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

function safeDim(v, fallback) {
    var n = Number(v);
    return (isFinite(n) && n > 0) ? n : fallback;
}

function getCoverScale(imgW, imgH, vpW, vpH) {
    var iw = safeDim(imgW, 1);
    var ih = safeDim(imgH, 1);
    var vw = safeDim(vpW, DEFAULT_VP_W);
    var vh = safeDim(vpH, DEFAULT_VP_H);
    return Math.max(vw / iw, vh / ih);
}

function getContainScale(imgW, imgH, vpW, vpH) {
    var iw = safeDim(imgW, 1);
    var ih = safeDim(imgH, 1);
    var vw = safeDim(vpW, DEFAULT_VP_W);
    var vh = safeDim(vpH, DEFAULT_VP_H);
    return Math.min(vw / iw, vh / ih);
}

function getFitZoom(imgW, imgH, vpW, vpH) {
    var cover = getCoverScale(imgW, imgH, vpW, vpH);
    var contain = getContainScale(imgW, imgH, vpW, vpH);
    if (!(cover > 0)) return 1.0;
    return clamp(contain / cover, MIN_ZOOM_FLOOR, 1.0);
}

function normalizeView(view, imgW, imgH, vpW, vpH) {
    var iw = safeDim(imgW, 1);
    var ih = safeDim(imgH, 1);
    var vw = safeDim(vpW, DEFAULT_VP_W);
    var vh = safeDim(vpH, DEFAULT_VP_H);
    var cover = getCoverScale(iw, ih, vw, vh);
    var fitZoom = getFitZoom(iw, ih, vw, vh);

    var rawZoom = (view && isFinite(Number(view.zoom))) ? Number(view.zoom) : 1.0;
    var zoom = clamp(rawZoom, fitZoom, MAX_ZOOM);

    var drawW = iw * cover * zoom;
    var drawH = ih * cover * zoom;

    var rawCx = (view && isFinite(Number(view.cx))) ? Number(view.cx) : 0.5;
    var rawCy = (view && isFinite(Number(view.cy))) ? Number(view.cy) : 0.5;

    var cx;
    if (drawW <= vw + 0.5) {
        cx = 0.5;
    } else {
        var halfX = (vw * 0.5) / drawW;
        cx = clamp(rawCx, halfX, 1.0 - halfX);
    }

    var cy;
    if (drawH <= vh + 0.5) {
        cy = 0.5;
    } else {
        var halfY = (vh * 0.5) / drawH;
        cy = clamp(rawCy, halfY, 1.0 - halfY);
    }

    return {
        zoom: Math.round(zoom * 10000) / 10000,
        cx: Math.round(cx * 100000) / 100000,
        cy: Math.round(cy * 100000) / 100000
    };
}

function computeDrawRect(view, imgW, imgH, vpW, vpH) {
    var iw = safeDim(imgW, 1);
    var ih = safeDim(imgH, 1);
    var vw = safeDim(vpW, DEFAULT_VP_W);
    var vh = safeDim(vpH, DEFAULT_VP_H);
    var cover = getCoverScale(iw, ih, vw, vh);
    var fitZoom = getFitZoom(iw, ih, vw, vh);
    var norm = normalizeView(view, iw, ih, vw, vh);

    var w = iw * cover * norm.zoom;
    var h = ih * cover * norm.zoom;
    var x = vw * 0.5 - norm.cx * w;
    var y = vh * 0.5 - norm.cy * h;

    return {
        x: x,
        y: y,
        w: w,
        h: h,
        zoom: norm.zoom,
        cx: norm.cx,
        cy: norm.cy,
        fitZoom: fitZoom,
        isFit: Math.abs(norm.zoom - fitZoom) < 0.015,
        isCover: Math.abs(norm.zoom - 1.0) < 0.015
    };
}

/**
 * Pans the image by (dxPx, dyPx) in viewport screen pixels (dragging right moves image right).
 */
function applyPanDelta(view, dxPx, dyPx, imgW, imgH, vpW, vpH) {
    var rect = computeDrawRect(view, imgW, imgH, vpW, vpH);
    var dx = isFinite(Number(dxPx)) ? Number(dxPx) : 0;
    var dy = isFinite(Number(dyPx)) ? Number(dyPx) : 0;
    var nextCx = rect.w > 0 ? (rect.cx - dx / rect.w) : rect.cx;
    var nextCy = rect.h > 0 ? (rect.cy - dy / rect.h) : rect.cy;
    return normalizeView({ zoom: rect.zoom, cx: nextCx, cy: nextCy }, imgW, imgH, vpW, vpH);
}

/**
 * Applies zoom factor around a viewport anchor point (anchorX, anchorY) plus optional
 * simultaneous translation (panDx, panDy) - ideal for two-finger pinch + drag and
 * centered knob/button zooming.
 */
function applyZoomAtPoint(view, zoomFactor, anchorX, anchorY, panDx, panDy, imgW, imgH, vpW, vpH) {
    var iw = safeDim(imgW, 1);
    var ih = safeDim(imgH, 1);
    var vw = safeDim(vpW, DEFAULT_VP_W);
    var vh = safeDim(vpH, DEFAULT_VP_H);
    var cover = getCoverScale(iw, ih, vw, vh);
    var fitZoom = getFitZoom(iw, ih, vw, vh);

    var before = computeDrawRect(view, iw, ih, vw, vh);
    var ax = isFinite(Number(anchorX)) ? Number(anchorX) : (vw * 0.5);
    var ay = isFinite(Number(anchorY)) ? Number(anchorY) : (vh * 0.5);
    var pdx = isFinite(Number(panDx)) ? Number(panDx) : 0;
    var pdy = isFinite(Number(panDy)) ? Number(panDy) : 0;
    var factor = (isFinite(Number(zoomFactor)) && Number(zoomFactor) > 0) ? Number(zoomFactor) : 1.0;

    // Image normalized coordinate currently under anchor (ax, ay)
    var imgU = before.w > 0 ? (ax - before.x) / before.w : 0.5;
    var imgV = before.h > 0 ? (ay - before.y) / before.h : 0.5;

    var nextZoom = clamp(before.zoom * factor, fitZoom, MAX_ZOOM);
    var nextW = iw * cover * nextZoom;
    var nextH = ih * cover * nextZoom;

    var targetAx = ax + pdx;
    var targetAy = ay + pdy;
    var nextCx = nextW > 0 ? (imgU - (targetAx - vw * 0.5) / nextW) : 0.5;
    var nextCy = nextH > 0 ? (imgV - (targetAy - vh * 0.5) / nextH) : 0.5;

    return normalizeView({ zoom: nextZoom, cx: nextCx, cy: nextCy }, iw, ih, vw, vh);
}

function makeFillView(imgW, imgH, vpW, vpH) {
    return normalizeView({ zoom: 1.0, cx: 0.5, cy: 0.5 }, imgW, imgH, vpW, vpH);
}

function makeFitView(imgW, imgH, vpW, vpH) {
    var fz = getFitZoom(imgW, imgH, vpW, vpH);
    return normalizeView({ zoom: fz, cx: 0.5, cy: 0.5 }, imgW, imgH, vpW, vpH);
}

function describeView(view, imgW, imgH, vpW, vpH, lang) {
    var rect = computeDrawRect(view, imgW, imgH, vpW, vpH);
    var pct = Math.round(rect.zoom * 100);
    if (rect.isFit && rect.fitZoom < 0.98) {
        return i18n.tr(lang, 'view.fitWhole', 'Fit Whole Photo');
    }
    var centered = (Math.abs(rect.cx - 0.5) < 0.03 && Math.abs(rect.cy - 0.5) < 0.03);
    var pos = centered
        ? i18n.tr(lang, 'view.centered', 'Centered')
        : i18n.tr(lang, 'view.customPos', 'Custom Position');
    if (rect.isCover) {
        return i18n.tr(lang, 'view.fillWithPos', 'Fill Screen · {0}', pos);
    }
    return i18n.tr(lang, 'view.zoomWithPos', 'Zoom {0}% · {1}', pct, pos);
}

module.exports = {
    DEFAULT_VP_W: DEFAULT_VP_W,
    DEFAULT_VP_H: DEFAULT_VP_H,
    MAX_ZOOM: MAX_ZOOM,
    clamp: clamp,
    getCoverScale: getCoverScale,
    getContainScale: getContainScale,
    getFitZoom: getFitZoom,
    normalizeView: normalizeView,
    computeDrawRect: computeDrawRect,
    applyPanDelta: applyPanDelta,
    applyZoomAtPoint: applyZoomAtPoint,
    makeFillView: makeFillView,
    makeFitView: makeFitView,
    describeView: describeView
};
