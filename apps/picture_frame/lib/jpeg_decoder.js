/* -*- tab-width: 2; indent-tabs-mode: nil; c-basic-offset: 2 -*- /
/* vim: set shiftwidth=2 tabstop=2 autoindent cindent expandtab: */
/*
   Copyright 2011 notmasteryet

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
*/

// - The JPEG specification can be found in the ITU CCITT Recommendation T.81
//   (www.w3.org/Graphics/JPEG/itu-t81.pdf)
// - The JFIF specification can be found in the JPEG File Interchange Format
//   (www.w3.org/Graphics/JPEG/jfif3.pdf)
// - The Adobe Application-Specific JPEG markers in the Supporting the DCT Filters
//   in PostScript Level 2, Technical Note #5116
//   (partners.adobe.com/public/developer/en/ps/sdk/5116.DCT_Filter.pdf)

var JpegImage = (function jpegImage() {
  "use strict";
  var dctZigZag = new Int32Array([
     0,
     1,  8,
    16,  9,  2,
     3, 10, 17, 24,
    32, 25, 18, 11, 4,
     5, 12, 19, 26, 33, 40,
    48, 41, 34, 27, 20, 13,  6,
     7, 14, 21, 28, 35, 42, 49, 56,
    57, 50, 43, 36, 29, 22, 15,
    23, 30, 37, 44, 51, 58,
    59, 52, 45, 38, 31,
    39, 46, 53, 60,
    61, 54, 47,
    55, 62,
    63
  ]);

  var dctCos1  =  4017   // cos(pi/16)
  var dctSin1  =   799   // sin(pi/16)
  var dctCos3  =  3406   // cos(3*pi/16)
  var dctSin3  =  2276   // sin(3*pi/16)
  var dctCos6  =  1567   // cos(6*pi/16)
  var dctSin6  =  3784   // sin(6*pi/16)
  var dctSqrt2 =  5793   // sqrt(2)
  var dctSqrt1d2 = 2896  // sqrt(2) / 2

  function constructor() {
  }

  function buildHuffmanTable(codeLengths, values) {
    var k = 0, code = [], i, j, length = 16;
    while (length > 0 && !codeLengths[length - 1])
      length--;
    code.push({children: [], index: 0});
    var p = code[0], q;
    for (i = 0; i < length; i++) {
      for (j = 0; j < codeLengths[i]; j++) {
        p = code.pop();
        p.children[p.index] = values[k];
        while (p.index > 0) {
          if (code.length === 0)
            throw new Error('Could not recreate Huffman Table');
          p = code.pop();
        }
        p.index++;
        code.push(p);
        while (code.length <= i) {
          code.push(q = {children: [], index: 0});
          p.children[p.index] = q.children;
          p = q;
        }
        k++;
      }
      if (i + 1 < length) {
        // p here points to last code
        code.push(q = {children: [], index: 0});
        p.children[p.index] = q.children;
        p = q;
      }
    }
    return code[0].children;
  }

  function decodeScan(data, offset,
                      frame, components, resetInterval,
                      spectralStart, spectralEnd,
                      successivePrev, successive, opts) {
    var precision = frame.precision;
    var samplesPerLine = frame.samplesPerLine;
    var scanLines = frame.scanLines;
    var mcusPerLine = frame.mcusPerLine;
    var progressive = frame.progressive;
    var maxH = frame.maxH, maxV = frame.maxV;

    var startOffset = offset, bitsData = 0, bitsCount = 0;
    function readBit() {
      if (bitsCount > 0) {
        bitsCount--;
        return (bitsData >> bitsCount) & 1;
      }
      bitsData = data[offset++];
      if (bitsData == 0xFF) {
        var nextByte = data[offset++];
        if (nextByte) {
          throw new Error("unexpected marker: " + ((bitsData << 8) | nextByte).toString(16));
        }
        // unstuff 0
      }
      bitsCount = 7;
      return bitsData >>> 7;
    }
    function decodeHuffman(tree) {
      var node = tree, bit;
      while ((bit = readBit()) !== null) {
        node = node[bit];
        if (typeof node === 'number')
          return node;
        if (typeof node !== 'object')
          throw new Error("invalid huffman sequence");
      }
      return null;
    }
    function receive(length) {
      var n = 0;
      while (length > 0) {
        var bit = readBit();
        if (bit === null) return;
        n = (n << 1) | bit;
        length--;
      }
      return n;
    }
    function receiveAndExtend(length) {
      var n = receive(length);
      if (n >= 1 << (length - 1))
        return n;
      return n + (-1 << length) + 1;
    }
    function decodeBaseline(component, zz) {
      var t = decodeHuffman(component.huffmanTableDC);
      var diff = t === 0 ? 0 : receiveAndExtend(t);
      zz[0]= (component.pred += diff);
      var k = 1;
      while (k < 64) {
        var rs = decodeHuffman(component.huffmanTableAC);
        var s = rs & 15, r = rs >> 4;
        if (s === 0) {
          if (r < 15)
            break;
          k += 16;
          continue;
        }
        k += r;
        var z = dctZigZag[k];
        zz[z] = receiveAndExtend(s);
        k++;
      }
    }
    function decodeDCFirst(component, zz) {
      var t = decodeHuffman(component.huffmanTableDC);
      var diff = t === 0 ? 0 : (receiveAndExtend(t) << successive);
      zz[0] = (component.pred += diff);
    }
    function decodeDCSuccessive(component, zz) {
      zz[0] |= readBit() << successive;
    }
    var eobrun = 0;
    function decodeACFirst(component, zz) {
      if (eobrun > 0) {
        eobrun--;
        return;
      }
      var k = spectralStart, e = spectralEnd;
      while (k <= e) {
        var rs = decodeHuffman(component.huffmanTableAC);
        var s = rs & 15, r = rs >> 4;
        if (s === 0) {
          if (r < 15) {
            eobrun = receive(r) + (1 << r) - 1;
            break;
          }
          k += 16;
          continue;
        }
        k += r;
        var z = dctZigZag[k];
        zz[z] = receiveAndExtend(s) * (1 << successive);
        k++;
      }
    }
    var successiveACState = 0, successiveACNextValue;
    function decodeACSuccessive(component, zz) {
      var k = spectralStart, e = spectralEnd, r = 0;
      while (k <= e) {
        var z = dctZigZag[k];
        var direction = zz[z] < 0 ? -1 : 1;
        switch (successiveACState) {
        case 0: // initial state
          var rs = decodeHuffman(component.huffmanTableAC);
          var s = rs & 15, r = rs >> 4;
          if (s === 0) {
            if (r < 15) {
              eobrun = receive(r) + (1 << r);
              successiveACState = 4;
            } else {
              r = 16;
              successiveACState = 1;
            }
          } else {
            if (s !== 1)
              throw new Error("invalid ACn encoding");
            successiveACNextValue = receiveAndExtend(s);
            successiveACState = r ? 2 : 3;
          }
          continue;
        case 1: // skipping r zero items
        case 2:
          if (zz[z])
            zz[z] += (readBit() << successive) * direction;
          else {
            r--;
            if (r === 0)
              successiveACState = successiveACState == 2 ? 3 : 0;
          }
          break;
        case 3: // set value for a zero item
          if (zz[z])
            zz[z] += (readBit() << successive) * direction;
          else {
            zz[z] = successiveACNextValue << successive;
            successiveACState = 0;
          }
          break;
        case 4: // eob
          if (zz[z])
            zz[z] += (readBit() << successive) * direction;
          break;
        }
        k++;
      }
      if (successiveACState === 4) {
        eobrun--;
        if (eobrun === 0)
          successiveACState = 0;
      }
    }
    function decodeMcu(component, decode, mcu, row, col) {
      var mcuRow = (mcu / mcusPerLine) | 0;
      var mcuCol = mcu % mcusPerLine;
      var blockRow = mcuRow * component.v + row;
      var blockCol = mcuCol * component.h + col;
      // If the block is missing and we're in tolerant mode, just skip it.
      if (component.blocks[blockRow] === undefined && opts.tolerantDecoding)
        return;
      decode(component, component.blocks[blockRow][blockCol]);
    }
    function decodeBlock(component, decode, mcu) {
      var blockRow = (mcu / component.blocksPerLine) | 0;
      var blockCol = mcu % component.blocksPerLine;
      // If the block is missing and we're in tolerant mode, just skip it.
      if (component.blocks[blockRow] === undefined && opts.tolerantDecoding)
        return;
      decode(component, component.blocks[blockRow][blockCol]);
    }

    var componentsLength = components.length;
    var component, i, j, k, n;
    var decodeFn;
    if (progressive) {
      if (spectralStart === 0)
        decodeFn = successivePrev === 0 ? decodeDCFirst : decodeDCSuccessive;
      else
        decodeFn = successivePrev === 0 ? decodeACFirst : decodeACSuccessive;
    } else {
      decodeFn = decodeBaseline;
    }

    var mcu = 0, marker;
    var mcuExpected;
    if (componentsLength == 1) {
      mcuExpected = components[0].blocksPerLine * components[0].blocksPerColumn;
    } else {
      mcuExpected = mcusPerLine * frame.mcusPerColumn;
    }
    if (!resetInterval) resetInterval = mcuExpected;

    var h, v;
    while (mcu < mcuExpected) {
      // reset interval stuff
      for (i = 0; i < componentsLength; i++)
        components[i].pred = 0;
      eobrun = 0;

      if (componentsLength == 1) {
        component = components[0];
        for (n = 0; n < resetInterval; n++) {
          decodeBlock(component, decodeFn, mcu);
          mcu++;
        }
      } else {
        for (n = 0; n < resetInterval; n++) {
          for (i = 0; i < componentsLength; i++) {
            component = components[i];
            h = component.h;
            v = component.v;
            for (j = 0; j < v; j++) {
              for (k = 0; k < h; k++) {
                decodeMcu(component, decodeFn, mcu, j, k);
              }
            }
          }
          mcu++;

          // If we've reached our expected MCU's, stop decoding
          if (mcu === mcuExpected) break;
        }
      }

      if (mcu === mcuExpected) {
        // Skip trailing bytes at the end of the scan - until we reach the next marker
        do {
          if (data[offset] === 0xFF) {
            if (data[offset + 1] !== 0x00) {
              break;
            }
          }
          offset += 1;
        } while (offset < data.length - 2);
      }

      // find marker
      bitsCount = 0;
      marker = (data[offset] << 8) | data[offset + 1];
      if (marker < 0xFF00) {
        throw new Error("marker was not found");
      }

      if (marker >= 0xFFD0 && marker <= 0xFFD7) { // RSTx
        offset += 2;
      }
      else
        break;
    }

    return offset - startOffset;
  }

  function buildComponentData(frame, component) {
    var lines = [];
    var blocksPerLine = component.blocksPerLine;
    var blocksPerColumn = component.blocksPerColumn;
    var samplesPerLine = blocksPerLine << 3;
    // Only 1 used per invocation of this function and garbage collected after invocation, so no need to account for its memory footprint.
    var R = new Int32Array(64), r = new Uint8Array(64);

    // A port of poppler's IDCT method which in turn is taken from:
    //   Christoph Loeffler, Adriaan Ligtenberg, George S. Moschytz,
    //   "Practical Fast 1-D DCT Algorithms with 11 Multiplications",
    //   IEEE Intl. Conf. on Acoustics, Speech & Signal Processing, 1989,
    //   988-991.
    function quantizeAndInverse(zz, dataOut, dataIn) {
      var qt = component.quantizationTable;
      var v0, v1, v2, v3, v4, v5, v6, v7, t;
      var p = dataIn;
      var i;

      // dequant
      for (i = 0; i < 64; i++)
        p[i] = zz[i] * qt[i];

      // inverse DCT on rows
      for (i = 0; i < 8; ++i) {
        var row = 8 * i;

        // check for all-zero AC coefficients
        if (p[1 + row] == 0 && p[2 + row] == 0 && p[3 + row] == 0 &&
            p[4 + row] == 0 && p[5 + row] == 0 && p[6 + row] == 0 &&
            p[7 + row] == 0) {
          t = (dctSqrt2 * p[0 + row] + 512) >> 10;
          p[0 + row] = t;
          p[1 + row] = t;
          p[2 + row] = t;
          p[3 + row] = t;
          p[4 + row] = t;
          p[5 + row] = t;
          p[6 + row] = t;
          p[7 + row] = t;
          continue;
        }

        // stage 4
        v0 = (dctSqrt2 * p[0 + row] + 128) >> 8;
        v1 = (dctSqrt2 * p[4 + row] + 128) >> 8;
        v2 = p[2 + row];
        v3 = p[6 + row];
        v4 = (dctSqrt1d2 * (p[1 + row] - p[7 + row]) + 128) >> 8;
        v7 = (dctSqrt1d2 * (p[1 + row] + p[7 + row]) + 128) >> 8;
        v5 = p[3 + row] << 4;
        v6 = p[5 + row] << 4;

        // stage 3
        t = (v0 - v1+ 1) >> 1;
        v0 = (v0 + v1 + 1) >> 1;
        v1 = t;
        t = (v2 * dctSin6 + v3 * dctCos6 + 128) >> 8;
        v2 = (v2 * dctCos6 - v3 * dctSin6 + 128) >> 8;
        v3 = t;
        t = (v4 - v6 + 1) >> 1;
        v4 = (v4 + v6 + 1) >> 1;
        v6 = t;
        t = (v7 + v5 + 1) >> 1;
        v5 = (v7 - v5 + 1) >> 1;
        v7 = t;

        // stage 2
        t = (v0 - v3 + 1) >> 1;
        v0 = (v0 + v3 + 1) >> 1;
        v3 = t;
        t = (v1 - v2 + 1) >> 1;
        v1 = (v1 + v2 + 1) >> 1;
        v2 = t;
        t = (v4 * dctSin3 + v7 * dctCos3 + 2048) >> 12;
        v4 = (v4 * dctCos3 - v7 * dctSin3 + 2048) >> 12;
        v7 = t;
        t = (v5 * dctSin1 + v6 * dctCos1 + 2048) >> 12;
        v5 = (v5 * dctCos1 - v6 * dctSin1 + 2048) >> 12;
        v6 = t;

        // stage 1
        p[0 + row] = v0 + v7;
        p[7 + row] = v0 - v7;
        p[1 + row] = v1 + v6;
        p[6 + row] = v1 - v6;
        p[2 + row] = v2 + v5;
        p[5 + row] = v2 - v5;
        p[3 + row] = v3 + v4;
        p[4 + row] = v3 - v4;
      }

      // inverse DCT on columns
      for (i = 0; i < 8; ++i) {
        var col = i;

        // check for all-zero AC coefficients
        if (p[1*8 + col] == 0 && p[2*8 + col] == 0 && p[3*8 + col] == 0 &&
            p[4*8 + col] == 0 && p[5*8 + col] == 0 && p[6*8 + col] == 0 &&
            p[7*8 + col] == 0) {
          t = (dctSqrt2 * dataIn[i+0] + 8192) >> 14;
          p[0*8 + col] = t;
          p[1*8 + col] = t;
          p[2*8 + col] = t;
          p[3*8 + col] = t;
          p[4*8 + col] = t;
          p[5*8 + col] = t;
          p[6*8 + col] = t;
          p[7*8 + col] = t;
          continue;
        }

        // stage 4
        v0 = (dctSqrt2 * p[0*8 + col] + 2048) >> 12;
        v1 = (dctSqrt2 * p[4*8 + col] + 2048) >> 12;
        v2 = p[2*8 + col];
        v3 = p[6*8 + col];
        v4 = (dctSqrt1d2 * (p[1*8 + col] - p[7*8 + col]) + 2048) >> 12;
        v7 = (dctSqrt1d2 * (p[1*8 + col] + p[7*8 + col]) + 2048) >> 12;
        v5 = p[3*8 + col];
        v6 = p[5*8 + col];

        // stage 3
        t = (v0 - v1 + 1) >> 1;
        v0 = (v0 + v1 + 1) >> 1;
        v1 = t;
        t = (v2 * dctSin6 + v3 * dctCos6 + 2048) >> 12;
        v2 = (v2 * dctCos6 - v3 * dctSin6 + 2048) >> 12;
        v3 = t;
        t = (v4 - v6 + 1) >> 1;
        v4 = (v4 + v6 + 1) >> 1;
        v6 = t;
        t = (v7 + v5 + 1) >> 1;
        v5 = (v7 - v5 + 1) >> 1;
        v7 = t;

        // stage 2
        t = (v0 - v3 + 1) >> 1;
        v0 = (v0 + v3 + 1) >> 1;
        v3 = t;
        t = (v1 - v2 + 1) >> 1;
        v1 = (v1 + v2 + 1) >> 1;
        v2 = t;
        t = (v4 * dctSin3 + v7 * dctCos3 + 2048) >> 12;
        v4 = (v4 * dctCos3 - v7 * dctSin3 + 2048) >> 12;
        v7 = t;
        t = (v5 * dctSin1 + v6 * dctCos1 + 2048) >> 12;
        v5 = (v5 * dctCos1 - v6 * dctSin1 + 2048) >> 12;
        v6 = t;

        // stage 1
        p[0*8 + col] = v0 + v7;
        p[7*8 + col] = v0 - v7;
        p[1*8 + col] = v1 + v6;
        p[6*8 + col] = v1 - v6;
        p[2*8 + col] = v2 + v5;
        p[5*8 + col] = v2 - v5;
        p[3*8 + col] = v3 + v4;
        p[4*8 + col] = v3 - v4;
      }

      // convert to 8-bit integers
      for (i = 0; i < 64; ++i) {
        var sample = 128 + ((p[i] + 8) >> 4);
        dataOut[i] = sample < 0 ? 0 : sample > 0xFF ? 0xFF : sample;
      }
    }

    requestMemoryAllocation(samplesPerLine * blocksPerColumn * 8);

    var i, j;
    for (var blockRow = 0; blockRow < blocksPerColumn; blockRow++) {
      var scanLine = blockRow << 3;
      for (i = 0; i < 8; i++)
        lines.push(new Uint8Array(samplesPerLine));
      for (var blockCol = 0; blockCol < blocksPerLine; blockCol++) {
        quantizeAndInverse(component.blocks[blockRow][blockCol], r, R);

        var offset = 0, sample = blockCol << 3;
        for (j = 0; j < 8; j++) {
          var line = lines[scanLine + j];
          for (i = 0; i < 8; i++)
            line[sample + i] = r[offset++];
        }
      }
    }
    return lines;
  }

  function clampTo8bit(a) {
    return a < 0 ? 0 : a > 255 ? 255 : a;
  }

  constructor.prototype = {
    load: function load(path) {
      var xhr = new XMLHttpRequest();
      xhr.open("GET", path, true);
      xhr.responseType = "arraybuffer";
      xhr.onload = (function() {
        // TODO catch parse error
        var data = new Uint8Array(xhr.response || xhr.mozResponseArrayBuffer);
        this.parse(data);
        if (this.onload)
          this.onload();
      }).bind(this);
      xhr.send(null);
    },
    parse: function parse(data) {
      var maxResolutionInPixels = this.opts.maxResolutionInMP * 1000 * 1000;
      var offset = 0, length = data.length;
      function readUint16() {
        var value = (data[offset] << 8) | data[offset + 1];
        offset += 2;
        return value;
      }
      function readDataBlock() {
        var length = readUint16();
        var array = data.subarray(offset, offset + length - 2);
        offset += array.length;
        return array;
      }
      function prepareComponents(frame) {
        // According to the JPEG standard, the sampling factor must be between 1 and 4
        // See https://github.com/libjpeg-turbo/libjpeg-turbo/blob/9abeff46d87bd201a952e276f3e4339556a403a3/libjpeg.txt#L1138-L1146
        var maxH = 1, maxV = 1;
        var component, componentId;
        for (componentId in frame.components) {
          if (frame.components.hasOwnProperty(componentId)) {
            component = frame.components[componentId];
            if (maxH < component.h) maxH = component.h;
            if (maxV < component.v) maxV = component.v;
          }
        }
        var mcusPerLine = Math.ceil(frame.samplesPerLine / 8 / maxH);
        var mcusPerColumn = Math.ceil(frame.scanLines / 8 / maxV);
        for (componentId in frame.components) {
          if (frame.components.hasOwnProperty(componentId)) {
            component = frame.components[componentId];
            var blocksPerLine = Math.ceil(Math.ceil(frame.samplesPerLine / 8) * component.h / maxH);
            var blocksPerColumn = Math.ceil(Math.ceil(frame.scanLines  / 8) * component.v / maxV);
            var blocksPerLineForMcu = mcusPerLine * component.h;
            var blocksPerColumnForMcu = mcusPerColumn * component.v;
            var blocksToAllocate = blocksPerColumnForMcu * blocksPerLineForMcu;
            var blocks = [];

            // Each block is a Int32Array of length 64 (4 x 64 = 256 bytes)
            requestMemoryAllocation(blocksToAllocate * 256);

            for (var i = 0; i < blocksPerColumnForMcu; i++) {
              var row = [];
              for (var j = 0; j < blocksPerLineForMcu; j++)
                row.push(new Int32Array(64));
              blocks.push(row);
            }
            component.blocksPerLine = blocksPerLine;
            component.blocksPerColumn = blocksPerColumn;
            component.blocks = blocks;
          }
        }
        frame.maxH = maxH;
        frame.maxV = maxV;
        frame.mcusPerLine = mcusPerLine;
        frame.mcusPerColumn = mcusPerColumn;
      }
      var jfif = null;
      var adobe = null;
      var pixels = null;
      var frame, resetInterval;
      var quantizationTables = [], frames = [];
      var huffmanTablesAC = [], huffmanTablesDC = [];
      var fileMarker = readUint16();
      var malformedDataOffset = -1;
      this.comments = [];
      if (fileMarker != 0xFFD8) { // SOI (Start of Image)
        throw new Error("SOI not found");
      }

      fileMarker = readUint16();
      while (fileMarker != 0xFFD9) { // EOI (End of image)
        var i, j, l;
        switch(fileMarker) {
          case 0xFF00: break;
          case 0xFFE0: // APP0 (Application Specific)
          case 0xFFE1: // APP1
          case 0xFFE2: // APP2
          case 0xFFE3: // APP3
          case 0xFFE4: // APP4
          case 0xFFE5: // APP5
          case 0xFFE6: // APP6
          case 0xFFE7: // APP7
          case 0xFFE8: // APP8
          case 0xFFE9: // APP9
          case 0xFFEA: // APP10
          case 0xFFEB: // APP11
          case 0xFFEC: // APP12
          case 0xFFED: // APP13
          case 0xFFEE: // APP14
          case 0xFFEF: // APP15
          case 0xFFFE: // COM (Comment)
            var appData = readDataBlock();

            if (fileMarker === 0xFFFE) {
              var comment = String.fromCharCode.apply(null, appData);
              this.comments.push(comment);
            }

            if (fileMarker === 0xFFE0) {
              if (appData[0] === 0x4A && appData[1] === 0x46 && appData[2] === 0x49 &&
                appData[3] === 0x46 && appData[4] === 0) { // 'JFIF\x00'
                jfif = {
                  version: { major: appData[5], minor: appData[6] },
                  densityUnits: appData[7],
                  xDensity: (appData[8] << 8) | appData[9],
                  yDensity: (appData[10] << 8) | appData[11],
                  thumbWidth: appData[12],
                  thumbHeight: appData[13],
                  thumbData: appData.subarray(14, 14 + 3 * appData[12] * appData[13])
                };
              }
            }
            // TODO APP1 - Exif
            if (fileMarker === 0xFFE1) {
              if (appData[0] === 0x45 &&
                appData[1] === 0x78 &&
                appData[2] === 0x69 &&
                appData[3] === 0x66 &&
                appData[4] === 0) { // 'EXIF\x00'
                this.exifBuffer = appData.subarray(5, appData.length);
              }
            }

            if (fileMarker === 0xFFEE) {
              if (appData[0] === 0x41 && appData[1] === 0x64 && appData[2] === 0x6F &&
                appData[3] === 0x62 && appData[4] === 0x65 && appData[5] === 0) { // 'Adobe\x00'
                adobe = {
                  version: appData[6],
                  flags0: (appData[7] << 8) | appData[8],
                  flags1: (appData[9] << 8) | appData[10],
                  transformCode: appData[11]
                };
              }
            }
            break;

          case 0xFFDB: // DQT (Define Quantization Tables)
            var quantizationTablesLength = readUint16();
            var quantizationTablesEnd = quantizationTablesLength + offset - 2;
            while (offset < quantizationTablesEnd) {
              var quantizationTableSpec = data[offset++];
              requestMemoryAllocation(64 * 4);
              var tableData = new Int32Array(64);
              if ((quantizationTableSpec >> 4) === 0) { // 8 bit values
                for (j = 0; j < 64; j++) {
                  var z = dctZigZag[j];
                  tableData[z] = data[offset++];
                }
              } else if ((quantizationTableSpec >> 4) === 1) { //16 bit
                for (j = 0; j < 64; j++) {
                  var z = dctZigZag[j];
                  tableData[z] = readUint16();
                }
              } else
                throw new Error("DQT: invalid table spec");
              quantizationTables[quantizationTableSpec & 15] = tableData;
            }
            break;

          case 0xFFC0: // SOF0 (Start of Frame, Baseline DCT)
          case 0xFFC1: // SOF1 (Start of Frame, Extended DCT)
          case 0xFFC2: // SOF2 (Start of Frame, Progressive DCT)
            readUint16(); // skip data length
            frame = {};
            frame.extended = (fileMarker === 0xFFC1);
            frame.progressive = (fileMarker === 0xFFC2);
            frame.precision = data[offset++];
            frame.scanLines = readUint16();
            frame.samplesPerLine = readUint16();
            frame.components = {};
            frame.componentsOrder = [];

            var pixelsInFrame = frame.scanLines * frame.samplesPerLine;
            if (pixelsInFrame > maxResolutionInPixels) {
              var exceededAmount = Math.ceil((pixelsInFrame - maxResolutionInPixels) / 1e6);
              throw new Error(`maxResolutionInMP limit exceeded by ${exceededAmount}MP`);
            }

            var componentsCount = data[offset++], componentId;
            var maxH = 0, maxV = 0;
            for (i = 0; i < componentsCount; i++) {
              componentId = data[offset];
              var h = data[offset + 1] >> 4;
              var v = data[offset + 1] & 15;
              var qId = data[offset + 2];

              if ( h <= 0 || v <= 0 ) {
                throw new Error('Invalid sampling factor, expected values above 0');
              }

              frame.componentsOrder.push(componentId);
              frame.components[componentId] = {
                h: h,
                v: v,
                quantizationIdx: qId
              };
              offset += 3;
            }
            prepareComponents(frame);
            frames.push(frame);
            break;

          case 0xFFC4: // DHT (Define Huffman Tables)
            var huffmanLength = readUint16();
            for (i = 2; i < huffmanLength;) {
              var huffmanTableSpec = data[offset++];
              var codeLengths = new Uint8Array(16);
              var codeLengthSum = 0;
              for (j = 0; j < 16; j++, offset++) {
                codeLengthSum += (codeLengths[j] = data[offset]);
              }
              requestMemoryAllocation(16 + codeLengthSum);
              var huffmanValues = new Uint8Array(codeLengthSum);
              for (j = 0; j < codeLengthSum; j++, offset++)
                huffmanValues[j] = data[offset];
              i += 17 + codeLengthSum;

              ((huffmanTableSpec >> 4) === 0 ?
                huffmanTablesDC : huffmanTablesAC)[huffmanTableSpec & 15] =
                buildHuffmanTable(codeLengths, huffmanValues);
            }
            break;

          case 0xFFDD: // DRI (Define Restart Interval)
            readUint16(); // skip data length
            resetInterval = readUint16();
            break;

          case 0xFFDC: // Number of Lines marker
            readUint16() // skip data length
            readUint16() // Ignore this data since it represents the image height
            break;
            
          case 0xFFDA: // SOS (Start of Scan)
            var scanLength = readUint16();
            var selectorsCount = data[offset++];
            var components = [], component;
            for (i = 0; i < selectorsCount; i++) {
              component = frame.components[data[offset++]];
              var tableSpec = data[offset++];
              component.huffmanTableDC = huffmanTablesDC[tableSpec >> 4];
              component.huffmanTableAC = huffmanTablesAC[tableSpec & 15];
              components.push(component);
            }
            var spectralStart = data[offset++];
            var spectralEnd = data[offset++];
            var successiveApproximation = data[offset++];
            var processed = decodeScan(data, offset,
              frame, components, resetInterval,
              spectralStart, spectralEnd,
              successiveApproximation >> 4, successiveApproximation & 15, this.opts);
            offset += processed;
            break;

          case 0xFFFF: // Fill bytes
            if (data[offset] !== 0xFF) { // Avoid skipping a valid marker.
              offset--;
            }
            break;
          default:
            if (data[offset - 3] == 0xFF &&
                data[offset - 2] >= 0xC0 && data[offset - 2] <= 0xFE) {
              // could be incorrect encoding -- last 0xFF byte of the previous
              // block was eaten by the encoder
              offset -= 3;
              break;
            }
            else if (fileMarker === 0xE0 || fileMarker == 0xE1) {
              // Recover from malformed APP1 markers popular in some phone models.
              // See https://github.com/eugeneware/jpeg-js/issues/82
              if (malformedDataOffset !== -1) {
                throw new Error(`first unknown JPEG marker at offset ${malformedDataOffset.toString(16)}, second unknown JPEG marker ${fileMarker.toString(16)} at offset ${(offset - 1).toString(16)}`);
              }
              malformedDataOffset = offset - 1;
              const nextOffset = readUint16();
              if (data[offset + nextOffset - 2] === 0xFF) {
                offset += nextOffset - 2;
                break;
              }
            }
            throw new Error("unknown JPEG marker " + fileMarker.toString(16));
        }
        fileMarker = readUint16();
      }
      if (frames.length != 1)
        throw new Error("only single frame JPEGs supported");

      // set each frame's components quantization table
      for (var i = 0; i < frames.length; i++) {
        var cp = frames[i].components;
        for (var j in cp) {
          cp[j].quantizationTable = quantizationTables[cp[j].quantizationIdx];
          delete cp[j].quantizationIdx;
        }
      }

      this.width = frame.samplesPerLine;
      this.height = frame.scanLines;
      this.jfif = jfif;
      this.adobe = adobe;
      this.components = [];
      for (var i = 0; i < frame.componentsOrder.length; i++) {
        var component = frame.components[frame.componentsOrder[i]];
        this.components.push({
          lines: buildComponentData(frame, component),
          scaleX: component.h / frame.maxH,
          scaleY: component.v / frame.maxV
        });
      }
    },
    getData: function getData(width, height) {
      var scaleX = this.width / width, scaleY = this.height / height;

      var component1, component2, component3, component4;
      var component1Line, component2Line, component3Line, component4Line;
      var x, y;
      var offset = 0;
      var Y, Cb, Cr, K, C, M, Ye, R, G, B;
      var colorTransform;
      var dataLength = width * height * this.components.length;
      requestMemoryAllocation(dataLength);
      var data = new Uint8Array(dataLength);
      switch (this.components.length) {
        case 1:
          component1 = this.components[0];
          for (y = 0; y < height; y++) {
            component1Line = component1.lines[0 | (y * component1.scaleY * scaleY)];
            for (x = 0; x < width; x++) {
              Y = component1Line[0 | (x * component1.scaleX * scaleX)];

              data[offset++] = Y;
            }
          }
          break;
        case 2:
          // PDF might compress two component data in custom colorspace
          component1 = this.components[0];
          component2 = this.components[1];
          for (y = 0; y < height; y++) {
            component1Line = component1.lines[0 | (y * component1.scaleY * scaleY)];
            component2Line = component2.lines[0 | (y * component2.scaleY * scaleY)];
            for (x = 0; x < width; x++) {
              Y = component1Line[0 | (x * component1.scaleX * scaleX)];
              data[offset++] = Y;
              Y = component2Line[0 | (x * component2.scaleX * scaleX)];
              data[offset++] = Y;
            }
          }
          break;
        case 3:
          // The default transform for three components is true
          colorTransform = true;
          // The adobe transform marker overrides any previous setting
          if (this.adobe && this.adobe.transformCode)
            colorTransform = true;
          else if (typeof this.opts.colorTransform !== 'undefined')
            colorTransform = !!this.opts.colorTransform;

          component1 = this.components[0];
          component2 = this.components[1];
          component3 = this.components[2];
          for (y = 0; y < height; y++) {
            component1Line = component1.lines[0 | (y * component1.scaleY * scaleY)];
            component2Line = component2.lines[0 | (y * component2.scaleY * scaleY)];
            component3Line = component3.lines[0 | (y * component3.scaleY * scaleY)];
            for (x = 0; x < width; x++) {
              if (!colorTransform) {
                R = component1Line[0 | (x * component1.scaleX * scaleX)];
                G = component2Line[0 | (x * component2.scaleX * scaleX)];
                B = component3Line[0 | (x * component3.scaleX * scaleX)];
              } else {
                Y = component1Line[0 | (x * component1.scaleX * scaleX)];
                Cb = component2Line[0 | (x * component2.scaleX * scaleX)];
                Cr = component3Line[0 | (x * component3.scaleX * scaleX)];

                R = clampTo8bit(Y + 1.402 * (Cr - 128));
                G = clampTo8bit(Y - 0.3441363 * (Cb - 128) - 0.71413636 * (Cr - 128));
                B = clampTo8bit(Y + 1.772 * (Cb - 128));
              }

              data[offset++] = R;
              data[offset++] = G;
              data[offset++] = B;
            }
          }
          break;
        case 4:
          if (!this.adobe)
            throw new Error('Unsupported color mode (4 components)');
          // The default transform for four components is false
          colorTransform = false;
          // The adobe transform marker overrides any previous setting
          if (this.adobe && this.adobe.transformCode)
            colorTransform = true;
          else if (typeof this.opts.colorTransform !== 'undefined')
            colorTransform = !!this.opts.colorTransform;

          component1 = this.components[0];
          component2 = this.components[1];
          component3 = this.components[2];
          component4 = this.components[3];
          for (y = 0; y < height; y++) {
            component1Line = component1.lines[0 | (y * component1.scaleY * scaleY)];
            component2Line = component2.lines[0 | (y * component2.scaleY * scaleY)];
            component3Line = component3.lines[0 | (y * component3.scaleY * scaleY)];
            component4Line = component4.lines[0 | (y * component4.scaleY * scaleY)];
            for (x = 0; x < width; x++) {
              if (!colorTransform) {
                C = component1Line[0 | (x * component1.scaleX * scaleX)];
                M = component2Line[0 | (x * component2.scaleX * scaleX)];
                Ye = component3Line[0 | (x * component3.scaleX * scaleX)];
                K = component4Line[0 | (x * component4.scaleX * scaleX)];
              } else {
                Y = component1Line[0 | (x * component1.scaleX * scaleX)];
                Cb = component2Line[0 | (x * component2.scaleX * scaleX)];
                Cr = component3Line[0 | (x * component3.scaleX * scaleX)];
                K = component4Line[0 | (x * component4.scaleX * scaleX)];

                C = 255 - clampTo8bit(Y + 1.402 * (Cr - 128));
                M = 255 - clampTo8bit(Y - 0.3441363 * (Cb - 128) - 0.71413636 * (Cr - 128));
                Ye = 255 - clampTo8bit(Y + 1.772 * (Cb - 128));
              }
              data[offset++] = 255-C;
              data[offset++] = 255-M;
              data[offset++] = 255-Ye;
              data[offset++] = 255-K;
            }
          }
          break;
        default:
          throw new Error('Unsupported color mode');
      }
      return data;
    },
    copyToImageData: function copyToImageData(imageData, formatAsRGBA) {
      var width = imageData.width, height = imageData.height;
      var imageDataArray = imageData.data;
      var data = this.getData(width, height);
      var i = 0, j = 0, x, y;
      var Y, K, C, M, R, G, B;
      switch (this.components.length) {
        case 1:
          for (y = 0; y < height; y++) {
            for (x = 0; x < width; x++) {
              Y = data[i++];

              imageDataArray[j++] = Y;
              imageDataArray[j++] = Y;
              imageDataArray[j++] = Y;
              if (formatAsRGBA) {
                imageDataArray[j++] = 255;
              }
            }
          }
          break;
        case 3:
          for (y = 0; y < height; y++) {
            for (x = 0; x < width; x++) {
              R = data[i++];
              G = data[i++];
              B = data[i++];

              imageDataArray[j++] = R;
              imageDataArray[j++] = G;
              imageDataArray[j++] = B;
              if (formatAsRGBA) {
                imageDataArray[j++] = 255;
              }
            }
          }
          break;
        case 4:
          for (y = 0; y < height; y++) {
            for (x = 0; x < width; x++) {
              C = data[i++];
              M = data[i++];
              Y = data[i++];
              K = data[i++];

              R = 255 - clampTo8bit(C * (1 - K / 255) + K);
              G = 255 - clampTo8bit(M * (1 - K / 255) + K);
              B = 255 - clampTo8bit(Y * (1 - K / 255) + K);

              imageDataArray[j++] = R;
              imageDataArray[j++] = G;
              imageDataArray[j++] = B;
              if (formatAsRGBA) {
                imageDataArray[j++] = 255;
              }
            }
          }
          break;
        default:
          throw new Error('Unsupported color mode');
      }
    }
  };


  // We cap the amount of memory used by jpeg-js to avoid unexpected OOMs from untrusted content.
  var totalBytesAllocated = 0;
  var maxMemoryUsageBytes = 0;
  function requestMemoryAllocation(increaseAmount) {
    increaseAmount = increaseAmount || 0;
    var totalMemoryImpactBytes = totalBytesAllocated + increaseAmount;
    if (totalMemoryImpactBytes > maxMemoryUsageBytes) {
      var exceededAmount = Math.ceil((totalMemoryImpactBytes - maxMemoryUsageBytes) / 1024 / 1024);
      throw new Error('maxMemoryUsageInMB limit exceeded by at least ' + exceededAmount + 'MB');
    }

    totalBytesAllocated = totalMemoryImpactBytes;
  }

  constructor.resetMaxMemoryUsage = function (maxMemoryUsageBytes_) {
    totalBytesAllocated = 0;
    maxMemoryUsageBytes = maxMemoryUsageBytes_;
  };

  constructor.getBytesAllocated = function () {
    return totalBytesAllocated;
  };

  function quantizeAndInverseAt(zz, zzOff, qt, dataOut, dataIn) {
    var v0, v1, v2, v3, v4, v5, v6, v7, t;
    var p = dataIn;
    var i;

    // dequant
    for (i = 0; i < 64; i++)
      p[i] = zz[zzOff + i] * qt[i];

    // inverse DCT on rows
    for (i = 0; i < 8; ++i) {
      var row = 8 * i;
      if (p[1 + row] == 0 && p[2 + row] == 0 && p[3 + row] == 0 &&
          p[4 + row] == 0 && p[5 + row] == 0 && p[6 + row] == 0 &&
          p[7 + row] == 0) {
        t = (dctSqrt2 * p[0 + row] + 512) >> 10;
        p[0 + row] = t; p[1 + row] = t; p[2 + row] = t; p[3 + row] = t;
        p[4 + row] = t; p[5 + row] = t; p[6 + row] = t; p[7 + row] = t;
        continue;
      }
      v0 = (dctSqrt2 * p[0 + row] + 128) >> 8;
      v1 = (dctSqrt2 * p[4 + row] + 128) >> 8;
      v2 = p[2 + row];
      v3 = p[6 + row];
      v4 = (dctSqrt1d2 * (p[1 + row] - p[7 + row]) + 128) >> 8;
      v7 = (dctSqrt1d2 * (p[1 + row] + p[7 + row]) + 128) >> 8;
      v5 = p[3 + row] << 4;
      v6 = p[5 + row] << 4;

      t = (v0 - v1 + 1) >> 1; v0 = (v0 + v1 + 1) >> 1; v1 = t;
      t = (v2 * dctSin6 + v3 * dctCos6 + 128) >> 8;
      v2 = (v2 * dctCos6 - v3 * dctSin6 + 128) >> 8; v3 = t;
      t = (v4 - v6 + 1) >> 1; v4 = (v4 + v6 + 1) >> 1; v6 = t;
      t = (v7 + v5 + 1) >> 1; v5 = (v7 - v5 + 1) >> 1; v7 = t;

      t = (v0 - v3 + 1) >> 1; v0 = (v0 + v3 + 1) >> 1; v3 = t;
      t = (v1 - v2 + 1) >> 1; v1 = (v1 + v2 + 1) >> 1; v2 = t;
      t = (v4 * dctSin3 + v7 * dctCos3 + 2048) >> 12;
      v4 = (v4 * dctCos3 - v7 * dctSin3 + 2048) >> 12; v7 = t;
      t = (v5 * dctSin1 + v6 * dctCos1 + 2048) >> 12;
      v5 = (v5 * dctCos1 - v6 * dctSin1 + 2048) >> 12; v6 = t;

      p[0 + row] = v0 + v7; p[7 + row] = v0 - v7;
      p[1 + row] = v1 + v6; p[6 + row] = v1 - v6;
      p[2 + row] = v2 + v5; p[5 + row] = v2 - v5;
      p[3 + row] = v3 + v4; p[4 + row] = v3 - v4;
    }

    // inverse DCT on columns
    for (i = 0; i < 8; ++i) {
      var col = i;
      if (p[1*8 + col] == 0 && p[2*8 + col] == 0 && p[3*8 + col] == 0 &&
          p[4*8 + col] == 0 && p[5*8 + col] == 0 && p[6*8 + col] == 0 &&
          p[7*8 + col] == 0) {
        t = (dctSqrt2 * dataIn[i + 0] + 8192) >> 14;
        p[0*8 + col] = t; p[1*8 + col] = t; p[2*8 + col] = t; p[3*8 + col] = t;
        p[4*8 + col] = t; p[5*8 + col] = t; p[6*8 + col] = t; p[7*8 + col] = t;
        continue;
      }
      v0 = (dctSqrt2 * p[0*8 + col] + 2048) >> 12;
      v1 = (dctSqrt2 * p[4*8 + col] + 2048) >> 12;
      v2 = p[2*8 + col];
      v3 = p[6*8 + col];
      v4 = (dctSqrt1d2 * (p[1*8 + col] - p[7*8 + col]) + 2048) >> 12;
      v7 = (dctSqrt1d2 * (p[1*8 + col] + p[7*8 + col]) + 2048) >> 12;
      v5 = p[3*8 + col];
      v6 = p[5*8 + col];

      t = (v0 - v1 + 1) >> 1; v0 = (v0 + v1 + 1) >> 1; v1 = t;
      t = (v2 * dctSin6 + v3 * dctCos6 + 2048) >> 12;
      v2 = (v2 * dctCos6 - v3 * dctSin6 + 2048) >> 12; v3 = t;
      t = (v4 - v6 + 1) >> 1; v4 = (v4 + v6 + 1) >> 1; v6 = t;
      t = (v7 + v5 + 1) >> 1; v5 = (v7 - v5 + 1) >> 1; v7 = t;

      t = (v0 - v3 + 1) >> 1; v0 = (v0 + v3 + 1) >> 1; v3 = t;
      t = (v1 - v2 + 1) >> 1; v1 = (v1 + v2 + 1) >> 1; v2 = t;
      t = (v4 * dctSin3 + v7 * dctCos3 + 2048) >> 12;
      v4 = (v4 * dctCos3 - v7 * dctSin3 + 2048) >> 12; v7 = t;
      t = (v5 * dctSin1 + v6 * dctCos1 + 2048) >> 12;
      v5 = (v5 * dctCos1 - v6 * dctSin1 + 2048) >> 12; v6 = t;

      p[0*8 + col] = v0 + v7; p[7*8 + col] = v0 - v7;
      p[1*8 + col] = v1 + v6; p[6*8 + col] = v1 - v6;
      p[2*8 + col] = v2 + v5; p[5*8 + col] = v2 - v5;
      p[3*8 + col] = v3 + v4; p[4*8 + col] = v3 - v4;
    }

    for (i = 0; i < 64; ++i) {
      var sample = 128 + ((p[i] + 8) >> 4);
      dataOut[i] = sample < 0 ? 0 : sample > 0xFF ? 0xFF : sample;
    }
  }

  function decodeScanFlat(data, offset, frame, components, resetInterval,
                          spectralStart, spectralEnd, successivePrev, successive, opts) {
    var mcusPerLine = frame.mcusPerLine;
    var progressive = frame.progressive;
    var startOffset = offset, bitsData = 0, bitsCount = 0;
    function readBit() {
      if (bitsCount > 0) {
        bitsCount--;
        return (bitsData >> bitsCount) & 1;
      }
      bitsData = data[offset++];
      if (bitsData == 0xFF) {
        var nextByte = data[offset++];
        if (nextByte) {
          throw new Error("unexpected marker: " + ((bitsData << 8) | nextByte).toString(16));
        }
      }
      bitsCount = 7;
      return bitsData >>> 7;
    }
    function decodeHuffman(tree) {
      var node = tree, bit;
      while ((bit = readBit()) !== null) {
        node = node[bit];
        if (typeof node === 'number') return node;
        if (typeof node !== 'object') throw new Error("invalid huffman sequence");
      }
      return null;
    }
    function receive(length) {
      var n = 0;
      while (length > 0) {
        var bit = readBit();
        if (bit === null) return;
        n = (n << 1) | bit;
        length--;
      }
      return n;
    }
    function receiveAndExtend(length) {
      var n = receive(length);
      if (n >= 1 << (length - 1)) return n;
      return n + (-1 << length) + 1;
    }
    function decodeBaselineAt(component, zz, base) {
      var t = decodeHuffman(component.huffmanTableDC);
      var diff = t === 0 ? 0 : receiveAndExtend(t);
      zz[base] = (component.pred += diff);
      var k = 1;
      while (k < 64) {
        var rs = decodeHuffman(component.huffmanTableAC);
        var s = rs & 15, r = rs >> 4;
        if (s === 0) {
          if (r < 15) break;
          k += 16;
          continue;
        }
        k += r;
        zz[base + dctZigZag[k]] = receiveAndExtend(s);
        k++;
      }
    }
    function decodeDCFirstAt(component, zz, base) {
      var t = decodeHuffman(component.huffmanTableDC);
      var diff = t === 0 ? 0 : (receiveAndExtend(t) << successive);
      zz[base] = (component.pred += diff);
    }
    function decodeDCSuccessiveAt(component, zz, base) {
      zz[base] |= readBit() << successive;
    }
    var eobrun = 0;
    function decodeACFirstAt(component, zz, base) {
      if (eobrun > 0) { eobrun--; return; }
      var k = spectralStart, e = spectralEnd;
      while (k <= e) {
        var rs = decodeHuffman(component.huffmanTableAC);
        var s = rs & 15, r = rs >> 4;
        if (s === 0) {
          if (r < 15) { eobrun = receive(r) + (1 << r) - 1; break; }
          k += 16;
          continue;
        }
        k += r;
        zz[base + dctZigZag[k]] = receiveAndExtend(s) * (1 << successive);
        k++;
      }
    }
    var successiveACState = 0, successiveACNextValue;
    function decodeACSuccessiveAt(component, zz, base) {
      var k = spectralStart, e = spectralEnd, r = 0;
      while (k <= e) {
        var z = base + dctZigZag[k];
        var direction = zz[z] < 0 ? -1 : 1;
        switch (successiveACState) {
        case 0:
          var rs = decodeHuffman(component.huffmanTableAC);
          var s = rs & 15; r = rs >> 4;
          if (s === 0) {
            if (r < 15) {
              eobrun = receive(r) + (1 << r);
              successiveACState = 4;
            } else {
              r = 16;
              successiveACState = 1;
            }
          } else {
            if (s !== 1) throw new Error("invalid ACn encoding");
            successiveACNextValue = receiveAndExtend(s);
            successiveACState = r ? 2 : 3;
          }
          continue;
        case 1:
        case 2:
          if (zz[z]) zz[z] += (readBit() << successive) * direction;
          else {
            r--;
            if (r === 0) successiveACState = successiveACState == 2 ? 3 : 0;
          }
          break;
        case 3:
          if (zz[z]) zz[z] += (readBit() << successive) * direction;
          else { zz[z] = successiveACNextValue << successive; successiveACState = 0; }
          break;
        case 4:
          if (zz[z]) zz[z] += (readBit() << successive) * direction;
          break;
        }
        k++;
      }
      if (successiveACState === 4) {
        eobrun--;
        if (eobrun === 0) successiveACState = 0;
      }
    }
    var componentsLength = components.length;
    var decodeFn = progressive
      ? (spectralStart === 0 ? (successivePrev === 0 ? decodeDCFirstAt : decodeDCSuccessiveAt)
          : (successivePrev === 0 ? decodeACFirstAt : decodeACSuccessiveAt))
      : decodeBaselineAt;

    var mcu = 0, marker, i, j, k, n, component, h, v;
    var mcuExpected = (componentsLength == 1)
      ? (components[0].blocksPerLine * components[0].blocksPerColumn)
      : (mcusPerLine * frame.mcusPerColumn);
    if (!resetInterval) resetInterval = mcuExpected;

    while (mcu < mcuExpected) {
      for (i = 0; i < componentsLength; i++) components[i].pred = 0;
      eobrun = 0;
      if (componentsLength == 1) {
        component = components[0];
        var stride1 = component.blocksPerLineForMcu;
        for (n = 0; n < resetInterval; n++) {
          var br1 = (mcu / component.blocksPerLine) | 0;
          var bc1 = mcu % component.blocksPerLine;
          if (br1 < component.blocksPerColumnForMcu) {
            decodeFn(component, component.blocksData, (br1 * stride1 + bc1) * 64);
          } else if (!opts.tolerantDecoding) {
            throw new Error("block out of range");
          }
          mcu++;
          if (mcu === mcuExpected) break;
        }
      } else {
        for (n = 0; n < resetInterval; n++) {
          var mcuRow = (mcu / mcusPerLine) | 0;
          var mcuCol = mcu % mcusPerLine;
          for (i = 0; i < componentsLength; i++) {
            component = components[i];
            h = component.h; v = component.v;
            var strideM = component.blocksPerLineForMcu;
            for (j = 0; j < v; j++) {
              var br = mcuRow * v + j;
              if (br >= component.blocksPerColumnForMcu) {
                if (opts.tolerantDecoding) continue;
                throw new Error("block out of range");
              }
              for (k = 0; k < h; k++) {
                var bc = mcuCol * h + k;
                decodeFn(component, component.blocksData, (br * strideM + bc) * 64);
              }
            }
          }
          mcu++;
          if (mcu === mcuExpected) break;
        }
      }
      if (mcu === mcuExpected) {
        do {
          if (data[offset] === 0xFF && data[offset + 1] !== 0x00) break;
          offset += 1;
        } while (offset < data.length - 2);
      }
      bitsCount = 0;
      marker = (data[offset] << 8) | data[offset + 1];
      if (marker < 0xFF00) throw new Error("marker was not found");
      if (marker >= 0xFFD0 && marker <= 0xFFD7) offset += 2;
      else break;
    }
    return offset - startOffset;
  }

  function writeScaledRowFromStrips(outArr, formatAsRGBA, outW, dy, origY, mcuRowTopY,
                                    orderedComps, strips, stripStrides, srcXTables,
                                    colorTransform, adobe) {
    var ch = formatAsRGBA ? 4 : 3;
    var dstOff = dy * outW * ch;
    var nComp = orderedComps.length;
    var localY = origY - mcuRowTopY;
    var x, Y, Cb, Cr, C, M, Ye, K, R, G, B;
    if (nComp === 1) {
      var s0 = strips[0];
      var yOff0 = ((localY * orderedComps[0].scaleY) | 0) * stripStrides[0];
      var xT0 = srcXTables[0];
      for (x = 0; x < outW; x++) {
        Y = s0[yOff0 + xT0[x]];
        outArr[dstOff++] = Y; outArr[dstOff++] = Y; outArr[dstOff++] = Y;
        if (formatAsRGBA) outArr[dstOff++] = 255;
      }
    } else if (nComp === 3) {
      var sy = strips[0], scb = strips[1], scr = strips[2];
      var oy0 = ((localY * orderedComps[0].scaleY) | 0) * stripStrides[0];
      var oy1 = ((localY * orderedComps[1].scaleY) | 0) * stripStrides[1];
      var oy2 = ((localY * orderedComps[2].scaleY) | 0) * stripStrides[2];
      var xt0 = srcXTables[0], xt1 = srcXTables[1], xt2 = srcXTables[2];
      if (!colorTransform) {
        for (x = 0; x < outW; x++) {
          outArr[dstOff++] = sy[oy0 + xt0[x]];
          outArr[dstOff++] = scb[oy1 + xt1[x]];
          outArr[dstOff++] = scr[oy2 + xt2[x]];
          if (formatAsRGBA) outArr[dstOff++] = 255;
        }
      } else {
        for (x = 0; x < outW; x++) {
          Y = sy[oy0 + xt0[x]];
          Cb = scb[oy1 + xt1[x]];
          Cr = scr[oy2 + xt2[x]];
          R = clampTo8bit(Y + 1.402 * (Cr - 128));
          G = clampTo8bit(Y - 0.3441363 * (Cb - 128) - 0.71413636 * (Cr - 128));
          B = clampTo8bit(Y + 1.772 * (Cb - 128));
          outArr[dstOff++] = R; outArr[dstOff++] = G; outArr[dstOff++] = B;
          if (formatAsRGBA) outArr[dstOff++] = 255;
        }
      }
    } else if (nComp === 4) {
      if (!adobe) throw new Error('Unsupported color mode (4 components)');
      var sC = strips[0], sM = strips[1], sY = strips[2], sK = strips[3];
      var o0 = ((localY * orderedComps[0].scaleY) | 0) * stripStrides[0];
      var o1 = ((localY * orderedComps[1].scaleY) | 0) * stripStrides[1];
      var o2 = ((localY * orderedComps[2].scaleY) | 0) * stripStrides[2];
      var o3 = ((localY * orderedComps[3].scaleY) | 0) * stripStrides[3];
      var tx0 = srcXTables[0], tx1 = srcXTables[1], tx2 = srcXTables[2], tx3 = srcXTables[3];
      for (x = 0; x < outW; x++) {
        if (!colorTransform) {
          C = sC[o0 + tx0[x]]; M = sM[o1 + tx1[x]]; Ye = sY[o2 + tx2[x]]; K = sK[o3 + tx3[x]];
        } else {
          Y = sC[o0 + tx0[x]]; Cb = sM[o1 + tx1[x]]; Cr = sY[o2 + tx2[x]]; K = sK[o3 + tx3[x]];
          C = 255 - clampTo8bit(Y + 1.402 * (Cr - 128));
          M = 255 - clampTo8bit(Y - 0.3441363 * (Cb - 128) - 0.71413636 * (Cr - 128));
          Ye = 255 - clampTo8bit(Y + 1.772 * (Cb - 128));
        }
        C = 255 - C; M = 255 - M; Ye = 255 - Ye; K = 255 - K;
        outArr[dstOff++] = 255 - clampTo8bit(C * (1 - K / 255) + K);
        outArr[dstOff++] = 255 - clampTo8bit(M * (1 - K / 255) + K);
        outArr[dstOff++] = 255 - clampTo8bit(Ye * (1 - K / 255) + K);
        if (formatAsRGBA) outArr[dstOff++] = 255;
      }
    }
  }

  function decodeScaledInternal(jpegData, opts, isAsync) {
    var data = new Uint8Array(jpegData);
    var offset = 0, length = data.length;
    var maxResolutionInPixels = opts.maxResolutionInMP * 1000 * 1000;
    constructor.resetMaxMemoryUsage(opts.maxMemoryUsageInMB * 1024 * 1024);

    function readUint16() {
      var v = (data[offset] << 8) | data[offset + 1];
      offset += 2;
      return v;
    }
    function readDataBlock() {
      var len = readUint16();
      var arr = data.subarray(offset, offset + len - 2);
      offset += arr.length;
      return arr;
    }

    function initFrameGeometry(frame) {
      var maxH = 1, maxV = 1, cid, c;
      for (cid in frame.components) {
        if (frame.components.hasOwnProperty(cid)) {
          c = frame.components[cid];
          if (maxH < c.h) maxH = c.h;
          if (maxV < c.v) maxV = c.v;
        }
      }
      var mcusPerLine = Math.ceil(frame.samplesPerLine / 8 / maxH);
      var mcusPerColumn = Math.ceil(frame.scanLines / 8 / maxV);
      for (cid in frame.components) {
        if (frame.components.hasOwnProperty(cid)) {
          c = frame.components[cid];
          c.blocksPerLine = Math.ceil(Math.ceil(frame.samplesPerLine / 8) * c.h / maxH);
          c.blocksPerColumn = Math.ceil(Math.ceil(frame.scanLines / 8) * c.v / maxV);
          c.blocksPerLineForMcu = mcusPerLine * c.h;
          c.blocksPerColumnForMcu = mcusPerColumn * c.v;
          c.scaleX = c.h / maxH;
          c.scaleY = c.v / maxV;
        }
      }
      frame.maxH = maxH;
      frame.maxV = maxV;
      frame.mcusPerLine = mcusPerLine;
      frame.mcusPerColumn = mcusPerColumn;
    }

    function allocateFlatBlocks(frame) {
      if (frame.blocksAllocated) return;
      for (var cid in frame.components) {
        if (frame.components.hasOwnProperty(cid)) {
          var c = frame.components[cid];
          var count = c.blocksPerColumnForMcu * c.blocksPerLineForMcu;
          requestMemoryAllocation(count * 128); // Int16Array(64) = 128 bytes/block, zero per-block JS objects
          c.blocksData = new Int16Array(count * 64);
        }
      }
      frame.blocksAllocated = true;
    }

    var jfif = null, adobe = null, exifBuffer = null, comments = [];
    var frame = null, frames = [], resetInterval = 0;
    var quantizationTables = [], huffmanTablesAC = [], huffmanTablesDC = [];
    var malformedDataOffset = -1;
    var streamedImage = null;

    var fileMarker = readUint16();
    if (fileMarker != 0xFFD8) throw new Error("SOI not found");
    fileMarker = readUint16();

    function buildOutputContext(frm) {
      var origW = frm.samplesPerLine, origH = frm.scanLines;
      var maxSide = opts.maxSide > 0 ? opts.maxSide : Math.max(origW, origH);
      var outW = origW, outH = origH;
      if (origW > maxSide || origH > maxSide) {
        var sc = maxSide / Math.max(origW, origH);
        outW = Math.max(1, Math.round(origW * sc));
        outH = Math.max(1, Math.round(origH * sc));
      }
      var channels = opts.formatAsRGBA ? 4 : 3;
      var bytesNeeded = outW * outH * channels;
      requestMemoryAllocation(bytesNeeded);
      var outArr = opts.useTArray ? new Uint8Array(bytesNeeded) : Buffer.allocUnsafe(bytesNeeded);

      var orderedComps = [];
      var strips = [];
      var stripStrides = [];
      var srcXTables = [];
      var scaleX = origW / outW;
      var singleComp = frm.componentsOrder.length === 1;
      for (var ci = 0; ci < frm.componentsOrder.length; ci++) {
        var comp = frm.components[frm.componentsOrder[ci]];
        comp.quantizationTable = quantizationTables[comp.quantizationIdx];
        orderedComps.push(comp);
        var effH = singleComp ? 1 : comp.h;
        var effV = singleComp ? 1 : comp.v;
        var stride = (singleComp ? comp.blocksPerLine : comp.blocksPerLineForMcu) * 8;
        var stripH = effV * 8;
        strips.push(new Uint8Array(stride * stripH));
        stripStrides.push(stride);
        var xt = new Int32Array(outW);
        var csx = (singleComp ? 1 : comp.scaleX) * scaleX;
        for (var x = 0; x < outW; x++) {
          var sx = (x * csx) | 0;
          if (sx >= stride) sx = stride - 1;
          xt[x] = sx;
        }
        srcXTables.push(xt);
      }

      var colorTransform = orderedComps.length === 3;
      if (adobe && adobe.transformCode) colorTransform = true;
      else if (typeof opts.colorTransform !== 'undefined') colorTransform = !!opts.colorTransform;

      return {
        origW: origW, origH: origH, outW: outW, outH: outH,
        outArr: outArr, orderedComps: orderedComps,
        strips: strips, stripStrides: stripStrides, srcXTables: srcXTables,
        colorTransform: colorTransform, singleComp: singleComp
      };
    }

    function runStreamingBaselineScan(frm, scanComps, scanStartOffset) {
      var ctx = buildOutputContext(frm);
      var outW = ctx.outW, outH = ctx.outH, origH = ctx.origH;
      var scaleY = origH / outH;
      var singleComp = ctx.singleComp;
      var rowMcus = singleComp ? scanComps[0].blocksPerLine : frm.mcusPerLine;
      var colMcus = singleComp ? scanComps[0].blocksPerColumn : frm.mcusPerColumn;
      var mcuH = singleComp ? 8 : (frm.maxV * 8);
      var mcuExpected = rowMcus * colMcus;
      var rstInt = resetInterval || mcuExpected;

      // Map scan order -> frame component order strip index
      var scanStripIdx = [];
      for (var si = 0; si < scanComps.length; si++) {
        scanStripIdx.push(ctx.orderedComps.indexOf(scanComps[si]));
      }

      var pos = scanStartOffset;
      var bitsData = 0, bitsCount = 0;
      function readBit() {
        if (bitsCount > 0) { bitsCount--; return (bitsData >> bitsCount) & 1; }
        bitsData = data[pos++];
        if (bitsData == 0xFF) {
          var nb = data[pos++];
          if (nb) {
            if (opts.tolerantDecoding) { pos -= 2; return 0; }
            throw new Error("unexpected marker: " + ((bitsData << 8) | nb).toString(16));
          }
        }
        bitsCount = 7;
        return bitsData >>> 7;
      }
      function decodeHuffman(tree) {
        var node = tree, bit;
        while ((bit = readBit()) !== null) {
          node = node[bit];
          if (typeof node === 'number') return node;
          if (typeof node !== 'object') throw new Error("invalid huffman sequence");
        }
        return null;
      }
      function receive(len) {
        var n = 0;
        while (len > 0) { n = (n << 1) | readBit(); len--; }
        return n;
      }
      function receiveAndExtend(len) {
        var n = receive(len);
        return n >= (1 << (len - 1)) ? n : (n + (-1 << len) + 1);
      }

      var zz = new Int32Array(64);
      var R = new Int32Array(64);
      var rOut = new Uint8Array(64);

      function decodeBaselineReusable(comp) {
        for (var zi = 0; zi < 64; zi++) zz[zi] = 0;
        var t = decodeHuffman(comp.huffmanTableDC);
        var diff = t === 0 ? 0 : receiveAndExtend(t);
        zz[0] = (comp.pred += diff);
        var k = 1;
        while (k < 64) {
          var rs = decodeHuffman(comp.huffmanTableAC);
          var s = rs & 15, r = rs >> 4;
          if (s === 0) {
            if (r < 15) break;
            k += 16;
            continue;
          }
          k += r;
          if (k >= 64) break;
          zz[dctZigZag[k]] = receiveAndExtend(s);
          k++;
        }
      }

      var mcu = 0;
      var mcuInInterval = 0;
      var nextDy = 0;
      var stopScan = false;
      for (var c0 = 0; c0 < scanComps.length; c0++) scanComps[c0].pred = 0;

      function processMcuRow(mcuRow) {
        if (stopScan) return;
        for (var mcuCol = 0; mcuCol < rowMcus; mcuCol++) {
          if (mcuInInterval === rstInt && mcu < mcuExpected) {
            bitsCount = 0;
            var mk = (data[pos] << 8) | data[pos + 1];
            if (mk >= 0xFFD0 && mk <= 0xFFD7) {
              pos += 2;
              for (var ri = 0; ri < scanComps.length; ri++) scanComps[ri].pred = 0;
              mcuInInterval = 0;
            } else if (mk >= 0xFF00) {
              stopScan = true;
              break;
            }
          }

          for (var ci = 0; ci < scanComps.length; ci++) {
            var comp = scanComps[ci];
            var stIdx = scanStripIdx[ci];
            var strip = ctx.strips[stIdx];
            var stride = ctx.stripStrides[stIdx];
            var effH = singleComp ? 1 : comp.h;
            var effV = singleComp ? 1 : comp.v;
            var qt = comp.quantizationTable;
            for (var bj = 0; bj < effV; bj++) {
              for (var bk = 0; bk < effH; bk++) {
                decodeBaselineReusable(comp);
                quantizeAndInverseAt(zz, 0, qt, rOut, R);
                var baseRow = bj << 3;
                var baseCol = (mcuCol * effH + bk) << 3;
                var pOff = 0;
                for (var py = 0; py < 8; py++) {
                  var rowStart = (baseRow + py) * stride + baseCol;
                  for (var px = 0; px < 8; px++) {
                    strip[rowStart + px] = rOut[pOff++];
                  }
                }
              }
            }
          }
          mcu++;
          mcuInInterval++;
        }

        // Flush all output rows that map into this MCU row
        var rowTopY = mcuRow * mcuH;
        var rowBotY = rowTopY + mcuH;
        while (nextDy < outH) {
          var origY = (nextDy * scaleY) | 0;
          if (origY >= rowBotY && mcuRow + 1 < colMcus) break;
          if (origY >= origH) origY = origH - 1;
          var clampedY = origY < rowTopY ? rowTopY : (origY >= rowBotY ? rowBotY - 1 : origY);
          writeScaledRowFromStrips(
            ctx.outArr, opts.formatAsRGBA, outW, nextDy, clampedY, rowTopY,
            ctx.orderedComps, ctx.strips, ctx.stripStrides, ctx.srcXTables,
            ctx.colorTransform, adobe
          );
          nextDy++;
        }
      }

      function finalizeScan() {
        while (pos < data.length - 2) {
          if (data[pos] === 0xFF && data[pos + 1] !== 0x00) break;
          pos++;
        }
        offset = pos;
        var image = {
          width: outW,
          height: outH,
          origWidth: ctx.origW,
          origHeight: ctx.origH,
          exifBuffer: exifBuffer,
          data: ctx.outArr
        };
        if (comments.length > 0) image.comments = comments;
        return image;
      }

      if (!isAsync) {
        for (var mr = 0; mr < colMcus; mr++) {
          processMcuRow(mr);
        }
        return finalizeScan();
      }

      var curRow = 0;
      var ROWS_PER_TICK = 16;
      return new Promise(function (resolve, reject) {
        function step() {
          try {
            var end = Math.min(colMcus, curRow + ROWS_PER_TICK);
            for (; curRow < end; curRow++) {
              processMcuRow(curRow);
            }
            if (curRow < colMcus && !stopScan) {
              setImmediate(step);
            } else {
              resolve(finalizeScan());
            }
          } catch (err) {
            reject(err);
          }
        }
        step();
      });
    }

    function renderFlatProgressiveToImage(frm) {
      var ctx = buildOutputContext(frm);
      var outW = ctx.outW, outH = ctx.outH, origH = ctx.origH;
      var scaleY = origH / outH;
      var singleComp = ctx.singleComp;
      var rowMcus = singleComp ? ctx.orderedComps[0].blocksPerLine : frm.mcusPerLine;
      var colMcus = singleComp ? ctx.orderedComps[0].blocksPerColumn : frm.mcusPerColumn;
      var mcuH = singleComp ? 8 : (frm.maxV * 8);
      var R = new Int32Array(64);
      var rOut = new Uint8Array(64);
      var nextDy = 0;

      function processRow(mcuRow) {
        var rowTopY = mcuRow * mcuH;
        var rowBotY = rowTopY + mcuH;
        // Skip IDCT for MCU rows that contribute zero output rows!
        if (nextDy >= outH) return;
        var firstOrigY = (nextDy * scaleY) | 0;
        if (firstOrigY >= rowBotY && mcuRow + 1 < colMcus) return;

        for (var ci = 0; ci < ctx.orderedComps.length; ci++) {
          var comp = ctx.orderedComps[ci];
          var strip = ctx.strips[ci];
          var stride = ctx.stripStrides[ci];
          var effH = singleComp ? 1 : comp.h;
          var effV = singleComp ? 1 : comp.v;
          var qt = comp.quantizationTable;
          var bStride = comp.blocksPerLineForMcu;
          var bData = comp.blocksData;
          for (var bj = 0; bj < effV; bj++) {
            var br = mcuRow * effV + bj;
            if (br >= comp.blocksPerColumnForMcu) continue;
            var baseRow = bj << 3;
            for (var bc = 0; bc < comp.blocksPerLine; bc++) {
              quantizeAndInverseAt(bData, (br * bStride + bc) * 64, qt, rOut, R);
              var baseCol = bc << 3;
              var pOff = 0;
              for (var py = 0; py < 8; py++) {
                var rowStart = (baseRow + py) * stride + baseCol;
                for (var px = 0; px < 8; px++) {
                  strip[rowStart + px] = rOut[pOff++];
                }
              }
            }
          }
        }

        while (nextDy < outH) {
          var origY = (nextDy * scaleY) | 0;
          if (origY >= rowBotY && mcuRow + 1 < colMcus) break;
          if (origY >= origH) origY = origH - 1;
          var clampedY = origY < rowTopY ? rowTopY : (origY >= rowBotY ? rowBotY - 1 : origY);
          writeScaledRowFromStrips(
            ctx.outArr, opts.formatAsRGBA, outW, nextDy, clampedY, rowTopY,
            ctx.orderedComps, ctx.strips, ctx.stripStrides, ctx.srcXTables,
            ctx.colorTransform, adobe
          );
          nextDy++;
        }
      }

      function finishProg() {
        var image = {
          width: outW,
          height: outH,
          origWidth: ctx.origW,
          origHeight: ctx.origH,
          exifBuffer: exifBuffer,
          data: ctx.outArr
        };
        if (comments.length > 0) image.comments = comments;
        return image;
      }

      if (!isAsync) {
        for (var mr = 0; mr < colMcus; mr++) processRow(mr);
        return finishProg();
      }
      var curRow = 0;
      return new Promise(function (resolve, reject) {
        function step() {
          try {
            var end = Math.min(colMcus, curRow + 16);
            for (; curRow < end; curRow++) processRow(curRow);
            if (curRow < colMcus) setImmediate(step);
            else resolve(finishProg());
          } catch (err) {
            reject(err);
          }
        }
        step();
      });
    }

    while (fileMarker != 0xFFD9 && offset < length) {
      var i, j;
      switch (fileMarker) {
        case 0xFF00: break;
        case 0xFFE0: case 0xFFE1: case 0xFFE2: case 0xFFE3:
        case 0xFFE4: case 0xFFE5: case 0xFFE6: case 0xFFE7:
        case 0xFFE8: case 0xFFE9: case 0xFFEA: case 0xFFEB:
        case 0xFFEC: case 0xFFED: case 0xFFEE: case 0xFFEF:
        case 0xFFFE:
          var appData = readDataBlock();
          if (fileMarker === 0xFFFE) {
            comments.push(String.fromCharCode.apply(null, appData));
          }
          if (fileMarker === 0xFFE0 && appData[0] === 0x4A && appData[1] === 0x46 &&
              appData[2] === 0x49 && appData[3] === 0x46 && appData[4] === 0) {
            jfif = { version: { major: appData[5], minor: appData[6] } };
          }
          if (fileMarker === 0xFFE1 && appData[0] === 0x45 && appData[1] === 0x78 &&
              appData[2] === 0x69 && appData[3] === 0x66 && appData[4] === 0) {
            exifBuffer = appData.subarray(5, appData.length);
          }
          if (fileMarker === 0xFFEE && appData[0] === 0x41 && appData[1] === 0x64 &&
              appData[2] === 0x6F && appData[3] === 0x62 && appData[4] === 0x65 && appData[5] === 0) {
            adobe = { transformCode: appData[11] };
          }
          break;

        case 0xFFDB:
          var qLen = readUint16();
          var qEnd = qLen + offset - 2;
          while (offset < qEnd) {
            var qSpec = data[offset++];
            var qTbl = new Int32Array(64);
            if ((qSpec >> 4) === 0) {
              for (j = 0; j < 64; j++) qTbl[dctZigZag[j]] = data[offset++];
            } else if ((qSpec >> 4) === 1) {
              for (j = 0; j < 64; j++) qTbl[dctZigZag[j]] = readUint16();
            } else {
              throw new Error("DQT: invalid table spec");
            }
            quantizationTables[qSpec & 15] = qTbl;
          }
          break;

        case 0xFFC0: case 0xFFC1: case 0xFFC2:
          readUint16();
          frame = {};
          frame.extended = (fileMarker === 0xFFC1);
          frame.progressive = (fileMarker === 0xFFC2);
          frame.precision = data[offset++];
          frame.scanLines = readUint16();
          frame.samplesPerLine = readUint16();
          frame.components = {};
          frame.componentsOrder = [];
          frame.blocksAllocated = false;
          var pixelsInFrame = frame.scanLines * frame.samplesPerLine;
          if (pixelsInFrame > maxResolutionInPixels) {
            throw new Error("Image resolution exceeds supported limit");
          }
          var compCnt = data[offset++];
          for (i = 0; i < compCnt; i++) {
            var cid = data[offset];
            var ch = data[offset + 1] >> 4;
            var cv = data[offset + 1] & 15;
            var qid = data[offset + 2];
            if (ch <= 0 || cv <= 0) throw new Error("Invalid sampling factor");
            frame.componentsOrder.push(cid);
            frame.components[cid] = { h: ch, v: cv, quantizationIdx: qid };
            offset += 3;
          }
          initFrameGeometry(frame);
          frames.push(frame);
          break;

        case 0xFFC4:
          var hLen = readUint16();
          for (i = 2; i < hLen;) {
            var hSpec = data[offset++];
            var codeLengths = new Uint8Array(16);
            var sum = 0;
            for (j = 0; j < 16; j++, offset++) sum += (codeLengths[j] = data[offset]);
            var hVals = new Uint8Array(sum);
            for (j = 0; j < sum; j++, offset++) hVals[j] = data[offset];
            i += 17 + sum;
            ((hSpec >> 4) === 0 ? huffmanTablesDC : huffmanTablesAC)[hSpec & 15] =
              buildHuffmanTable(codeLengths, hVals);
          }
          break;

        case 0xFFDD:
          readUint16();
          resetInterval = readUint16();
          break;

        case 0xFFDC:
          readUint16();
          readUint16();
          break;

        case 0xFFDA:
          readUint16();
          var selCnt = data[offset++];
          var scanComps = [];
          for (i = 0; i < selCnt; i++) {
            var sc = frame.components[data[offset++]];
            var ts = data[offset++];
            sc.huffmanTableDC = huffmanTablesDC[ts >> 4];
            sc.huffmanTableAC = huffmanTablesAC[ts & 15];
            scanComps.push(sc);
          }
          var ss = data[offset++];
          var se = data[offset++];
          var sa = data[offset++];

          // Fast zero-block-memory streaming path for baseline / extended single-scan JPEGs!
          if (!frame.progressive && !frame.blocksAllocated &&
              scanComps.length === frame.componentsOrder.length &&
              (scanComps.length === 1 || scanComps.length === 3 || scanComps.length === 4)) {
            streamedImage = runStreamingBaselineScan(frame, scanComps, offset);
            return streamedImage;
          }

          allocateFlatBlocks(frame);
          var consumed = decodeScanFlat(
            data, offset, frame, scanComps, resetInterval,
            ss, se, sa >> 4, sa & 15, opts
          );
          offset += consumed;
          break;

        case 0xFFFF:
          if (data[offset] !== 0xFF) offset--;
          break;

        default:
          if (data[offset - 3] == 0xFF && data[offset - 2] >= 0xC0 && data[offset - 2] <= 0xFE) {
            offset -= 3;
            break;
          } else if (fileMarker === 0xE0 || fileMarker == 0xE1) {
            if (malformedDataOffset !== -1) {
              throw new Error("malformed JPEG APP marker");
            }
            malformedDataOffset = offset - 1;
            var nextOff = readUint16();
            if (data[offset + nextOff - 2] === 0xFF) {
              offset += nextOff - 2;
              break;
            }
          }
          throw new Error("unknown JPEG marker " + fileMarker.toString(16));
      }
      fileMarker = readUint16();
    }

    if (frames.length != 1) throw new Error("only single frame JPEGs supported");
    return renderFlatProgressiveToImage(frame);
  }

  constructor.decodeScaledInternal = decodeScaledInternal;
  constructor.requestMemoryAllocation = requestMemoryAllocation;

  return constructor;
})();

if (typeof module !== 'undefined') {
	module.exports = decode;
	module.exports.decode = decode;
	module.exports.decodeScaled = decodeScaled;
	module.exports.decodeScaledAsync = decodeScaledAsync;
} else if (typeof window !== 'undefined') {
	window['jpeg-js'] = window['jpeg-js'] || {};
	window['jpeg-js'].decode = decode;
	window['jpeg-js'].decodeScaled = decodeScaled;
	window['jpeg-js'].decodeScaledAsync = decodeScaledAsync;
}

function decode(jpegData, userOpts) {
  userOpts = userOpts || {};
  var defaultOpts = {
    // "undefined" means "Choose whether to transform colors based on the image’s color model."
    colorTransform: undefined,
    useTArray: false,
    formatAsRGBA: true,
    tolerantDecoding: true,
    maxResolutionInMP: 100, // Don't decode more than 100 megapixels
    maxMemoryUsageInMB: 512 // Don't decode if memory footprint is more than 512MB
  };

  var opts = Object.assign({}, defaultOpts, userOpts);
  var arr = new Uint8Array(jpegData);
  var decoder = new JpegImage();
  decoder.opts = opts;
  JpegImage.resetMaxMemoryUsage(opts.maxMemoryUsageInMB * 1024 * 1024);
  decoder.parse(arr);

  var channels = (opts.formatAsRGBA) ? 4 : 3;
  var bytesNeeded = decoder.width * decoder.height * channels;
  try {
    JpegImage.requestMemoryAllocation(bytesNeeded);
    var image = {
      width: decoder.width,
      height: decoder.height,
      origWidth: decoder.width,
      origHeight: decoder.height,
      exifBuffer: decoder.exifBuffer,
      data: opts.useTArray ?
        new Uint8Array(bytesNeeded) :
        Buffer.alloc(bytesNeeded)
    };
    if (decoder.comments.length > 0) {
      image['comments'] = decoder.comments;
    }
  } catch (err) {
    if (err instanceof RangeError) {
      throw new Error('Could not allocate enough memory for the image. Required: ' + bytesNeeded);
    }
    if (err instanceof ReferenceError) {
      if (err.message === 'Buffer is not defined') {
        throw new Error('Buffer is not globally defined in this environment. Consider setting useTArray to true');
      }
    }
    throw err;
  }

  decoder.copyToImageData(image, opts.formatAsRGBA);

  return image;
}

function decodeScaled(jpegData, userOpts) {
  userOpts = userOpts || {};
  var defaultOpts = {
    colorTransform: undefined,
    useTArray: false,
    formatAsRGBA: true,
    tolerantDecoding: true,
    maxResolutionInMP: 120,
    maxMemoryUsageInMB: 110,
    maxSide: 1920
  };
  var opts = Object.assign({}, defaultOpts, userOpts);
  return JpegImage.decodeScaledInternal(jpegData, opts, false);
}

function decodeScaledAsync(jpegData, userOpts) {
  userOpts = userOpts || {};
  var defaultOpts = {
    colorTransform: undefined,
    useTArray: false,
    formatAsRGBA: true,
    tolerantDecoding: true,
    maxResolutionInMP: 120,
    maxMemoryUsageInMB: 110,
    maxSide: 1920
  };
  var opts = Object.assign({}, defaultOpts, userOpts);
  try {
    return Promise.resolve(JpegImage.decodeScaledInternal(jpegData, opts, true));
  } catch (err) {
    return Promise.reject(err);
  }
}
