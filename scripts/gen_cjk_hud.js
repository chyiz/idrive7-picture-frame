#!/usr/bin/env node
'use strict';
/**
 * gen_cjk_hud.js - Generates compact CJK glyph atlas (apps/picture_frame/lib/cjk_hud.json)
 * matching inter_hud.json's exact schema and baseline convention for mgu-render OP.GLYPHS.
 *
 * Collects every non-ASCII character used by HUD / Crop Editor strings in locales/zh-CN.json
 * (runtime keys starting with "hud." or "view."), rasterizes them cleanly via macOS CoreText
 * (Noto Sans CJK SC Regular 23px for hint text, Medium 25px for all HUD titles/buttons/labels,
 * SIL Open Font License 1.1), packs tightly into 512px-wide lossless 8-bit alpha atlases,
 * and compresses with zlib level 9 (< 40 KB total).
 */

var fs = require('fs');
var os = require('os');
var path = require('path');
var zlib = require('zlib');
var cp = require('child_process');

var REPO_ROOT = path.resolve(__dirname, '..');
var LOCALE_PATH = path.join(REPO_ROOT, 'apps', 'picture_frame', 'locales', 'zh-CN.json');
var OUT_PATH = path.join(REPO_ROOT, 'apps', 'picture_frame', 'lib', 'cjk_hud.json');

var REG_KEYS = ['hud.tapHide', 'hud.hintDock', 'hud.hintFingers', 'hud.hintDrag'];
var EXTRA_PUNCT = '·：';

function collectCharSets() {
    var cat = JSON.parse(fs.readFileSync(LOCALE_PATH, 'utf8'));
    var rt = cat.runtime || {};
    var regSet = Object.create(null);
    var allSet = Object.create(null);
    var addTo = function (target, s) {
        for (var i = 0; i < s.length; i++) {
            var code = s.charCodeAt(i);
            if (code > 127) target[code] = s[i];
        }
    };
    Object.keys(rt).forEach(function (k) {
        if (k.indexOf('hud.') === 0 || k.indexOf('view.') === 0) {
            addTo(allSet, String(rt[k]));
            if (REG_KEYS.indexOf(k) >= 0) {
                addTo(regSet, String(rt[k]));
            }
        }
    });
    addTo(regSet, EXTRA_PUNCT);
    addTo(allSet, EXTRA_PUNCT);
    var toStr = function (map) {
        return Object.keys(map).map(Number).sort(function (a, b) { return a - b; })
            .map(function (c) { return map[c]; }).join('');
    };
    return {
        reg: toStr(regSet),
        all: toStr(allSet)
    };
}

function findFontFile(candidates) {
    for (var i = 0; i < candidates.length; i++) {
        if (fs.existsSync(candidates[i])) return candidates[i];
    }
    return '';
}

var SWIFT_RASTERIZER = [
    'import Foundation',
    'import CoreText',
    'import CoreGraphics',
    '',
    'let args = CommandLine.arguments',
    'guard args.count >= 5 else {',
    '    fputs("Usage: rasterize <fontPathOrName> <size> <charsFile> <outJson>\\n", stderr)',
    '    exit(2)',
    '}',
    'let fontSpec = args[1]',
    'let fontSize = CGFloat(Double(args[2]) ?? 24.0)',
    'let charsStr = try String(contentsOfFile: args[3], encoding: .utf8)',
    'let outPath = args[4]',
    '',
    'func loadFont(_ spec: String, size: CGFloat) -> CTFont {',
    '    if FileManager.default.fileExists(atPath: spec) {',
    '        let url = URL(fileURLWithPath: spec) as CFURL',
    '        if let arr = CTFontManagerCreateFontDescriptorsFromURL(url) as? [CTFontDescriptor], let desc = arr.first {',
    '            return CTFontCreateWithFontDescriptor(desc, size, nil)',
    '        }',
    '    }',
    '    return CTFontCreateWithName(spec as CFString, size, nil)',
    '}',
    '',
    'let font = loadFont(fontSpec, size: fontSize)',
    'let ascent = Int(ceil(CTFontGetAscent(font)))',
    'let descent = Int(ceil(CTFontGetDescent(font)))',
    'let cs = CGColorSpaceCreateDeviceGray()',
    'let pad = 1',
    'let atlasW = 512',
    'let boxW = Int(ceil(fontSize * 2.0)) + 24',
    'let boxH = Int(ceil(fontSize * 2.0)) + 24',
    'let penX = 12',
    'let baseFromBottom = Int(ceil(fontSize * 0.5)) + 10',
    'let baseRow = boxH - baseFromBottom',
    '',
    'struct GlyphItem {',
    '    let code: Int',
    '    let w: Int',
    '    let h: Int',
    '    let ox: Int',
    '    let oy: Int',
    '    let adv: Double',
    '    let pixels: [UInt8]',
    '}',
    '',
    'var items: [GlyphItem] = []',
    'for scalar in charsStr.unicodeScalars {',
    '    let ch = String(scalar)',
    '    let code = Int(scalar.value)',
    '    var uni = UniChar(scalar.value)',
    '    var glyph: CGGlyph = 0',
    '    let found = CTFontGetGlyphsForCharacters(font, &uni, &glyph, 1)',
    '    var advSize = CGSize.zero',
    '    if found {',
    '        CTFontGetAdvancesForGlyphs(font, .horizontal, &glyph, &advSize, 1)',
    '    }',
    '    let adv = found ? Double(advSize.width) : Double(fontSize)',
    '    var buf = [UInt8](repeating: 0, count: boxW * boxH)',
    '    buf.withUnsafeMutableBytes { rawPtr in',
    '        guard let ctx = CGContext(data: rawPtr.baseAddress, width: boxW, height: boxH, bitsPerComponent: 8, bytesPerRow: boxW, space: cs, bitmapInfo: 0) else { return }',
    '        ctx.setAllowsAntialiasing(true)',
    '        ctx.setShouldAntialias(true)',
    '        ctx.setAllowsFontSmoothing(false)',
    '        ctx.setShouldSmoothFonts(false)',
    '        ctx.setAllowsFontSubpixelPositioning(true)',
    '        ctx.setShouldSubpixelPositionFonts(true)',
    '        ctx.setFillColor(gray: 1.0, alpha: 1.0)',
    '        let attr: [NSAttributedString.Key: Any] = [',
    '            NSAttributedString.Key(kCTFontAttributeName as String): font,',
    '            NSAttributedString.Key(kCTForegroundColorFromContextAttributeName as String): true',
    '        ]',
    '        let attrStr = NSAttributedString(string: ch, attributes: attr)',
    '        let line = CTLineCreateWithAttributedString(attrStr)',
    '        ctx.textPosition = CGPoint(x: CGFloat(penX), y: CGFloat(baseFromBottom))',
    '        CTLineDraw(line, ctx)',
    '    }',
    '    var minX = boxW, minY = boxH, maxX = -1, maxY = -1',
    '    for y in 0..<boxH {',
    '        let rowOff = y * boxW',
    '        for x in 0..<boxW {',
    '            if buf[rowOff + x] > 0 {',
    '                if x < minX { minX = x }',
    '                if x > maxX { maxX = x }',
    '                if y < minY { minY = y }',
    '                if y > maxY { maxY = y }',
    '            }',
    '        }',
    '    }',
    '    if maxX < minX {',
    '        items.append(GlyphItem(code: code, w: 0, h: 0, ox: 0, oy: 0, adv: (adv * 1000.0).rounded() / 1000.0, pixels: []))',
    '    } else {',
    '        let gw = maxX - minX + 1',
    '        let gh = maxY - minY + 1',
    '        var cropped = [UInt8](repeating: 0, count: gw * gh)',
    '        for ry in 0..<gh {',
    '            let src = (minY + ry) * boxW + minX',
    '            let dst = ry * gw',
    '            for rx in 0..<gw {',
    '                cropped[dst + rx] = buf[src + rx]',
    '            }',
    '        }',
    '        let ox = minX - penX',
    '        let oy = minY - baseRow',
    '        items.append(GlyphItem(code: code, w: gw, h: gh, ox: ox, oy: oy, adv: (adv * 1000.0).rounded() / 1000.0, pixels: cropped))',
    '    }',
    '}',
    '',
    'var cx = pad, cy = pad, rowH = 0',
    'var placements: [(GlyphItem, Int, Int)] = []',
    'for it in items {',
    '    if cx + it.w + pad > atlasW {',
    '        cx = pad',
    '        cy += rowH + pad',
    '        rowH = 0',
    '    }',
    '    placements.append((it, cx, cy))',
    '    cx += it.w + pad',
    '    if it.h > rowH { rowH = it.h }',
    '}',
    'let atlasH = max(1, cy + rowH + pad)',
    'var atlas = [UInt8](repeating: 0, count: atlasW * atlasH)',
    'var glyphsDict: [String: [Any]] = [:]',
    'for (it, gx, gy) in placements {',
    '    if it.w > 0 && it.h > 0 {',
    '        for ry in 0..<it.h {',
    '            let dst = (gy + ry) * atlasW + gx',
    '            let src = ry * it.w',
    '            for rx in 0..<it.w {',
    '                atlas[dst + rx] = it.pixels[src + rx]',
    '            }',
    '        }',
    '    }',
    '    glyphsDict[String(it.code)] = [gx, gy, it.w, it.h, it.ox, it.oy, it.adv]',
    '}',
    '',
    'let rawData = Data(atlas)',
    'let obj: [String: Any] = [',
    '    "size": Int(round(fontSize)),',
    '    "ascent": ascent,',
    '    "descent": descent,',
    '    "atlasW": atlasW,',
    '    "atlasH": atlasH,',
    '    "glyphs": glyphsDict,',
    '    "rawBase64": rawData.base64EncodedString()',
    ']',
    'let jsonData = try JSONSerialization.data(withJSONObject: obj, options: [])',
    'try jsonData.write(to: URL(fileURLWithPath: outPath))'
].join('\n');

function main() {
    var sets = collectCharSets();
    console.log('regular23 chars (' + sets.reg.length + '): ' + sets.reg);
    console.log('semibold25 chars (' + sets.all.length + '): ' + sets.all);

    var home = os.homedir();
    var regFont = findFontFile([
        path.join(home, 'Library', 'Fonts', 'NotoSansCJKsc-Regular.otf'),
        '/Library/Fonts/NotoSansCJKsc-Regular.otf'
    ]) || 'PingFangSC-Regular';
    var medFont = findFontFile([
        path.join(home, 'Library', 'Fonts', 'NotoSansCJKsc-Medium.otf'),
        '/Library/Fonts/NotoSansCJKsc-Medium.otf'
    ]) || 'PingFangSC-Medium';
    var isNoto = regFont.indexOf('NotoSansCJK') >= 0;

    console.log('Regular font: ' + regFont);
    console.log('Medium font:  ' + medFont);

    var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-cjk-hud-'));
    try {
        var swiftPath = path.join(tmpDir, 'raster.swift');
        fs.writeFileSync(swiftPath, SWIFT_RASTERIZER, 'utf8');

        var specs = [
            { key: 'regular23', font: regFont, size: 23, chars: sets.reg },
            { key: 'semibold25', font: medFont, size: 25, chars: sets.all }
        ];

        var result = {
            family: isNoto ? 'Noto Sans CJK SC' : 'PingFang SC',
            copyright: isNoto
                ? 'Copyright 2014-2021 Adobe (http://www.adobe.com/), with Reserved Font Name Source'
                : 'Apple System Font',
            license: isNoto ? 'SIL Open Font License 1.1' : 'System'
        };

        specs.forEach(function (sp) {
            var charsPath = path.join(tmpDir, sp.key + '_chars.txt');
            var outJson = path.join(tmpDir, sp.key + '.json');
            fs.writeFileSync(charsPath, sp.chars, 'utf8');
            cp.execFileSync('swift', [swiftPath, sp.font, String(sp.size), charsPath, outJson], {
                stdio: 'inherit'
            });
            var raw = JSON.parse(fs.readFileSync(outJson, 'utf8'));
            var rawPixels = Buffer.from(raw.rawBase64, 'base64');
            var compressed = zlib.deflateSync(rawPixels, { level: 9 });
            result[sp.key] = {
                size: raw.size,
                ascent: raw.ascent,
                descent: raw.descent,
                atlasW: raw.atlasW,
                atlasH: raw.atlasH,
                glyphs: raw.glyphs,
                alpha: compressed.toString('base64')
            };
            console.log(
                sp.key + ': ' + Object.keys(raw.glyphs).length + ' glyphs, ' +
                raw.atlasW + 'x' + raw.atlasH + ', compressed=' + compressed.length + 'B'
            );
        });

        var outStr = JSON.stringify(result);
        fs.writeFileSync(OUT_PATH, outStr, 'utf8');
        console.log('Wrote ' + OUT_PATH + ' (' + outStr.length + ' bytes)');
    } finally {
        fs.readdirSync(tmpDir).forEach(function (f) {
            try { fs.unlinkSync(path.join(tmpDir, f)); } catch (e) {}
        });
        try { fs.rmdirSync(tmpDir); } catch (e) {}
    }
}

main();
