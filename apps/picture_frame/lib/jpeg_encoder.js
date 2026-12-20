'use strict';
/**
 * jpeg_encoder.js - Lightweight pure-ES2017 (Node 8.16.2) baseline JPEG encoder (YCbCr 4:2:0).
 *
 * Used to store display-ready (<= 1920px, EXIF-normalized) copies of large imported photos
 * so 20+ MB camera photos occupy ~250-550 KB on the head unit and decode in <80ms with <15 MB RAM.
 *
 * Uses standard ITU-T T.81 (JPEG Annex K) luminance/chrominance quantization & Huffman tables
 * and a fast separable 1-D FDCT (Arai-Agui-Nakajima). Zero external dependencies.
 */

var ZIGZAG = [
     0,  1,  5,  6, 14, 15, 27, 28,
     2,  4,  7, 13, 16, 26, 29, 42,
     3,  8, 12, 17, 25, 30, 41, 43,
     9, 11, 18, 24, 31, 40, 44, 53,
    10, 19, 23, 32, 39, 45, 52, 54,
    20, 22, 33, 38, 46, 51, 55, 60,
    21, 34, 37, 47, 50, 56, 59, 61,
    35, 36, 48, 49, 57, 58, 62, 63
];

var STD_Y_QUANT = [
    16, 11, 10, 16, 24,  40,  51,  61,
    12, 12, 14, 19, 26,  58,  60,  55,
    14, 13, 16, 24, 40,  57,  69,  56,
    14, 17, 22, 29, 51,  87,  80,  62,
    18, 22, 37, 56, 68, 109, 103,  77,
    24, 35, 55, 64, 81, 104, 113,  92,
    49, 64, 78, 87, 103, 121, 120, 101,
    72, 92, 95, 98, 112, 100, 103,  99
];

var STD_UV_QUANT = [
    17, 18, 24, 47, 99, 99, 99, 99,
    18, 21, 26, 66, 99, 99, 99, 99,
    24, 26, 56, 99, 99, 99, 99, 99,
    47, 66, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99
];

var STD_DC_LUM_BITS = [0, 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
var STD_DC_LUM_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

var STD_DC_CHR_BITS = [0, 0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
var STD_DC_CHR_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

var STD_AC_LUM_BITS = [0, 0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125];
var STD_AC_LUM_VALS = [
    0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
    0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
    0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
    0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
    0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16,
    0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
    0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
    0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
    0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
    0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
    0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
    0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
    0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
    0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
    0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
    0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
    0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
    0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
    0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
    0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
    0xf9, 0xfa
];

var STD_AC_CHR_BITS = [0, 0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119];
var STD_AC_CHR_VALS = [
    0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21,
    0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
    0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
    0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
    0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34,
    0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
    0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38,
    0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
    0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
    0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
    0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
    0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
    0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
    0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
    0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
    0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
    0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2,
    0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
    0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
    0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
    0xf9, 0xfa
];

var AAN_SCALE = [
    1.0, 1.387039845, 1.306562965, 1.175875602,
    1.0, 0.785694958, 0.541196100, 0.275899379
];

function buildHuffmanCodes(bits, vals) {
    var codes = new Uint32Array(256);
    var sizes = new Uint8Array(256);
    var code = 0;
    var k = 0;
    for (var l = 1; l <= 16; l++) {
        for (var i = 0; i < bits[l]; i++) {
            var v = vals[k++];
            codes[v] = code;
            sizes[v] = l;
            code++;
        }
        code <<= 1;
    }
    return { codes: codes, sizes: sizes };
}

var YDC_HT = buildHuffmanCodes(STD_DC_LUM_BITS, STD_DC_LUM_VALS);
var YAC_HT = buildHuffmanCodes(STD_AC_LUM_BITS, STD_AC_LUM_VALS);
var UVDC_HT = buildHuffmanCodes(STD_DC_CHR_BITS, STD_DC_CHR_VALS);
var UVAC_HT = buildHuffmanCodes(STD_AC_CHR_BITS, STD_AC_CHR_VALS);

// Category & bit-encoding tables for signed DCT values in [-32767..32767]
var CAT_TABLE = new Uint8Array(65535);
var BIT_TABLE = new Uint16Array(65535);
(function initCatTables() {
    var nrlower = 1;
    var nrupper = 2;
    for (var cat = 1; cat <= 15; cat++) {
        for (var nr = nrlower; nr < nrupper; nr++) {
            CAT_TABLE[32767 + nr] = cat;
            BIT_TABLE[32767 + nr] = nr;
            CAT_TABLE[32767 - nr] = cat;
            BIT_TABLE[32767 - nr] = nrupper - 1 - nr;
        }
        nrlower <<= 1;
        nrupper <<= 1;
    }
})();

// Precomputed RGB -> YCbCr fixed-point lookup tables (16-bit fractional)
var RGB_YUV = new Int32Array(2048);
(function initRgbYuv() {
    for (var i = 0; i < 256; i++) {
        RGB_YUV[i]        =  19595 * i; // 0.299 * R
        RGB_YUV[i + 256]  =  38470 * i; // 0.587 * G
        RGB_YUV[i + 512]  =   7471 * i + 0x8000; // 0.114 * B
        RGB_YUV[i + 768]  = -11059 * i; // -0.16874 * R
        RGB_YUV[i + 1024] = -21709 * i; // -0.33126 * G
        RGB_YUV[i + 1280] =  32768 * i + 0x807fff; // 0.5 * B + 128
        RGB_YUV[i + 1536] = -27439 * i; // -0.41869 * G
        RGB_YUV[i + 1792] =  -5329 * i; // -0.08131 * B
    }
})();

function buildQuantTables(quality) {
    var q = Math.max(1, Math.min(100, Math.round(quality || 90)));
    var sf = q < 50 ? Math.floor(5000 / q) : (200 - q * 2);
    var yTable = new Uint8Array(64);
    var uvTable = new Uint8Array(64);
    var fdtY = new Float64Array(64);
    var fdtUV = new Float64Array(64);
    for (var i = 0; i < 64; i++) {
        var ty = Math.floor((STD_Y_QUANT[i] * sf + 50) / 100);
        if (ty < 1) ty = 1; else if (ty > 255) ty = 255;
        yTable[ZIGZAG[i]] = ty;

        var tuv = Math.floor((STD_UV_QUANT[i] * sf + 50) / 100);
        if (tuv < 1) tuv = 1; else if (tuv > 255) tuv = 255;
        uvTable[ZIGZAG[i]] = tuv;
    }
    var k = 0;
    for (var row = 0; row < 8; row++) {
        for (var col = 0; col < 8; col++) {
            var s = 8.0 * AAN_SCALE[row] * AAN_SCALE[col];
            fdtY[k] = 1.0 / (yTable[ZIGZAG[k]] * s);
            fdtUV[k] = 1.0 / (uvTable[ZIGZAG[k]] * s);
            k++;
        }
    }
    return { yTable: yTable, uvTable: uvTable, fdtY: fdtY, fdtUV: fdtUV };
}

function fdctAndQuant(data, fdtbl, outDU) {
    var i, off = 0;
    var tmp0, tmp1, tmp2, tmp3, tmp4, tmp5, tmp6, tmp7;
    var tmp10, tmp11, tmp12, tmp13, z1, z2, z3, z4, z5, z11, z13;

    // Pass 1: rows
    for (i = 0; i < 8; i++) {
        tmp0 = data[off] + data[off + 7];
        tmp7 = data[off] - data[off + 7];
        tmp1 = data[off + 1] + data[off + 6];
        tmp6 = data[off + 1] - data[off + 6];
        tmp2 = data[off + 2] + data[off + 5];
        tmp5 = data[off + 2] - data[off + 5];
        tmp3 = data[off + 3] + data[off + 4];
        tmp4 = data[off + 3] - data[off + 4];

        tmp10 = tmp0 + tmp3;
        tmp13 = tmp0 - tmp3;
        tmp11 = tmp1 + tmp2;
        tmp12 = tmp1 - tmp2;

        data[off] = tmp10 + tmp11;
        data[off + 4] = tmp10 - tmp11;

        z1 = (tmp12 + tmp13) * 0.707106781;
        data[off + 2] = tmp13 + z1;
        data[off + 6] = tmp13 - z1;

        tmp10 = tmp4 + tmp5;
        tmp11 = tmp5 + tmp6;
        tmp12 = tmp6 + tmp7;

        z5 = (tmp10 - tmp12) * 0.382683433;
        z2 = 0.541196100 * tmp10 + z5;
        z4 = 1.306562965 * tmp12 + z5;
        z3 = tmp11 * 0.707106781;

        z11 = tmp7 + z3;
        z13 = tmp7 - z3;

        data[off + 5] = z13 + z2;
        data[off + 3] = z13 - z2;
        data[off + 1] = z11 + z4;
        data[off + 7] = z11 - z4;
        off += 8;
    }

    // Pass 2: columns
    off = 0;
    for (i = 0; i < 8; i++) {
        tmp0 = data[off] + data[off + 56];
        tmp7 = data[off] - data[off + 56];
        tmp1 = data[off + 8] + data[off + 48];
        tmp6 = data[off + 8] - data[off + 48];
        tmp2 = data[off + 16] + data[off + 40];
        tmp5 = data[off + 16] - data[off + 40];
        tmp3 = data[off + 24] + data[off + 32];
        tmp4 = data[off + 24] - data[off + 32];

        tmp10 = tmp0 + tmp3;
        tmp13 = tmp0 - tmp3;
        tmp11 = tmp1 + tmp2;
        tmp12 = tmp1 - tmp2;

        data[off] = tmp10 + tmp11;
        data[off + 32] = tmp10 - tmp11;

        z1 = (tmp12 + tmp13) * 0.707106781;
        data[off + 16] = tmp13 + z1;
        data[off + 48] = tmp13 - z1;

        tmp10 = tmp4 + tmp5;
        tmp11 = tmp5 + tmp6;
        tmp12 = tmp6 + tmp7;

        z5 = (tmp10 - tmp12) * 0.382683433;
        z2 = 0.541196100 * tmp10 + z5;
        z4 = 1.306562965 * tmp12 + z5;
        z3 = tmp11 * 0.707106781;

        z11 = tmp7 + z3;
        z13 = tmp7 - z3;

        data[off + 40] = z13 + z2;
        data[off + 24] = z13 - z2;
        data[off + 8] = z11 + z4;
        data[off + 56] = z11 - z4;
        off++;
    }

    for (i = 0; i < 64; i++) {
        var fval = data[i] * fdtbl[i];
        outDU[ZIGZAG[i]] = fval > 0 ? ((fval + 0.5) | 0) : ((fval - 0.5) | 0);
    }
}

function ByteWriter(initialCap) {
    this.chunks = [];
    this.buf = Buffer.allocUnsafe(initialCap || 65536);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
}

ByteWriter.prototype._flushChunk = function () {
    if (this.pos > 0) {
        this.chunks.push(this.buf.slice(0, this.pos));
        this.buf = Buffer.allocUnsafe(65536);
        this.pos = 0;
    }
};

ByteWriter.prototype.writeByte = function (b) {
    if (this.pos >= this.buf.length) this._flushChunk();
    this.buf[this.pos++] = b & 0xff;
};

ByteWriter.prototype.writeWord = function (w) {
    this.writeByte((w >> 8) & 0xff);
    this.writeByte(w & 0xff);
};

ByteWriter.prototype.writeBytes = function (arr, start, len) {
    var end = start + len;
    for (var i = start; i < end; i++) {
        this.writeByte(arr[i]);
    }
};

ByteWriter.prototype.writeBits = function (val, size) {
    var bitBuf = this.bitBuf;
    var bitCnt = this.bitCnt;
    bitBuf = (bitBuf << size) | (val & ((1 << size) - 1));
    bitCnt += size;
    while (bitCnt >= 8) {
        bitCnt -= 8;
        var b = (bitBuf >> bitCnt) & 0xff;
        if (this.pos + 2 > this.buf.length) this._flushChunk();
        this.buf[this.pos++] = b;
        if (b === 0xff) {
            this.buf[this.pos++] = 0x00;
        }
    }
    this.bitBuf = bitBuf & ((1 << bitCnt) - 1);
    this.bitCnt = bitCnt;
};

ByteWriter.prototype.flushBits = function () {
    if (this.bitCnt > 0) {
        var pad = 8 - this.bitCnt;
        this.writeBits((1 << pad) - 1, pad);
    }
};

ByteWriter.prototype.toBuffer = function () {
    this._flushChunk();
    return Buffer.concat(this.chunks);
};

function encodeDU(writer, du, prevDC, dcHT, acHT) {
    var dc = du[0];
    var diff = dc - prevDC;
    if (diff === 0) {
        writer.writeBits(dcHT.codes[0], dcHT.sizes[0]);
    } else {
        var idx = 32767 + diff;
        var cat = CAT_TABLE[idx];
        writer.writeBits(dcHT.codes[cat], dcHT.sizes[cat]);
        writer.writeBits(BIT_TABLE[idx], cat);
    }

    var end0 = 63;
    while (end0 > 0 && du[end0] === 0) end0--;
    if (end0 === 0) {
        writer.writeBits(acHT.codes[0x00], acHT.sizes[0x00]); // EOB
        return dc;
    }

    var i = 1;
    while (i <= end0) {
        var start = i;
        while (du[i] === 0 && i <= end0) i++;
        var nrZeroes = i - start;
        while (nrZeroes >= 16) {
            writer.writeBits(acHT.codes[0xf0], acHT.sizes[0xf0]); // ZRL
            nrZeroes -= 16;
        }
        var acIdx = 32767 + du[i];
        var acCat = CAT_TABLE[acIdx];
        var sym = (nrZeroes << 4) | acCat;
        writer.writeBits(acHT.codes[sym], acHT.sizes[sym]);
        writer.writeBits(BIT_TABLE[acIdx], acCat);
        i++;
    }
    if (end0 !== 63) {
        writer.writeBits(acHT.codes[0x00], acHT.sizes[0x00]); // EOB
    }
    return dc;
}

function writeDht(writer, tcTh, bits, vals) {
    writer.writeWord(0xffc4);
    writer.writeWord(2 + 1 + 16 + vals.length);
    writer.writeByte(tcTh);
    for (var i = 1; i <= 16; i++) writer.writeByte(bits[i]);
    writer.writeBytes(vals, 0, vals.length);
}

/**
 * Encodes opaque RGBA (w * h * 4) into a standard baseline YCbCr 4:2:0 JPEG Buffer.
 */
function encodeJpegRgb(w, h, rgba, quality) {
    var width = w | 0;
    var height = h | 0;
    var qt = buildQuantTables(quality || 90);
    var writer = new ByteWriter(Math.max(32768, (width * height) >> 2));

    // SOI
    writer.writeWord(0xffd8);
    // APP0 JFIF
    writer.writeWord(0xffe0);
    writer.writeWord(16);
    writer.writeBytes([0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0], 0, 14);
    // DQT (Y + UV)
    writer.writeWord(0xffdb);
    writer.writeWord(132);
    writer.writeByte(0);
    writer.writeBytes(qt.yTable, 0, 64);
    writer.writeByte(1);
    writer.writeBytes(qt.uvTable, 0, 64);
    // SOF0 (Baseline 4:2:0: Y 2x2, Cb 1x1, Cr 1x1)
    writer.writeWord(0xffc0);
    writer.writeWord(17);
    writer.writeByte(8);
    writer.writeWord(height);
    writer.writeWord(width);
    writer.writeByte(3);
    writer.writeByte(1); writer.writeByte(0x22); writer.writeByte(0);
    writer.writeByte(2); writer.writeByte(0x11); writer.writeByte(1);
    writer.writeByte(3); writer.writeByte(0x11); writer.writeByte(1);
    // DHT
    writeDht(writer, 0x00, STD_DC_LUM_BITS, STD_DC_LUM_VALS);
    writeDht(writer, 0x10, STD_AC_LUM_BITS, STD_AC_LUM_VALS);
    writeDht(writer, 0x01, STD_DC_CHR_BITS, STD_DC_CHR_VALS);
    writeDht(writer, 0x11, STD_AC_CHR_BITS, STD_AC_CHR_VALS);
    // SOS
    writer.writeWord(0xffda);
    writer.writeWord(12);
    writer.writeByte(3);
    writer.writeByte(1); writer.writeByte(0x00);
    writer.writeByte(2); writer.writeByte(0x11);
    writer.writeByte(3); writer.writeByte(0x11);
    writer.writeByte(0); writer.writeByte(63); writer.writeByte(0);

    var yBlock = new Float64Array(64);
    var cbBlock = new Float64Array(64);
    var crBlock = new Float64Array(64);
    var du = new Int32Array(64);
    var mcuY = new Float64Array(256); // 16x16
    var mcuCb = new Float64Array(256);
    var mcuCr = new Float64Array(256);

    var dcy = 0, dcu = 0, dcv = 0;
    var maxX = width - 1;
    var maxY = height - 1;

    for (var by = 0; by < height; by += 16) {
        for (var bx = 0; bx < width; bx += 16) {
            var p = 0;
            for (var ry = 0; ry < 16; ry++) {
                var sy = by + ry;
                if (sy > maxY) sy = maxY;
                var rowOff = sy * width;
                for (var rx = 0; rx < 16; rx++) {
                    var sx = bx + rx;
                    if (sx > maxX) sx = maxX;
                    var o = (rowOff + sx) * 4;
                    var r = rgba[o];
                    var g = rgba[o + 1];
                    var b = rgba[o + 2];
                    mcuY[p] = ((RGB_YUV[r] + RGB_YUV[g + 256] + RGB_YUV[b + 512]) >> 16) - 128;
                    mcuCb[p] = ((RGB_YUV[r + 768] + RGB_YUV[g + 1024] + RGB_YUV[b + 1280]) >> 16) - 128;
                    mcuCr[p] = ((RGB_YUV[r + 1280] + RGB_YUV[g + 1536] + RGB_YUV[b + 1792]) >> 16) - 128;
                    p++;
                }
            }

            // 4 luminance 8x8 blocks (TL, TR, BL, BR)
            for (var qy = 0; qy < 2; qy++) {
                for (var qx = 0; qx < 2; qx++) {
                    var dst = 0;
                    var base = (qy * 8) * 16 + (qx * 8);
                    for (var y8 = 0; y8 < 8; y8++) {
                        var s8 = base + y8 * 16;
                        for (var x8 = 0; x8 < 8; x8++) {
                            yBlock[dst++] = mcuY[s8 + x8];
                        }
                    }
                    fdctAndQuant(yBlock, qt.fdtY, du);
                    dcy = encodeDU(writer, du, dcy, YDC_HT, YAC_HT);
                }
            }

            // Subsample 16x16 -> 8x8 for Cb & Cr (2x2 box average)
            var cd = 0;
            for (var cy = 0; cy < 8; cy++) {
                var r0 = (cy * 2) * 16;
                var r1 = r0 + 16;
                for (var cx = 0; cx < 8; cx++) {
                    var c0 = cx * 2;
                    cbBlock[cd] = 0.25 * (mcuCb[r0 + c0] + mcuCb[r0 + c0 + 1] + mcuCb[r1 + c0] + mcuCb[r1 + c0 + 1]);
                    crBlock[cd] = 0.25 * (mcuCr[r0 + c0] + mcuCr[r0 + c0 + 1] + mcuCr[r1 + c0] + mcuCr[r1 + c0 + 1]);
                    cd++;
                }
            }
            fdctAndQuant(cbBlock, qt.fdtUV, du);
            dcu = encodeDU(writer, du, dcu, UVDC_HT, UVAC_HT);
            fdctAndQuant(crBlock, qt.fdtUV, du);
            dcv = encodeDU(writer, du, dcv, UVDC_HT, UVAC_HT);
        }
    }

    writer.flushBits();
    writer.writeWord(0xffd9); // EOI
    return writer.toBuffer();
}

module.exports = {
    encodeJpegRgb: encodeJpegRgb
};
