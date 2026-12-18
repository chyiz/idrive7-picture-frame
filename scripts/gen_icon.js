'use strict';
/**
 * Generates flat, minimalist 2D PNG app icon for Picture Frame (zero dependencies, pure Node zlib):
 *   - apps/picture_frame/icon.png (140x140 transparent canvas with 108x108 curved badge)
 */
var fs = require('fs');
var path = require('path');
var zlib = require('zlib');

function crc32(buf) {
    var c = 0xffffffff;
    for (var i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (var j = 0; j < 8; j++) {
            c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
        }
    }
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    var out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.slice(4, 8 + data.length)), 8 + data.length);
    return out;
}

function encodePNG(w, h, rgba) {
    var raw = Buffer.alloc((w * 4 + 1) * h);
    for (var y = 0; y < h; y++) {
        var rowOff = y * (w * 4 + 1);
        raw[rowOff] = 0;
        rgba.copy(raw, rowOff + 1, y * w * 4, (y + 1) * w * 4);
    }
    var ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        pngChunk('IEND', Buffer.alloc(0))
    ]);
}

function sdRoundedBox(px, py, hx, hy, r) {
    var qx = Math.abs(px) - (hx - r);
    var qy = Math.abs(py) - (hy - r);
    var ox = Math.max(qx, 0);
    var oy = Math.max(qy, 0);
    return Math.sqrt(ox * ox + oy * oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function renderSupersampled(w, h, sampleFn) {
    var buf = Buffer.alloc(w * h * 4);
    var sub = 4;
    var inv = 1 / (sub * sub);
    for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
            var r = 0, g = 0, b = 0, a = 0;
            for (var sy = 0; sy < sub; sy++) {
                for (var sx = 0; sx < sub; sx++) {
                    var c = sampleFn(x + (sx + 0.5) / sub, y + (sy + 0.5) / sub);
                    r += c[0] * c[3];
                    g += c[1] * c[3];
                    b += c[2] * c[3];
                    a += c[3];
                }
            }
            var outA = a * inv;
            var idx = (y * w + x) * 4;
            if (outA > 0.001) {
                buf[idx] = Math.round(r / a);
                buf[idx + 1] = Math.round(g / a);
                buf[idx + 2] = Math.round(b / a);
                buf[idx + 3] = Math.round(outA * 255);
            }
        }
    }
    return encodePNG(w, h, buf);
}

/**
 * 140x140 app icon (108x108 curved badge): sleek widescreen digital picture frame
 * with crisp silver-white bezel, sky-to-horizon interior, mountain silhouettes, and sun.
 */
function generateAppIcon() {
    var W = 140, H = 140;
    var clear = [0, 0, 0, 0];
    var bg = [18, 26, 38, 1];
    var border = [56, 82, 114, 1];
    var frameOuter = [232, 240, 248, 1];
    var skyTop = [24, 52, 86, 1];
    var skyBot = [46, 108, 162, 1];
    var mtnBack = [34, 68, 108, 1];
    var mtnFront = [56, 189, 248, 1];
    var sunCol = [251, 191, 36, 1];

    return renderSupersampled(W, H, function (x, y) {
        var cx = x - 70;
        var cy = y - 70;

        var badgeD = sdRoundedBox(cx, cy, 54, 54, 26);
        if (badgeD > 0) return clear;
        if (badgeD > -2.4) return border;

        // Widescreen frame outer body (78x54)
        var frameD = sdRoundedBox(cx, cy, 39, 27, 8);
        var innerD = sdRoundedBox(cx, cy, 32, 20, 4);

        if (innerD <= 0) {
            // Inside photo canvas: cx in [-32..32], cy in [-20..20]
            // Sun in upper right
            var sdx = cx - 15;
            var sdy = cy + 7.5;
            if (sdx * sdx + sdy * sdy <= 32) {
                return sunCol;
            }
            // Foreground left mountain peak at (-10, -4)
            var m1y = -4 + Math.abs(cx + 10) * 0.92;
            // Background right mountain peak at (11, 0)
            var m2y = 0 + Math.abs(cx - 11) * 0.85;
            if (cy >= m1y) return mtnFront;
            if (cy >= m2y) return mtnBack;
            // Sky gradient
            var t = Math.max(0, Math.min(1, (cy + 20) / 40));
            return [
                Math.round(skyTop[0] + (skyBot[0] - skyTop[0]) * t),
                Math.round(skyTop[1] + (skyBot[1] - skyTop[1]) * t),
                Math.round(skyTop[2] + (skyBot[2] - skyTop[2]) * t),
                1
            ];
        }

        if (frameD <= 0) return frameOuter;

        // Subtle stand shadow accent below frame
        var standD = sdRoundedBox(cx, cy - 33, 14, 2, 1.5);
        if (standD <= 0) return [126, 152, 184, 1];

        return bg;
    });
}

function main() {
    var appDir = path.resolve(__dirname, '..', 'apps', 'picture_frame');
    fs.mkdirSync(appDir, { recursive: true });
    var outPath = path.join(appDir, 'icon.png');
    var png = generateAppIcon();
    fs.writeFileSync(outPath, png);
    console.log('Generated ' + outPath + ' (' + png.length + ' bytes)');
}

if (require.main === module) {
    main();
}

module.exports = { generateAppIcon: generateAppIcon };
