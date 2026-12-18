'use strict';
/**
 * main.js - Picture Frame entry point for BMW iDrive 7 (MGU OAP).
 *
 * Strictly on-demand (startType: "manually"). Zero background process when closed.
 * On first run, opens the Welcome screen to add photos via USB drive or optional LocalSend.
 * Once configured, remaps the entry point to full-screen Picture Frame Mode so launching the app
 * or pressing a BMW physical preset shortcut (1-8) goes straight to your photos.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no object spread.
 */

var mgu = require('./kit/mgu');
var AlbumStore = require('./album_store').AlbumStore;
var UsbBrowser = require('./usb_import').UsbBrowser;
var SlideshowController = require('./slideshow').SlideshowController;
var FrameRenderer = require('./frame_renderer').FrameRenderer;
var PictureFrameController = require('./ui_controller').PictureFrameController;

var SLEEP_MAP = {
    PARKEN_BN_NIO: 1,
    PARKEN_BN_IO: 2,
    STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG: 3,
    WOHNEN: 5,
    FAHREN: 10
};

function isPowerOffCondition(v) {
    if (v === undefined || v === null) return false;
    var raw = (typeof v === 'object' && v.statusConditionVehicle !== undefined)
        ? v.statusConditionVehicle
        : v;
    var n = typeof raw === 'number' ? raw : SLEEP_MAP[String(raw)];
    return n !== undefined && n <= 3;
}

mgu.run({
    start: function (ctx) {
        var ui = ctx.ui;
        var signals = ctx.signals;
        var settings = ctx.settings;
        var log = ctx.log;

        var album = new AlbumStore({
            dataDir: ctx.dataDir,
            log: log
        });
        var usb = new UsbBrowser({ usbRoot: '/media' });
        var slideshow = new SlideshowController();
        var renderer = new FrameRenderer({
            appId: (ctx.spec && ctx.spec.id) || 'picture_frame',
            log: log
        });
        renderer.connect();

        var ctrl = new PictureFrameController({
            ui: ui,
            settings: settings,
            album: album,
            usb: usb,
            slideshow: slideshow,
            renderer: renderer,
            dataDir: ctx.dataDir,
            version: (ctx.spec && ctx.spec.version) || '0.1.0',
            log: log
        });

        var initPromise = ctrl.init();

        var ccuSub = null;
        var vcSub = null;
        if (signals && typeof signals.watch === 'function') {
            signals.watch('de.bmw.infotainment.controlelements.FrontCCU', '1', {
                statusRotaryEncoderState: function (v) {
                    ctrl.onFrontCcu(v);
                }
            }, log).then(function (sub) {
                ccuSub = sub;
            }).catch(function () {});

            signals.watch('de.bmw.infrastructure.VehicleCondition', '1', {
                VehicleCondition: function (v) {
                    if (isPowerOffCondition(v)) {
                        log.info('VehicleCondition indicates standby/off; stopping slideshow and transfers');
                        ctrl.onVehicleSleep();
                    }
                }
            }, log).then(function (sub) {
                vcSub = sub;
            }).catch(function () {});
        }

        return Promise.resolve(initPromise).then(function () {
            return {
                stop: function () {
                    try {
                        if (ccuSub) {
                            if (typeof ccuSub.shutdown === 'function') ccuSub.shutdown();
                            else if (typeof ccuSub.stop === 'function') ccuSub.stop();
                        }
                    } catch (e) {}
                    try {
                        if (vcSub) {
                            if (typeof vcSub.shutdown === 'function') vcSub.shutdown();
                            else if (typeof vcSub.stop === 'function') vcSub.stop();
                        }
                    } catch (e) {}
                    try { ctrl.shutdown(); } catch (e) {}
                }
            };
        });
    }
});
