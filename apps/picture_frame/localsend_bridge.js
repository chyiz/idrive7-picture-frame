'use strict';
/**
 * localsend_bridge.js - Optional MGU LocalSend service detection, version check,
 * and scoped per-app photo receive controller for Picture Frame.
 *
 * LocalSend is strictly optional: if MGU LocalSend Service is missing or older than
 * v0.2.3 (when per-app receive leases were introduced), Picture Frame presents clear
 * instructions to install or update it from chyiz/mgu-apps in MGU Store.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */

var fs = require('fs');
var EventEmitter = require('events');
var localsend = require('./lib/mgu_localsend_client');
var codec = require('./image_codec');

var MIN_REQUIRED_VERSION = '0.2.3';
var STORE_REPO = 'chyiz/mgu-apps';
var RECEIVE_DURATION_SEC = 300;
var RECEIVE_SUBDIR = 'inbox';

function parseSemver(ver) {
    if (!ver || typeof ver !== 'string') return null;
    var clean = ver.trim().replace(/^v/i, '').split('-')[0].split('+')[0];
    var parts = clean.split('.');
    if (parts.length < 2) return null;
    var maj = parseInt(parts[0], 10);
    var min = parseInt(parts[1], 10);
    var pat = parts.length >= 3 ? parseInt(parts[2], 10) : 0;
    if (!isFinite(maj) || !isFinite(min) || !isFinite(pat)) return null;
    return [maj, min, pat];
}

function compareSemver(a, b) {
    var pa = parseSemver(a);
    var pb = parseSemver(b);
    if (!pa || !pb) return -1;
    for (var i = 0; i < 3; i++) {
        if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
    }
    return 0;
}

function friendlyReceiveError(err) {
    if (err && err.status === 409) {
        return 'Another transfer is already in progress. Wait for it to finish and try again.';
    }
    var raw = err && err.message ? String(err.message) : String(err || '');
    if (!raw) return 'Could not start receiving photos. Please try again.';
    if (/CarPlay|Wi-Fi|wifi/i.test(raw)) {
        return 'Connect your phone to Wireless CarPlay or the car Wi-Fi first.';
    }
    if (/Declined/i.test(raw)) return 'Transfer was declined.';
    if (/cancelled|canceled/i.test(raw)) return 'Transfer cancelled.';
    if (/currently in progress|another transfer/i.test(raw)) {
        return 'Another transfer is already in progress. Wait for it to finish and try again.';
    }
    if (/storage|space|ENOSPC/i.test(raw)) {
        return 'Not enough storage space available. Remove some photos and try again.';
    }
    if (/ENOENT|ECONNREFUSED|not running|timed out|timeout|closed/i.test(raw)) {
        return 'LocalSend service is not available. Install MGU LocalSend Service from ' + STORE_REPO + ' in MGU Store.';
    }
    return 'Could not complete the photo transfer. Please try again.';
}

/**
 * Probes whether MGU LocalSend Service is installed and supports per-app photo receiving (v0.2.3+).
 * Never throws; resolves to { status: 'ready' | 'not_installed' | 'upgrade_required', ... }.
 */
function probeLocalSend(opts) {
    opts = opts || {};
    var mod = opts.localsend || localsend;
    var sockPath = opts.socketPath || mod.DEFAULT_SOCK;

    if (!opts.connectFn) {
        try {
            if (!fs.existsSync(sockPath)) {
                return Promise.resolve({
                    status: 'not_installed',
                    available: false,
                    installedVersion: '',
                    requiredVersion: MIN_REQUIRED_VERSION,
                    title: 'LocalSend Service Not Installed',
                    message: 'LocalSend is not installed on this car. Install MGU LocalSend Service (v' +
                        MIN_REQUIRED_VERSION + ' or newer) from ' + STORE_REPO + ' in MGU Store to send photos wirelessly.'
                });
            }
        } catch (e) {
            return Promise.resolve({
                status: 'not_installed',
                available: false,
                installedVersion: '',
                requiredVersion: MIN_REQUIRED_VERSION,
                title: 'LocalSend Service Not Installed',
                message: 'LocalSend is not installed on this car. Install MGU LocalSend Service (v' +
                    MIN_REQUIRED_VERSION + ' or newer) from ' + STORE_REPO + ' in MGU Store to send photos wirelessly.'
            });
        }
    }

    return mod.oneShot('ping', {}, Object.assign({}, opts, { timeoutMs: opts.timeoutMs || 1800 }))
        .then(function (resp) {
            if (!resp || !resp.ok) {
                return {
                    status: 'not_installed',
                    available: false,
                    installedVersion: '',
                    requiredVersion: MIN_REQUIRED_VERSION,
                    title: 'LocalSend Service Not Available',
                    message: 'LocalSend service is not responding. Install or repair MGU LocalSend Service (v' +
                        MIN_REQUIRED_VERSION + ' or newer) from ' + STORE_REPO + ' in MGU Store.'
                };
            }

            var st = resp.state || {};
            var reportedVer = String(resp.version || st.version || '').trim();
            // mgu-localsend package 0.2.3 introduced per-app receive leases (state.receiveOwner)
            // while reporting daemon IPC version "0.2.2"; earlier packages (<= 0.2.2) reported "0.2.0"
            // and did not include receiveOwner.
            var hasPerAppReceive = typeof st.receiveOwner === 'string';
            var meetsVersion = hasPerAppReceive || (reportedVer && compareSemver(reportedVer, MIN_REQUIRED_VERSION) >= 0);

            if (!meetsVersion) {
                var shownVer = reportedVer ? ('v' + reportedVer) : 'an older version';
                return {
                    status: 'upgrade_required',
                    available: false,
                    installedVersion: reportedVer,
                    requiredVersion: MIN_REQUIRED_VERSION,
                    title: 'LocalSend Update Required',
                    message: 'Your installed LocalSend service (' + shownVer +
                        ') needs an update to receive photos in Picture Frame. Update MGU LocalSend Service to v' +
                        MIN_REQUIRED_VERSION + ' or newer from ' + STORE_REPO + ' in MGU Store.'
                };
            }

            return {
                status: 'ready',
                available: true,
                installedVersion: reportedVer || MIN_REQUIRED_VERSION,
                requiredVersion: MIN_REQUIRED_VERSION,
                state: st
            };
        })
        .catch(function () {
            return {
                status: 'not_installed',
                available: false,
                installedVersion: '',
                requiredVersion: MIN_REQUIRED_VERSION,
                title: 'LocalSend Service Not Available',
                message: 'LocalSend service is not available on this car. Install MGU LocalSend Service (v' +
                    MIN_REQUIRED_VERSION + ' or newer) from ' + STORE_REPO + ' in MGU Store to receive photos wirelessly.'
            };
        });
}

class LocalSendPhotoReceiver extends EventEmitter {
    constructor(opts) {
        super();
        opts = opts || {};
        this.mod = opts.localsend || localsend;
        this.clientOpts = {
            socketPath: opts.socketPath || this.mod.DEFAULT_SOCK,
            connectFn: opts.connectFn,
            autoReconnect: false,
            timeoutMs: opts.timeoutMs || 8000
        };
        this.log = opts.log || { info: function () {}, warn: function () {}, error: function () {} };
        this.client = null;
        this.state = null;
        this.active = false;
        this._starting = false;
    }

    startReceiving(durationSec) {
        var self = this;
        var dur = durationSec || RECEIVE_DURATION_SEC;

        if (this.client && this.client.connected) {
            return this._issueStartReceive(dur);
        }
        if (this._starting) {
            return Promise.resolve();
        }
        this._starting = true;
        this.close();

        return new Promise(function (resolve, reject) {
            var settled = false;
            var cli = new self.mod.LocalSendClient(self.clientOpts);
            self.client = cli;

            cli.on('connected', function () {
                self._issueStartReceive(dur).then(function (resp) {
                    self._starting = false;
                    if (!settled) { settled = true; resolve(resp); }
                }).catch(function (err) {
                    self._starting = false;
                    if (!settled) { settled = true; reject(err); }
                });
            });

            cli.on('state', function (st) {
                self.state = st;
                self.active = Boolean(st && (st.receiving || st.draining));
                self.emit('state', st);
            });

            cli.on('transfer_done', function (ev) {
                self.emit('transfer_done', ev);
            });

            cli.on('receive_revoked', function (ev) {
                self.active = false;
                self.emit('receive_revoked', ev);
            });

            cli.on('socketError', function (err) {
                self._starting = false;
                if (!settled) {
                    settled = true;
                    reject(err);
                } else {
                    self.emit('error', err);
                }
            });

            cli.on('disconnected', function () {
                self._starting = false;
                self.active = false;
                self.emit('disconnected');
            });

            cli.start();
        });
    }

    _issueStartReceive(durationSec) {
        var self = this;
        if (!this.client || !this.client.connected) {
            return Promise.reject(new Error('LocalSend service is not running'));
        }
        return this.client.startReceive({
            durationSec: durationSec || RECEIVE_DURATION_SEC,
            destSubdir: RECEIVE_SUBDIR,
            appName: 'Picture Frame',
            acceptExtensions: codec.SUPPORTED_EXTENSIONS,
            maxFileBytes: codec.MAX_FILE_BYTES,
            maxFiles: 50,
            allowAutoAccept: true
        }).then(function (resp) {
            if (resp && resp.state) {
                self.state = resp.state;
                self.active = Boolean(resp.state.receiving || resp.state.draining);
                self.emit('state', self.state);
            }
            return resp;
        });
    }

    respondIncoming(transferId, accept) {
        if (!this.client || !this.client.connected) return Promise.resolve();
        return this.client.respondIncoming(transferId, !!accept);
    }

    cancelTransfer() {
        if (!this.client || !this.client.connected) return Promise.resolve();
        return this.client.cancelTransfer();
    }

    stopReceiving(opts) {
        var self = this;
        opts = opts || {};
        if (!this.client || !this.client.connected) {
            this.active = false;
            return Promise.resolve();
        }
        return this.client.stopReceive({ ifIdle: !!opts.ifIdle }).then(function (resp) {
            if (resp && resp.state) {
                self.state = resp.state;
                self.active = Boolean(resp.state.receiving || resp.state.draining);
                self.emit('state', self.state);
            } else {
                self.active = false;
            }
            if (!self.active) {
                self.close();
            }
            return resp;
        }).catch(function () {
            self.active = false;
            self.close();
        });
    }

    close() {
        this._starting = false;
        this.active = false;
        if (this.client) {
            try { this.client.close(); } catch (e) {}
            this.client = null;
        }
    }
}

module.exports = {
    MIN_REQUIRED_VERSION: MIN_REQUIRED_VERSION,
    STORE_REPO: STORE_REPO,
    RECEIVE_DURATION_SEC: RECEIVE_DURATION_SEC,
    RECEIVE_SUBDIR: RECEIVE_SUBDIR,
    parseSemver: parseSemver,
    compareSemver: compareSemver,
    friendlyReceiveError: friendlyReceiveError,
    probeLocalSend: probeLocalSend,
    LocalSendPhotoReceiver: LocalSendPhotoReceiver
};
