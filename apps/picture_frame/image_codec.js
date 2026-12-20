'use strict';
/**
 * image_codec.js - Pure Node 8.16.2 (ES2017) image decoder, EXIF orientation normalizer,
 * viewport renderer, and PNG encoder for Picture Frame.
 *
 * Supported formats: JPEG (.jpg, .jpeg), PNG (.png), BMP (.bmp).
 * Zero external or native dependencies (uses bundled BSD-3-Clause jpeg_decoder.js + builtin zlib).
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */

var fs = require('fs');
var path = require('path');
var zlib = require('zlib');
var jpegDecoder = require('./lib/jpeg_decoder');
var jpegEncoder = require('./lib/jpeg_encoder');
var viewport = require('./viewport');

var SUPPORTED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.bmp'];
var MAX_FILE_BYTES = 40 * 1024 * 1024;
var DEFAULT_MAX_SIDE = 1920;

var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        t[n] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    var c = 0xffffffff;
    for (var i = 0; i < buf.length; i++) {
        c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function isSupportedExtension(fileName) {
    if (!fileName || typeof fileName !== 'string') return false;
    var ext = path.extname(fileName).toLowerCase();
    return SUPPORTED_EXTENSIONS.indexOf(ext) >= 0;
}

function isJpeg(buf) {
    return Boolean(Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8);
}

function isPng(buf) {
    return Boolean(Buffer.isBuffer(buf) && buf.length >= 24 &&
        buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
        buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a);
}

function isBmp(buf) {
    return Boolean(Buffer.isBuffer(buf) && buf.length >= 54 && buf[0] === 0x42 && buf[1] === 0x4d);
}

/**
 * Extracts EXIF Orientation tag (1..8) from a JPEG buffer's APP1 Exif segment.
 * Returns 1 (normal) if missing or unreadable.
 */
function parseExifOrientation(buf) {
    if (!isJpeg(buf)) return 1;
    var pos = 2;
    while (pos + 4 <= buf.length) {
        if (buf[pos] !== 0xff) {
            pos++;
            continue;
        }
        var marker = buf[pos + 1];
        if (marker === 0xff) {
            pos++;
            continue;
        }
        if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
        if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
            pos += 2;
            continue;
        }
        if (pos + 4 > buf.length) break;
        var segLen = buf.readUInt16BE(pos + 2);
        if (segLen < 2 || pos + 2 + segLen > buf.length) break;

        if (marker === 0xe1 && segLen >= 16) {
            var segStart = pos + 4;
            if (buf[segStart] === 0x45 && buf[segStart + 1] === 0x78 &&
                buf[segStart + 2] === 0x69 && buf[segStart + 3] === 0x66 &&
                buf[segStart + 4] === 0x00 && buf[segStart + 5] === 0x00) {
                var tiff = segStart + 6;
                var tiffEnd = pos + 2 + segLen;
                if (tiff + 8 <= tiffEnd) {
                    var little = buf[tiff] === 0x49 && buf[tiff + 1] === 0x49;
                    var big = buf[tiff] === 0x4d && buf[tiff + 1] === 0x4d;
                    if (little || big) {
                        var readU16 = function (o) { return little ? buf.readUInt16LE(o) : buf.readUInt16BE(o); };
                        var readU32 = function (o) { return little ? buf.readUInt32LE(o) : buf.readUInt32BE(o); };
                        if (readU16(tiff + 2) === 42) {
                            var ifdOff = readU32(tiff + 4);
                            var ifdPos = tiff + ifdOff;
                            if (ifdPos + 2 <= tiffEnd) {
                                var entries = readU16(ifdPos);
                                for (var e = 0; e < entries; e++) {
                                    var ePos = ifdPos + 2 + e * 12;
                                    if (ePos + 12 > tiffEnd) break;
                                    var tag = readU16(ePos);
                                    if (tag === 0x0112) {
                                        var orient = readU16(ePos + 8);
                                        if (orient >= 1 && orient <= 8) return orient;
                                        return 1;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        pos += 2 + segLen;
    }
    return 1;
}

/**
 * Inspects image headers without decoding pixels.
 * Returns { kind, width, height, rawWidth, rawHeight, orientation } or null.
 */
function inspectImage(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 16) return null;

    if (isPng(buf)) {
        var pw = buf.readUInt32BE(16);
        var ph = buf.readUInt32BE(20);
        if (pw > 0 && ph > 0) {
            return { kind: 'png', width: pw, height: ph, rawWidth: pw, rawHeight: ph, orientation: 1 };
        }
        return null;
    }

    if (isJpeg(buf)) {
        var orient = parseExifOrientation(buf);
        var i = 2;
        while (i + 9 < buf.length) {
            if (buf[i] !== 0xff) { i++; continue; }
            var marker = buf[i + 1];
            if (marker === 0xff) { i++; continue; }
            if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
                i += 2;
                continue;
            }
            var len = buf.readUInt16BE(i + 2);
            if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                var jh = buf.readUInt16BE(i + 5);
                var jw = buf.readUInt16BE(i + 7);
                if (jw > 0 && jh > 0) {
                    var swap = orient >= 5 && orient <= 8;
                    return {
                        kind: 'jpeg',
                        width: swap ? jh : jw,
                        height: swap ? jw : jh,
                        rawWidth: jw,
                        rawHeight: jh,
                        orientation: orient
                    };
                }
                return null;
            }
            if (marker === 0xda || len < 2) return null;
            i += 2 + len;
        }
        return null;
    }

    if (isBmp(buf)) {
        var bw = buf.readInt32LE(18);
        var bh = Math.abs(buf.readInt32LE(22));
        var bpp = buf.readUInt16LE(28);
        var comp = buf.readUInt32LE(30);
        if (bw > 0 && bh > 0 && (bpp === 24 || bpp === 32) && comp === 0) {
            return { kind: 'bmp', width: bw, height: bh, rawWidth: bw, rawHeight: bh, orientation: 1 };
        }
        return null;
    }

    return null;
}

/**
 * Applies EXIF orientation (1..8) to an RGBA buffer, returning { w, h, rgba }.
 */
function applyOrientation(rgba, w, h, orientation) {
    if (!orientation || orientation === 1) {
        return { w: w, h: h, rgba: rgba };
    }
    var swap = orientation >= 5 && orientation <= 8;
    var outW = swap ? h : w;
    var outH = swap ? w : h;
    var out = Buffer.allocUnsafe(outW * outH * 4);

    for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
            var dx = x;
            var dy = y;
            if (orientation === 2) {
                dx = w - 1 - x; dy = y;
            } else if (orientation === 3) {
                dx = w - 1 - x; dy = h - 1 - y;
            } else if (orientation === 4) {
                dx = x; dy = h - 1 - y;
            } else if (orientation === 5) {
                dx = y; dy = x;
            } else if (orientation === 6) {
                dx = h - 1 - y; dy = x;
            } else if (orientation === 7) {
                dx = h - 1 - y; dy = w - 1 - x;
            } else if (orientation === 8) {
                dx = y; dy = w - 1 - x;
            }
            var s = (y * w + x) * 4;
            var d = (dy * outW + dx) * 4;
            out[d] = rgba[s];
            out[d + 1] = rgba[s + 1];
            out[d + 2] = rgba[s + 2];
            out[d + 3] = rgba[s + 3];
        }
    }
    return { w: outW, h: outH, rgba: out };
}

/**
 * Box-average downscales an RGBA buffer to (dstW, dstH), compositing over opaque black.
 */
function downscaleRgba(rgba, srcW, srcH, dstW, dstH) {
    if (srcW === dstW && srcH === dstH) {
        return rgba;
    }
    var out = Buffer.allocUnsafe(dstW * dstH * 4);
    var scaleX = srcW / dstW;
    var scaleY = srcH / dstH;

    for (var y = 0; y < dstH; y++) {
        var y0 = Math.floor(y * scaleY);
        var y1 = Math.max(y0 + 1, Math.min(srcH, Math.ceil((y + 1) * scaleY)));
        for (var x = 0; x < dstW; x++) {
            var x0 = Math.floor(x * scaleX);
            var x1 = Math.max(x0 + 1, Math.min(srcW, Math.ceil((x + 1) * scaleX)));
            var r = 0, g = 0, b = 0, c = 0;
            for (var yy = y0; yy < y1; yy++) {
                var rowOff = (yy * srcW + x0) * 4;
                for (var xx = x0; xx < x1; xx++, rowOff += 4) {
                    var a = rgba[rowOff + 3];
                    if (a === 255) {
                        r += rgba[rowOff];
                        g += rgba[rowOff + 1];
                        b += rgba[rowOff + 2];
                    } else if (a > 0) {
                        r += (rgba[rowOff] * a) / 255;
                        g += (rgba[rowOff + 1] * a) / 255;
                        b += (rgba[rowOff + 2] * a) / 255;
                    }
                    c++;
                }
            }
            var o = (y * dstW + x) * 4;
            out[o] = c ? Math.round(r / c) : 0;
            out[o + 1] = c ? Math.round(g / c) : 0;
            out[o + 2] = c ? Math.round(b / c) : 0;
            out[o + 3] = 255;
        }
    }
    return out;
}

function flattenOpaqueBlack(rgba) {
    for (var i = 0; i < rgba.length; i += 4) {
        var a = rgba[i + 3];
        if (a !== 255) {
            if (a === 0) {
                rgba[i] = 0;
                rgba[i + 1] = 0;
                rgba[i + 2] = 0;
            } else {
                rgba[i] = Math.round((rgba[i] * a) / 255);
                rgba[i + 1] = Math.round((rgba[i + 1] * a) / 255);
                rgba[i + 2] = Math.round((rgba[i + 2] * a) / 255);
            }
            rgba[i + 3] = 255;
        }
    }
    return rgba;
}

function paeth(a, b, c) {
    var p = a + b - c;
    var pa = Math.abs(p - a);
    var pb = Math.abs(p - b);
    var pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    return pb <= pc ? b : c;
}

function parsePngMeta(buf) {
    if (!isPng(buf)) return null;
    var w = 0, h = 0, depth = 0, colorType = 0, interlace = 0;
    var palette = null;
    var trns = null;
    var idat = [];
    var off = 8;

    while (off + 8 <= buf.length) {
        var len = buf.readUInt32BE(off);
        var type = buf.toString('ascii', off + 4, off + 8);
        var dataStart = off + 8;
        var dataEnd = dataStart + len;
        if (dataEnd + 4 > buf.length) break;
        if (type === 'IHDR' && len >= 13) {
            w = buf.readUInt32BE(dataStart);
            h = buf.readUInt32BE(dataStart + 4);
            depth = buf[dataStart + 8];
            colorType = buf[dataStart + 9];
            interlace = buf[dataStart + 12];
        } else if (type === 'PLTE') {
            palette = buf.slice(dataStart, dataEnd);
        } else if (type === 'tRNS') {
            trns = buf.slice(dataStart, dataEnd);
        } else if (type === 'IDAT') {
            idat.push(buf.slice(dataStart, dataEnd));
        } else if (type === 'IEND') {
            break;
        }
        off = dataEnd + 4;
    }

    if (!w || !h || interlace !== 0 || !idat.length) return null;
    if (depth !== 8 && depth !== 16) return null;
    if (w * h > 120 * 1000 * 1000) return null;

    var ch = colorType === 6 ? 4 : (colorType === 2 ? 3 : (colorType === 4 ? 2 : (colorType === 0 || colorType === 3 ? 1 : 0)));
    if (!ch || (colorType === 3 && (!palette || depth !== 8))) return null;

    return {
        w: w, h: h, depth: depth, colorType: colorType,
        ch: ch, palette: palette, trns: trns, idat: idat
    };
}

function createPngRowConsumer(meta, maxSide) {
    var w = meta.w, h = meta.h, depth = meta.depth, colorType = meta.colorType;
    var palette = meta.palette, trns = meta.trns;
    var bytesPerSample = depth === 16 ? 2 : 1;
    var bpp = meta.ch * bytesPerSample;
    var rowBytes = w * bpp;
    var scanBytes = 1 + rowBytes;

    var outW = w, outH = h;
    if (maxSide > 0 && (w > maxSide || h > maxSide)) {
        var sc = maxSide / Math.max(w, h);
        outW = Math.max(1, Math.round(w * sc));
        outH = Math.max(1, Math.round(h * sc));
    }

    var outRgba = Buffer.allocUnsafe(outW * outH * 4);
    var prevRow = Buffer.alloc(rowBytes);
    var curRow = Buffer.allocUnsafe(rowBytes);
    var inRow = Buffer.allocUnsafe(scanBytes);
    var inFill = 0;
    var curY = 0;
    var nextDy = 0;
    var scaleX = w / outW;
    var scaleY = h / outH;

    var srcX = new Int32Array(outW);
    for (var sx = 0; sx < outW; sx++) {
        var ix = (sx * scaleX) | 0;
        if (ix >= w) ix = w - 1;
        srcX[sx] = ix;
    }

    function emitOutputRow(dy) {
        var dstOff = dy * outW * 4;
        var x, px, r, g, b, a;
        if (colorType === 6) {
            if (depth === 8) {
                for (x = 0; x < outW; x++) {
                    px = srcX[x] * 4;
                    a = curRow[px + 3];
                    if (a === 255) {
                        outRgba[dstOff++] = curRow[px];
                        outRgba[dstOff++] = curRow[px + 1];
                        outRgba[dstOff++] = curRow[px + 2];
                    } else if (a === 0) {
                        outRgba[dstOff++] = 0; outRgba[dstOff++] = 0; outRgba[dstOff++] = 0;
                    } else {
                        outRgba[dstOff++] = (curRow[px] * a + 127) / 255 | 0;
                        outRgba[dstOff++] = (curRow[px + 1] * a + 127) / 255 | 0;
                        outRgba[dstOff++] = (curRow[px + 2] * a + 127) / 255 | 0;
                    }
                    outRgba[dstOff++] = 255;
                }
            } else {
                for (x = 0; x < outW; x++) {
                    px = srcX[x] * 8;
                    a = curRow[px + 6];
                    if (a === 255) {
                        outRgba[dstOff++] = curRow[px];
                        outRgba[dstOff++] = curRow[px + 2];
                        outRgba[dstOff++] = curRow[px + 4];
                    } else if (a === 0) {
                        outRgba[dstOff++] = 0; outRgba[dstOff++] = 0; outRgba[dstOff++] = 0;
                    } else {
                        outRgba[dstOff++] = (curRow[px] * a + 127) / 255 | 0;
                        outRgba[dstOff++] = (curRow[px + 2] * a + 127) / 255 | 0;
                        outRgba[dstOff++] = (curRow[px + 4] * a + 127) / 255 | 0;
                    }
                    outRgba[dstOff++] = 255;
                }
            }
        } else if (colorType === 2) {
            for (x = 0; x < outW; x++) {
                px = srcX[x] * 3 * bytesPerSample;
                outRgba[dstOff++] = curRow[px];
                outRgba[dstOff++] = curRow[px + bytesPerSample];
                outRgba[dstOff++] = curRow[px + bytesPerSample * 2];
                outRgba[dstOff++] = 255;
            }
        } else if (colorType === 0) {
            for (x = 0; x < outW; x++) {
                r = curRow[srcX[x] * bytesPerSample];
                outRgba[dstOff++] = r; outRgba[dstOff++] = r; outRgba[dstOff++] = r; outRgba[dstOff++] = 255;
            }
        } else if (colorType === 4) {
            for (x = 0; x < outW; x++) {
                px = srcX[x] * 2 * bytesPerSample;
                r = curRow[px];
                a = curRow[px + bytesPerSample];
                if (a !== 255) r = (r * a + 127) / 255 | 0;
                outRgba[dstOff++] = r; outRgba[dstOff++] = r; outRgba[dstOff++] = r; outRgba[dstOff++] = 255;
            }
        } else if (colorType === 3) {
            for (x = 0; x < outW; x++) {
                var pi = curRow[srcX[x]];
                var palOff = pi * 3;
                r = palette[palOff] || 0;
                g = palette[palOff + 1] || 0;
                b = palette[palOff + 2] || 0;
                a = (trns && pi < trns.length) ? trns[pi] : 255;
                if (a !== 255) {
                    r = (r * a + 127) / 255 | 0;
                    g = (g * a + 127) / 255 | 0;
                    b = (b * a + 127) / 255 | 0;
                }
                outRgba[dstOff++] = r; outRgba[dstOff++] = g; outRgba[dstOff++] = b; outRgba[dstOff++] = 255;
            }
        }
    }

    function processCompleteRow() {
        var fType = inRow[0];
        for (var i = 0; i < rowBytes; i++) {
            var x = inRow[i + 1];
            var a = i >= bpp ? curRow[i - bpp] : 0;
            var b = curY > 0 ? prevRow[i] : 0;
            var c = (curY > 0 && i >= bpp) ? prevRow[i - bpp] : 0;
            var val = x;
            if (fType === 1) val = (x + a) & 0xff;
            else if (fType === 2) val = (x + b) & 0xff;
            else if (fType === 3) val = (x + ((a + b) >> 1)) & 0xff;
            else if (fType === 4) val = (x + paeth(a, b, c)) & 0xff;
            curRow[i] = val;
        }
        while (nextDy < outH) {
            var targetY = (nextDy * scaleY) | 0;
            if (targetY > curY && curY + 1 < h) break;
            emitOutputRow(nextDy);
            nextDy++;
        }
        var tmp = prevRow;
        prevRow = curRow;
        curRow = tmp;
        curY++;
    }

    return {
        feed: function (chunk) {
            var pos = 0;
            var len = chunk.length;
            while (pos < len && curY < h) {
                var need = scanBytes - inFill;
                var take = Math.min(need, len - pos);
                chunk.copy(inRow, inFill, pos, pos + take);
                inFill += take;
                pos += take;
                if (inFill === scanBytes) {
                    inFill = 0;
                    processCompleteRow();
                }
            }
        },
        finish: function () {
            if (curY < h) return null;
            return { w: outW, h: outH, origW: w, origH: h, rgba: outRgba, kind: 'png' };
        }
    };
}

function decodePng(buf, maxSide) {
    var meta = parsePngMeta(buf);
    if (!meta) return null;
    if (meta.w * meta.h > 24 * 1000 * 1000) {
        // Sync inflate guard; large PNGs should use decodePngAsync streaming inflate
        return null;
    }
    var raw;
    try {
        raw = zlib.inflateSync(meta.idat.length === 1 ? meta.idat[0] : Buffer.concat(meta.idat));
    } catch (e) {
        return null;
    }
    var consumer = createPngRowConsumer(meta, maxSide);
    consumer.feed(raw);
    return consumer.finish();
}

function decodePngAsync(buf, maxSide) {
    var meta = parsePngMeta(buf);
    if (!meta) return Promise.resolve(null);
    var consumer = createPngRowConsumer(meta, maxSide);
    return new Promise(function (resolve) {
        var settled = false;
        var done = function (res) {
            if (!settled) { settled = true; resolve(res); }
        };
        var inf = zlib.createInflate({ chunkSize: 65536 });
        inf.on('data', function (chunk) {
            try {
                consumer.feed(chunk);
            } catch (e) {
                try { inf.destroy(); } catch (e2) {}
                done(null);
            }
        });
        inf.on('error', function () { done(null); });
        inf.on('end', function () { done(consumer.finish()); });

        // Feed IDAT slices in small chunks so zlib never buffers the whole file at once
        var idatList = meta.idat;
        var idx = 0;
        var sliceOff = 0;
        var CHUNK = 65536;
        function pump() {
            while (idx < idatList.length) {
                var src = idatList[idx];
                var take = Math.min(CHUNK, src.length - sliceOff);
                var sub = src.slice(sliceOff, sliceOff + take);
                sliceOff += take;
                if (sliceOff >= src.length) {
                    idx++;
                    sliceOff = 0;
                }
                if (!inf.write(sub)) {
                    inf.once('drain', pump);
                    return;
                }
            }
            inf.end();
        }
        pump();
    });
}

function decodeBmp(buf, maxSide) {
    if (!isBmp(buf)) return null;
    var pixelOffset = buf.readUInt32LE(10);
    var w = buf.readInt32LE(18);
    var rawH = buf.readInt32LE(22);
    var topDown = rawH < 0;
    var h = Math.abs(rawH);
    var bpp = buf.readUInt16LE(28);
    var comp = buf.readUInt32LE(30);
    if (w <= 0 || h <= 0 || comp !== 0 || (bpp !== 24 && bpp !== 32)) return null;
    if (w * h > 100 * 1000 * 1000) return null;

    var bytesPerPx = bpp / 8;
    var rowStride = Math.ceil((w * bytesPerPx) / 4) * 4;
    if (pixelOffset + rowStride * h > buf.length) return null;

    var outW = w, outH = h;
    if (maxSide > 0 && (w > maxSide || h > maxSide)) {
        var scale = maxSide / Math.max(w, h);
        outW = Math.max(1, Math.round(w * scale));
        outH = Math.max(1, Math.round(h * scale));
    }

    var rgba = Buffer.allocUnsafe(outW * outH * 4);
    var scaleX = w / outW;
    var scaleY = h / outH;
    for (var dy = 0; dy < outH; dy++) {
        var sy = (dy * scaleY) | 0;
        if (sy >= h) sy = h - 1;
        var srcRow = topDown ? sy : (h - 1 - sy);
        var srcOff = pixelOffset + srcRow * rowStride;
        var dstOff = dy * outW * 4;
        for (var dx = 0; dx < outW; dx++) {
            var sx = (dx * scaleX) | 0;
            if (sx >= w) sx = w - 1;
            var sp = srcOff + sx * bytesPerPx;
            var dp = dstOff + dx * 4;
            rgba[dp] = buf[sp + 2];
            rgba[dp + 1] = buf[sp + 1];
            rgba[dp + 2] = buf[sp];
            rgba[dp + 3] = 255;
        }
    }

    return { w: outW, h: outH, origW: w, origH: h, rgba: rgba, kind: 'bmp' };
}

function decodeJpeg(buf, maxSide) {
    if (!isJpeg(buf)) return null;
    try {
        var orient = parseExifOrientation(buf);
        var out = jpegDecoder.decodeScaled(buf, {
            useTArray: false,
            formatAsRGBA: true,
            tolerantDecoding: true,
            maxSide: maxSide || DEFAULT_MAX_SIDE,
            maxMemoryUsageInMB: 110
        });
        if (!out || !out.width || !out.height || !out.data) return null;
        var rgba = Buffer.isBuffer(out.data)
            ? out.data
            : Buffer.from(out.data.buffer || out.data, out.data.byteOffset || 0, out.data.length);
        if (rgba.length < out.width * out.height * 4) return null;

        var oriented = applyOrientation(rgba, out.width, out.height, orient);
        var swap = orient >= 5 && orient <= 8;
        return {
            w: oriented.w,
            h: oriented.h,
            origW: swap ? (out.origHeight || out.height) : (out.origWidth || out.width),
            origH: swap ? (out.origWidth || out.width) : (out.origHeight || out.height),
            rgba: oriented.rgba,
            orientation: orient,
            kind: 'jpeg'
        };
    } catch (e) {
        return null;
    }
}

function decodeJpegAsync(buf, maxSide) {
    if (!isJpeg(buf)) return Promise.resolve(null);
    var orient = parseExifOrientation(buf);
    return jpegDecoder.decodeScaledAsync(buf, {
        useTArray: false,
        formatAsRGBA: true,
        tolerantDecoding: true,
        maxSide: maxSide || DEFAULT_MAX_SIDE,
        maxMemoryUsageInMB: 110
    }).then(function (out) {
        if (!out || !out.width || !out.height || !out.data) return null;
        var rgba = Buffer.isBuffer(out.data)
            ? out.data
            : Buffer.from(out.data.buffer || out.data, out.data.byteOffset || 0, out.data.length);
        if (rgba.length < out.width * out.height * 4) return null;

        var oriented = applyOrientation(rgba, out.width, out.height, orient);
        var swap = orient >= 5 && orient <= 8;
        return {
            w: oriented.w,
            h: oriented.h,
            origW: swap ? (out.origHeight || out.height) : (out.origWidth || out.width),
            origH: swap ? (out.origWidth || out.width) : (out.origHeight || out.height),
            rgba: oriented.rgba,
            orientation: orient,
            kind: 'jpeg'
        };
    }).catch(function () {
        return null;
    });
}

/**
 * Decodes JPEG, PNG, or BMP photo into oriented opaque RGBA bounded by maxSide (default 1920).
 */
function decodePhotoBuffer(buf, opts) {
    opts = opts || {};
    if (!Buffer.isBuffer(buf) || buf.length < 16 || buf.length > MAX_FILE_BYTES) {
        return null;
    }
    var maxSide = opts.maxSide !== undefined ? Number(opts.maxSide) : DEFAULT_MAX_SIDE;
    if (isJpeg(buf)) return decodeJpeg(buf, maxSide);
    if (isPng(buf)) return decodePng(buf, maxSide);
    if (isBmp(buf)) return decodeBmp(buf, maxSide);
    return null;
}

function decodePhotoBufferAsync(buf, opts) {
    opts = opts || {};
    if (!Buffer.isBuffer(buf) || buf.length < 16 || buf.length > MAX_FILE_BYTES) {
        return Promise.resolve(null);
    }
    var maxSide = opts.maxSide !== undefined ? Number(opts.maxSide) : DEFAULT_MAX_SIDE;
    if (isJpeg(buf)) return decodeJpegAsync(buf, maxSide);
    if (isPng(buf)) return decodePngAsync(buf, maxSide);
    if (isBmp(buf)) return Promise.resolve(decodeBmp(buf, maxSide));
    return Promise.resolve(null);
}

function decodePhotoFile(filePath, opts) {
    var st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_FILE_BYTES) {
        return null;
    }
    var buf = fs.readFileSync(filePath);
    return decodePhotoBuffer(buf, opts);
}

function decodePhotoFileAsync(filePath, opts) {
    return new Promise(function (resolve) {
        fs.stat(filePath, function (err, st) {
            if (err || !st || !st.isFile() || st.size <= 0 || st.size > MAX_FILE_BYTES) {
                resolve(null);
                return;
            }
            fs.readFile(filePath, function (rErr, buf) {
                if (rErr || !buf) {
                    resolve(null);
                    return;
                }
                decodePhotoBufferAsync(buf, opts).then(resolve, function () { resolve(null); });
            });
        });
    });
}

function pngChunk(type, data) {
    var out = Buffer.allocUnsafe(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    if (data.length > 0) data.copy(out, 8);
    out.writeUInt32BE(crc32(out.slice(4, 8 + data.length)), 8 + data.length);
    return out;
}

/**
 * Encodes RGBA (w*h*4) buffer as an RGB24 PNG (opaque, smaller & faster than RGBA).
 */
function encodePngRgb(w, h, rgba, opts) {
    opts = opts || {};
    var level = opts.level !== undefined ? opts.level : 3;
    var rowLen = w * 3 + 1;
    var raw = Buffer.allocUnsafe(rowLen * h);
    for (var y = 0; y < h; y++) {
        var rOff = y * rowLen;
        raw[rOff] = 0; // None filter (fast)
        var sOff = y * w * 4;
        var dOff = rOff + 1;
        for (var x = 0; x < w; x++, sOff += 4, dOff += 3) {
            raw[dOff] = rgba[sOff];
            raw[dOff + 1] = rgba[sOff + 1];
            raw[dOff + 2] = rgba[sOff + 2];
        }
    }
    var ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw, { level: level })),
        pngChunk('IEND', Buffer.alloc(0))
    ]);
}

/**
 * Software-renders a decoded photo with its saved viewpoint into a (vpW x vpH) RGBA canvas
 * with smooth bilinear filtering. Used for cropped thumbnails and software RHMI fallback.
 */
function renderViewportRgba(img, view, vpW, vpH) {
    var w = Math.max(1, Math.round(vpW));
    var h = Math.max(1, Math.round(vpH));
    var out = Buffer.alloc(w * h * 4);
    // Opaque black matte background
    for (var k = 3; k < out.length; k += 4) out[k] = 255;

    if (!img || !img.rgba || !img.w || !img.h) return out;

    var rect = viewport.computeDrawRect(view, img.w, img.h, w, h);
    var src = img.rgba;
    var sw = img.w;
    var sh = img.h;

    var xStart = Math.max(0, Math.floor(rect.x));
    var xEnd = Math.min(w, Math.ceil(rect.x + rect.w));
    var yStart = Math.max(0, Math.floor(rect.y));
    var yEnd = Math.min(h, Math.ceil(rect.y + rect.h));

    if (xEnd <= xStart || yEnd <= yStart || rect.w <= 0 || rect.h <= 0) return out;

    var invW = sw / rect.w;
    var invH = sh / rect.h;
    var maxSx = sw - 1;
    var maxSy = sh - 1;

    for (var dy = yStart; dy < yEnd; dy++) {
        var fy = (dy + 0.5 - rect.y) * invH - 0.5;
        if (fy < 0) fy = 0;
        else if (fy > maxSy) fy = maxSy;
        var sy0 = fy | 0;
        var sy1 = sy0 < maxSy ? sy0 + 1 : maxSy;
        var wy1 = fy - sy0;
        var wy0 = 1 - wy1;
        var row0 = sy0 * sw;
        var row1 = sy1 * sw;
        var dRow = dy * w;

        for (var dx = xStart; dx < xEnd; dx++) {
            var fx = (dx + 0.5 - rect.x) * invW - 0.5;
            if (fx < 0) fx = 0;
            else if (fx > maxSx) fx = maxSx;
            var sx0 = fx | 0;
            var sx1 = sx0 < maxSx ? sx0 + 1 : maxSx;
            var wx1 = fx - sx0;
            var wx0 = 1 - wx1;

            var i00 = (row0 + sx0) * 4;
            var i10 = (row0 + sx1) * 4;
            var i01 = (row1 + sx0) * 4;
            var i11 = (row1 + sx1) * 4;

            var w00 = wx0 * wy0;
            var w10 = wx1 * wy0;
            var w01 = wx0 * wy1;
            var w11 = wx1 * wy1;

            var o = (dRow + dx) * 4;
            out[o] = Math.round(src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11);
            out[o + 1] = Math.round(src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11);
            out[o + 2] = Math.round(src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11);
            out[o + 3] = 255;
        }
    }
    return out;
}

function renderViewportPng(img, view, vpW, vpH, opts) {
    var rgba = renderViewportRgba(img, view, vpW, vpH);
    return encodePngRgb(Math.round(vpW), Math.round(vpH), rgba, opts);
}

module.exports = {
    SUPPORTED_EXTENSIONS: SUPPORTED_EXTENSIONS,
    MAX_FILE_BYTES: MAX_FILE_BYTES,
    DEFAULT_MAX_SIDE: DEFAULT_MAX_SIDE,
    isSupportedExtension: isSupportedExtension,
    isJpeg: isJpeg,
    isPng: isPng,
    isBmp: isBmp,
    parseExifOrientation: parseExifOrientation,
    inspectImage: inspectImage,
    applyOrientation: applyOrientation,
    downscaleRgba: downscaleRgba,
    decodePhotoBuffer: decodePhotoBuffer,
    decodePhotoBufferAsync: decodePhotoBufferAsync,
    decodePhotoFile: decodePhotoFile,
    decodePhotoFileAsync: decodePhotoFileAsync,
    encodeJpegRgb: jpegEncoder.encodeJpegRgb,
    encodePngRgb: encodePngRgb,
    renderViewportRgba: renderViewportRgba,
    renderViewportPng: renderViewportPng
};
