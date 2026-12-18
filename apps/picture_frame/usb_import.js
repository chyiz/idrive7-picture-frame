'use strict';
/**
 * usb_import.js - Safe USB drive discovery and photo folder browsing for BMW iDrive 7.
 *
 * Scans mounted USB volumes under /media/* (matching mgu-localsend), blocks symlink
 * escapes and hidden files, and filters entries to directories and supported photo files
 * (.jpg, .jpeg, .png, .bmp).
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */

var fs = require('fs');
var path = require('path');
var codec = require('./image_codec');

function isSafeSingleName(name) {
    if (!name || typeof name !== 'string') return false;
    if (name === '.' || name === '..' || name.charAt(0) === '.') return false;
    if (name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.indexOf('\0') >= 0) return false;
    return true;
}

function isWithinDir(candidate, rootDir) {
    var rel = path.relative(rootDir, candidate);
    if (!rel || rel === '.' || rel === '..') return false;
    if (rel.indexOf('..' + path.sep) === 0 || path.isAbsolute(rel)) return false;
    return true;
}

function UsbBrowser(opts) {
    opts = opts || {};
    this.usbRoot = path.resolve(opts.usbRoot || '/media');
}

UsbBrowser.prototype.listDrives = function () {
    if (!fs.existsSync(this.usbRoot)) return [];
    var names;
    try {
        names = fs.readdirSync(this.usbRoot);
    } catch (e) {
        return [];
    }
    var drives = [];
    for (var i = 0; i < names.length; i++) {
        var name = names[i];
        if (!isSafeSingleName(name)) continue;
        var full = path.join(this.usbRoot, name);
        try {
            var st = fs.statSync(full);
            if (st.isDirectory()) {
                drives.push({ name: name, path: full });
            }
        } catch (e) {}
    }
    drives.sort(function (a, b) {
        var an = a.name.toLowerCase();
        var bn = b.name.toLowerCase();
        return an < bn ? -1 : (an > bn ? 1 : 0);
    });
    return drives;
};

UsbBrowser.prototype.browse = function (driveName, relPath) {
    if (!isSafeSingleName(driveName)) return [];
    var driveRoot;
    try {
        driveRoot = fs.realpathSync(path.join(this.usbRoot, driveName));
    } catch (e) {
        return [];
    }
    var cleanRel = String(relPath || '').replace(/^\/+/, '');
    var targetDir = cleanRel ? path.resolve(driveRoot, cleanRel) : driveRoot;
    if (targetDir !== driveRoot && !isWithinDir(targetDir, driveRoot)) {
        return [];
    }
    var realTarget;
    try {
        realTarget = fs.realpathSync(targetDir);
    } catch (e) {
        return [];
    }
    if (realTarget !== driveRoot && !isWithinDir(realTarget, driveRoot)) {
        return [];
    }
    var names;
    try {
        names = fs.readdirSync(realTarget);
    } catch (e) {
        return [];
    }

    var out = [];
    for (var i = 0; i < names.length; i++) {
        var name = names[i];
        if (!name || name.charAt(0) === '.') continue;
        var entryFull = path.join(realTarget, name);
        var realEntry;
        var st;
        try {
            realEntry = fs.realpathSync(entryFull);
            if (!isWithinDir(realEntry, driveRoot)) continue;
            st = fs.statSync(realEntry);
        } catch (e) {
            continue;
        }
        var childRel = cleanRel ? (cleanRel + '/' + name) : name;
        if (st.isDirectory()) {
            out.push({
                name: name,
                relPath: childRel,
                fullPath: realEntry,
                isDir: true,
                size: 0
            });
        } else if (st.isFile() && codec.isSupportedExtension(name)) {
            out.push({
                name: name,
                relPath: childRel,
                fullPath: realEntry,
                isDir: false,
                size: st.size
            });
        }
    }

    out.sort(function (a, b) {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        var an = a.name.toLowerCase();
        var bn = b.name.toLowerCase();
        return an < bn ? -1 : (an > bn ? 1 : 0);
    });
    return out;
};

UsbBrowser.prototype.listPhotosInFolder = function (driveName, relPath) {
    return this.browse(driveName, relPath).filter(function (e) { return !e.isDir; });
};

module.exports = {
    UsbBrowser: UsbBrowser
};
