'use strict';

// Arman VPN webOS service (com.mehis.armanvpn.service).
//
// Runs on the TV next to the web app. It owns the lifecycle of the bundled
// Arman VPN core binary (through arman-run.sh), bridges the app to the core's
// local dashboard API, and keeps the TV's system proxy pointed at the core
// only while the VPN is connected.
//
// Written in ES5 so it runs on webOS 3/4 (Node 0.12) as well as newer.

var Service = require('webos-service');
var path = require('path');
var fs = require('fs');
var childProcess = require('child_process');
var CoreApiMod = require('./lib/coreapi');
var SysProxyMod = require('./lib/sysproxy');

var CoreApi = CoreApiMod.CoreApi;
var apiErrorText = CoreApiMod.apiErrorText;
var SystemProxy = SysProxyMod.SystemProxy;

var SERVICE_ID = 'com.mehis.armanvpn.service';
var APP_ID = 'com.mehis.armanvpn';
var CORE_PORT = 10820;
var DASHBOARD_URL = 'http://127.0.0.1:' + CORE_PORT + '/app/';
var SCRIPT = path.join(__dirname, 'arman-run.sh');
var SERVICE_VERSION = readVersion();
var TICK_MS = 3000;
var API_WAIT_MS = 15000;
var CONNECT_WAIT_MS = 20000;
var REQUEST_TIMEOUT_MS = 4000;

function log(text) {
    console.log('[arman-webos] ' + text);
}

function readVersion() {
    try {
        var v = String(fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8')).replace(/^\s+|\s+$/g, '');
        return v || 'unknown';
    } catch (e) {
        return 'unknown';
    }
}

function readJSONFile(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return null;
    }
}

function loadDevice() {
    var osInfo = readJSONFile('/var/run/nyx/os_info.json') || {};
    var devInfo = readJSONFile('/var/run/nyx/device_info.json') || {};
    return {
        model: String(devInfo.modelName || devInfo.product_id || devInfo.model_name || ''),
        productId: String(devInfo.product_id || ''),
        webosRelease: String(osInfo.webos_release || ''),
        webosVersion: String(osInfo.webos_manufacturing_version || osInfo.webos_version || ''),
        nodeVersion: process.version,
        arch: process.arch || ''
    };
}

var service = null;
var core = new CoreApi({ port: CORE_PORT });
var sysproxy = new SystemProxy({
    busCall: busCall,
    log: log
});

var env = {
    dataDir: '',
    bin: '',
    installed: false,
    initError: ''
};
var prefs = { autoConnect: false };
var device = {};
var monitor = {
    timer: null,
    lastStatus: null,
    lastStatusAt: 0,
    coreRunning: false,
    corePid: 0,
    coreBinVersion: '',
    coreReachable: false,
    restorePending: false,
    restoreMessage: '',
    // A connect that outlived CONNECT_WAIT_MS: the monitor keeps watching
    // the core and applies the system proxy once it reaches running.
    pendingConnect: false
};
var holds = { monitor: false, operation: false };
var keep = { activity: null, creating: false };
var op = ''; // name of the Luna operation in progress, '' when idle
var initialized = false;
var initCbs = [];
var shuttingDown = false;
var autoConnectTried = false;

// ---------------------------------------------------------------------------
// Bus and shell helpers
// ---------------------------------------------------------------------------

function busCall(uri, payload, cb) {
    var called = false;

    function done(err, reply) {
        if (called) return;
        called = true;
        cb(err, reply);
    }
    try {
        service.call(uri, payload || {}, function (msg) {
            var p = (msg && msg.payload) || {};
            if (p.returnValue === false) {
                done(new Error(p.errorText || ('luna call failed: ' + uri)));
                return;
            }
            done(null, p);
        });
    } catch (e) {
        setTimeout(function () { done(e); }, 0);
    }
}

function runScript(cmd, cb) {
    var called = false;

    function finish(err, parsed) {
        if (called) return;
        called = true;
        cb(err || null, parsed);
    }
    try {
        childProcess.execFile('sh', [SCRIPT, cmd], { timeout: 30000 }, function (err, stdout, stderr) {
            var out = String(stdout || '');
            var parsed = null;
            var lines = out.split(/\r?\n/);
            for (var i = lines.length - 1; i >= 0; i--) {
                var line = lines[i].replace(/^\s+|\s+$/g, '');
                if (!line) continue;
                try {
                    parsed = JSON.parse(line);
                } catch (e) {
                    parsed = null;
                }
                if (parsed) break;
            }
            if (!parsed) {
                parsed = {
                    raw: out.replace(/\s+$/, ''),
                    error: String(stderr || '').replace(/\s+$/, '')
                };
            }
            finish(err, parsed);
        });
    } catch (e) {
        finish(e, { raw: '', error: String(e && e.message || e) });
    }
}

// ---------------------------------------------------------------------------
// Keep-alive: the service stays up while the VPN or a proxy change needs a
// guard, and exits on its own (idleTimer) when everything is quiet again.
// ---------------------------------------------------------------------------

function anyHold() {
    return holds.monitor || holds.operation;
}

function setHold(name, on) {
    if (holds[name] === on) return;
    holds[name] = on;
    if (anyHold()) ensureKeepAlive();
    else dropKeepAlive();
}

function ensureKeepAlive() {
    if (keep.activity || keep.creating) return;
    keep.creating = true;
    try {
        service.activityManager.create('keepAlive', function (activity) {
            keep.creating = false;
            if (activity && activity.activityId) {
                keep.activity = activity;
                if (!anyHold()) dropKeepAlive();
            } else {
                log('keepAlive activity failed: ' + JSON.stringify(activity));
            }
        });
    } catch (e) {
        keep.creating = false;
        log('keepAlive error: ' + (e && e.message || e));
    }
}

function dropKeepAlive() {
    var act = keep.activity;
    keep.activity = null;
    if (!act) return;
    try {
        service.activityManager.complete(act, function () {});
    } catch (e) {
        log('keepAlive complete error: ' + (e && e.message || e));
    }
}

// ---------------------------------------------------------------------------
// Core helpers
// ---------------------------------------------------------------------------

function statusIsOurs(status) {
    if (!status || !status.data_dir) return false;
    var want = path.join(env.dataDir, 'data').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    var got = String(status.data_dir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return want === got;
}

function launchLogTail() {
    try {
        var t = fs.readFileSync(path.join(env.dataDir, 'launch.log'), 'utf8').replace(/\r/g, '');
        t = t.replace(/^\s+|\s+$/g, '');
        if (t.length > 240) t = t.slice(t.length - 240);
        return t.replace(/\s+/g, ' ');
    } catch (e) {
        return '';
    }
}

function fetchStatus(cb) {
    core.get('/api/status', { timeoutMs: REQUEST_TIMEOUT_MS }, function (err, res) {
        if (err) return cb(err);
        if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
            return cb(new Error(apiErrorText(res)));
        }
        // Some other program may hold the port (for example a desktop copy
        // of the core); its status is not ours to act on.
        if (!statusIsOurs(res.data)) {
            return cb(new Error('port ' + CORE_PORT + ' is answered by another program'));
        }
        cb(null, res.data);
    });
}

function getCoreInfo(cb) {
    runScript('status', function (err, info) {
        info = info || {};
        cb({
            running: !!info.running,
            pid: info.pid || 0,
            version: info.version || '',
            error: err ? String(info.error || info.raw || err.message || err) : ''
        });
    });
}

function stopCoreSilently(cb) {
    runScript('stop', function () {
        monitor.coreRunning = false;
        monitor.corePid = 0;
        monitor.coreReachable = false;
        monitor.lastStatus = null;
        cb();
    });
}

function waitForApi(timeoutMs, cb) {
    var deadline = Date.now() + timeoutMs;
    (function attempt() {
        fetchStatus(function (err, status) {
            if (!err) return cb(null, status);
            if (Date.now() >= deadline) {
                var tail = launchLogTail();
                return cb(new Error('the VPN core did not answer in time' + (tail ? ' (' + tail + ')' : '')));
            }
            setTimeout(attempt, 350);
        });
    })();
}

// waitForRunning watches a connect until the proxy runs or cannot run.
// cb(null, {done: false}) means the window passed and the connect is still
// being tried in the core.
function waitForRunning(timeoutMs, cb) {
    var deadline = Date.now() + timeoutMs;
    (function attempt() {
        fetchStatus(function (err, st) {
            if (!err && st) {
                var state = st.state || {};
                var phase = state.phase || '';
                var code = state.code || '';
                var message = state.message || '';
                if (phase === 'running') {
                    return cb(null, { done: true, ok: true, phase: phase });
                }
                if (phase === 'error') {
                    return cb(null, { done: true, ok: false, phase: phase, code: code, message: message || 'the proxy failed to start' });
                }
                if (phase === 'waiting' && (code === 'no_accounts' || code === 'no_usable_account')) {
                    return cb(null, { done: true, ok: false, phase: phase, code: code, message: message || 'no usable account' });
                }
                if (phase === 'off' && st.connect_failure) {
                    return cb(null, { done: true, ok: false, phase: phase, code: '', message: 'connection failed: ' + st.connect_failure });
                }
            }
            if (Date.now() >= deadline) return cb(null, { done: false });
            setTimeout(attempt, 600);
        });
    })();
}

// ---------------------------------------------------------------------------
// System proxy coordination
// ---------------------------------------------------------------------------

// clearOldProxyState resolves a proxy change left over from an earlier run
// before a new connect snapshots the network again.
function clearOldProxyState(cb) {
    var state = sysproxy.readState();
    if (!state) return cb(null);
    sysproxy.restore(function (err, res) {
        if (err && err.code === 'RESTORE_PENDING') {
            // The TV is on a different network now; that record cannot be
            // applied here. Drop it so a fresh snapshot can be taken.
            sysproxy.clearState();
            monitor.restorePending = false;
            monitor.restoreMessage = '';
            return cb(null);
        }
        if (err) return cb(err);
        monitor.restorePending = false;
        monitor.restoreMessage = '';
        log('previous proxy state cleared: ' + ((res && res.reason) || 'restored'));
        cb(null);
    });
}

function applySystemProxy(cb) {
    sysproxy.prepare(function (perr) {
        if (perr) return cb(perr);
        sysproxy.apply(function (aerr) {
            if (aerr) return cb(aerr);
            monitor.restorePending = false;
            monitor.restoreMessage = '';
            cb(null, true);
        });
    });
}

// rollbackConnect puts everything back after a connect that could not
// finish: the proxy off, the system proxy restored, the core stopped.
function rollbackConnect(reason, cb) {
    log('connect rollback: ' + reason);
    core.post('/api/power', { on: false }, { timeoutMs: 5000 }, function () {
        sysproxy.restore(function (rerr) {
            if (rerr) {
                log('rollback restore: ' + (rerr.message || rerr));
                if (rerr.code === 'RESTORE_PENDING') {
                    monitor.restorePending = true;
                    monitor.restoreMessage = rerr.message || '';
                }
            }
            stopCoreSilently(cb);
        });
    });
}

function tryAutoRestore(reason, cb) {
    sysproxy.restore(function (err, res) {
        monitor.restorePending = false;
        monitor.restoreMessage = '';
        if (err && err.code === 'RESTORE_PENDING') {
            monitor.restorePending = true;
            monitor.restoreMessage = err.message || '';
            log('system proxy restore pending (' + reason + '): ' + err.message);
            return cb();
        }
        if (err) {
            log('system proxy restore failed (' + reason + '): ' + (err.message || err));
            return cb();
        }
        log('system proxy check (' + reason + '): ' + ((res && res.reason) || 'restored'));
        cb();
    });
}

// monitorTick is the safety net: it keeps the service alive while the core
// runs or a proxy change is recorded, watches the core status, and restores
// the TV's own proxy as soon as the core is gone or the proxy is off.
function monitorTick() {
    if (shuttingDown || !initialized) return;
    getCoreInfo(function (info) {
        monitor.coreRunning = info.running;
        monitor.corePid = info.pid;
        monitor.coreBinVersion = info.version;
        var state = sysproxy.readState();
        setHold('monitor', !!(state || info.running || op || monitor.pendingConnect));
        if (!info.running) {
            if (!op) monitor.pendingConnect = false;
            monitor.coreReachable = false;
            monitor.lastStatus = null;
            if (state && !op) {
                sysproxy.restore(function (err, res) {
                    if (err && err.code === 'RESTORE_PENDING') {
                        monitor.restorePending = true;
                        monitor.restoreMessage = err.message || '';
                    } else if (!err) {
                        monitor.restorePending = false;
                        monitor.restoreMessage = '';
                        log('system proxy restored after the core stopped: ' + ((res && res.reason) || ''));
                    }
                });
            }
            return;
        }
        fetchStatus(function (err, status) {
            if (err) {
                monitor.coreReachable = false;
                monitor.lastStatus = null;
                return;
            }
            monitor.coreReachable = true;
            monitor.lastStatus = status;
            monitor.lastStatusAt = Date.now();
            if (op) return;
            var phase = status.state && status.state.phase;
            if (monitor.pendingConnect) {
                finishPendingConnect(status, phase, state);
                return;
            }
            if (!state) return;
            if (phase === 'off' || phase === 'error') {
                tryAutoRestore('the proxy is ' + phase + (status.connect_failure ? ' (' + status.connect_failure + ')' : ''), function () {});
            }
        });
    });
}

// finishPendingConnect completes a connect that returned pending:true: once
// the core reports running the TV proxy is pointed at it; if the core gives
// up instead, everything is rolled back.
function finishPendingConnect(status, phase, state) {
    var code = (status.state && status.state.code) || '';
    var message = (status.state && status.state.message) || '';
    if (phase === 'running') {
        if (state) {
            if (state.stage === 'applied') monitor.pendingConnect = false;
            return;
        }
        monitor.pendingConnect = false;
        log('pending connect reached running, applying the system proxy');
        applySystemProxy(function (aerr) {
            if (!aerr) return;
            log('pending connect proxy apply failed: ' + (aerr.message || aerr));
            rollbackConnect(aerr.message || String(aerr), function () {});
        });
        return;
    }
    if (phase === 'off' || phase === 'error' || code === 'no_accounts' || code === 'no_usable_account') {
        monitor.pendingConnect = false;
        rollbackConnect(status.connect_failure || message || code || ('the proxy is ' + phase), function () {});
    }
}

function startMonitor() {
    if (monitor.timer) return;
    monitor.timer = setInterval(monitorTick, TICK_MS);
    // The bus handle keeps the process alive; the monitor must not.
    if (monitor.timer.unref) monitor.timer.unref();
    setTimeout(monitorTick, 200);
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

function beginOp(name, msg, fn) {
    if (op) {
        if (msg) {
            msg.respond({
                returnValue: false,
                errorCode: 'BUSY',
                errorText: 'busy: ' + op + ' is in progress'
            });
        }
        return;
    }
    op = name;
    setHold('operation', true);
    var finished = false;

    function done(payload) {
        if (finished) return;
        finished = true;
        op = '';
        setHold('operation', false);
        if (msg) {
            try {
                msg.respond(payload);
            } catch (e) {
                log('respond error: ' + (e && e.message || e));
            }
        }
    }
    try {
        fn(done);
    } catch (e) {
        log('operation ' + name + ' failed: ' + ((e && e.stack) || e));
        done({ returnValue: false, errorText: String((e && e.message) || e) });
    }
}

function doConnect(done) {
    monitor.pendingConnect = false;
    clearOldProxyState(function (err) {
        if (err) {
            return done({
                returnValue: false,
                stage: 'proxy-restore',
                errorText: 'cannot restore the previous system proxy: ' + (err.message || err)
            });
        }
        runScript('start', function (serr, sinfo) {
            var started = !!(sinfo && (sinfo.started || sinfo.running || (sinfo.pid && sinfo.pid > 0)));
            if (serr || !started) {
                var detail = (sinfo && (sinfo.error || sinfo.raw)) || (serr && serr.message) || 'unknown error';
                return done({
                    returnValue: false,
                    stage: 'start',
                    errorText: 'cannot start the VPN core: ' + detail
                });
            }
            waitForApi(API_WAIT_MS, function (werr, status) {
                if (werr) {
                    return done({
                        returnValue: false,
                        stage: 'api',
                        errorText: 'the VPN core did not answer: ' + (werr.message || werr)
                    });
                }
                core.post('/api/power', { on: true }, function (perr, pres) {
                    if (perr) {
                        return done({
                            returnValue: false,
                            stage: 'power',
                            errorText: 'cannot turn the proxy on: ' + (perr.message || perr)
                        });
                    }
                    if (pres.status !== 200) {
                        return done({
                            returnValue: false,
                            stage: 'power',
                            errorText: 'cannot turn the proxy on: ' + apiErrorText(pres)
                        });
                    }
                    waitForRunning(CONNECT_WAIT_MS, function (cerr, outcome) {
                        if (cerr) {
                            return done({ returnValue: false, errorText: String(cerr.message || cerr) });
                        }
                        if (!outcome.done) {
                            // Still trying inside the core's connect window;
                            // the monitor finishes the job when it settles.
                            monitor.pendingConnect = true;
                            return done({ returnValue: true, pending: true });
                        }
                        if (!outcome.ok) {
                            rollbackConnect(outcome.message || outcome.code || 'connect failed', function () {
                                done({
                                    returnValue: false,
                                    stage: 'connect',
                                    errorCode: outcome.code || '',
                                    errorText: outcome.message || 'the proxy could not start'
                                });
                            });
                            return;
                        }
                        applySystemProxy(function (aerr) {
                            if (aerr) {
                                rollbackConnect(aerr.message || String(aerr), function () {
                                    done({
                                        returnValue: false,
                                        stage: 'proxy',
                                        errorCode: 'SYSPROXY',
                                        errorText: 'the VPN connected, but the TV proxy could not be set: ' + (aerr.message || aerr)
                                    });
                                });
                                return;
                            }
                            done({ returnValue: true, pending: false });
                        });
                    });
                });
            });
        });
    });
}

function doDisconnect(done) {
    monitor.pendingConnect = false;
    core.post('/api/power', { on: false }, { timeoutMs: 6000 }, function () {
        sysproxy.restore(function (err, res) {
            stopCoreSilently(function () {
                if (err && err.code === 'RESTORE_PENDING') {
                    monitor.restorePending = true;
                    monitor.restoreMessage = err.message || '';
                    var o = {
                        returnValue: true,
                        restored: false,
                        restorePending: true,
                        errorText: err.message || 'the system proxy was set on another network'
                    };
                    return done(o);
                }
                if (err) {
                    return done({
                        returnValue: false,
                        errorText: 'the proxy is off, but the TV proxy could not be restored: ' + (err.message || err)
                    });
                }
                monitor.restorePending = false;
                monitor.restoreMessage = '';
                done({
                    returnValue: true,
                    restored: !!(res && res.restored),
                    reason: (res && res.reason) || ''
                });
            });
        });
    });
}

function doRepair(done) {
    monitor.pendingConnect = false;
    core.post('/api/power', { on: false }, { timeoutMs: 5000 }, function () {
        stopCoreSilently(function () {
            monitor.restorePending = false;
            monitor.restoreMessage = '';
            var hadState = !!sysproxy.readState();
            if (hadState) {
                sysproxy.restore(function (err, res) {
                    if (err && err.code === 'RESTORE_PENDING') {
                        // The TV is on another network than the saved one.
                        // Make the current network clean and drop the record.
                        sysproxy.clearState();
                        sysproxy.ensureDirectIfOurs(function (e2, r2) {
                            done({
                                returnValue: true,
                                restored: false,
                                pending: true,
                                cleared: true,
                                message: 'The VPN proxy was set on another network. The current network is clean now; connect the VPN again on this network.'
                            });
                        });
                        return;
                    }
                    if (err) {
                        return done({
                            returnValue: false,
                            errorText: 'could not restore the TV proxy: ' + (err.message || err)
                        });
                    }
                    done({
                        returnValue: true,
                        restored: !!(res && res.restored),
                        reason: (res && res.reason) || ''
                    });
                });
                return;
            }
            sysproxy.ensureDirectIfOurs(function (err, res) {
                if (err) {
                    return done({ returnValue: false, errorText: 'could not reset the TV proxy: ' + (err.message || err) });
                }
                done({
                    returnValue: true,
                    restored: !!(res && res.restored),
                    reason: (res && res.reason) || 'clean'
                });
            });
        });
    });
}

// ---------------------------------------------------------------------------
// Preferences and init
// ---------------------------------------------------------------------------

function prefsPath() {
    return env.dataDir ? path.join(env.dataDir, 'prefs.json') : '';
}

function loadPrefs() {
    var p = prefsPath() ? readJSONFile(prefsPath()) : null;
    prefs.autoConnect = !!(p && p.autoConnect);
}

function savePrefs() {
    var file = prefsPath();
    if (!file) return false;
    try {
        fs.writeFileSync(file, JSON.stringify({ autoConnect: !!prefs.autoConnect }, null, 2), 'utf8');
        return true;
    } catch (e) {
        log('cannot save prefs: ' + (e && e.message || e));
        return false;
    }
}

function whenReady(cb) {
    if (initialized) return cb();
    initCbs.push(cb);
}

function init() {
    runScript('ensure', function (err, info) {
        info = info || {};
        if (info.dataDir) {
            env.dataDir = info.dataDir;
            env.bin = info.bin || '';
            env.installed = !!info.installed;
            core.setDataDir(path.join(env.dataDir, 'data'));
            sysproxy.statePath = path.join(env.dataDir, SysProxyMod.STATE_FILE);
            log('data dir ' + env.dataDir + ' installed=' + env.installed + ' version=' + (info.version || ''));
        } else {
            env.initError = 'cannot prepare the data folder: ' + (info.error || info.raw || (err && err.message) || 'unknown error');
            log(env.initError);
        }
        loadPrefs();
        device = loadDevice();
        initialized = true;
        var cbs = initCbs;
        initCbs = [];
        for (var i = 0; i < cbs.length; i++) {
            try {
                cbs[i]();
            } catch (e) {
                log('init callback failed: ' + ((e && e.stack) || e));
            }
        }
        startMonitor();
        if (!autoConnectTried) {
            autoConnectTried = true;
            if (prefs.autoConnect) {
                getCoreInfo(function (cinfo) {
                    if (!cinfo.running && !op) {
                        log('auto-connect is on; connecting');
                        beginOp('autoConnect', null, doConnect);
                    }
                });
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Luna methods
// ---------------------------------------------------------------------------

function fail(msg, errorText, extra) {
    var out = { returnValue: false, errorText: errorText };
    if (extra) {
        for (var k in extra) {
            if (extra.hasOwnProperty(k)) out[k] = extra[k];
        }
    }
    msg.respond(out);
}

function handleGetState(msg) {
    whenReady(function () {
        getCoreInfo(function (info) {
            monitor.coreRunning = info.running;
            monitor.corePid = info.pid;
            monitor.coreBinVersion = info.version;

            function respond(status, statusErr) {
                var state = sysproxy.readState();
                msg.respond({
                    returnValue: true,
                    service: {
                        id: SERVICE_ID,
                        appId: APP_ID,
                        version: SERVICE_VERSION,
                        dataDir: env.dataDir,
                        bin: env.bin || '',
                        installed: env.installed,
                        initError: env.initError,
                        coreRunning: info.running,
                        corePid: info.pid,
                        coreBinVersion: info.version,
                        node: process.version,
                        op: op,
                        dashboardUrl: DASHBOARD_URL
                    },
                    device: device,
                    prefs: { autoConnect: !!prefs.autoConnect },
                    systemProxy: {
                        state: state ? state.stage : 'off',
                        network: state ? state.network : null,
                        appliedAt: state ? (state.appliedAt || '') : '',
                        savedAt: state ? (state.savedAt || '') : '',
                        restorePending: !!(state && monitor.restorePending),
                        restoreMessage: monitor.restoreMessage || '',
                        target: sysproxy.proxyTarget
                    },
                    status: status || null,
                    coreError: statusErr ? String(statusErr.message || statusErr) : '',
                    connectPending: op === 'connect' || op === 'autoConnect'
                });
            }

            if (!info.running) {
                respond(null, null);
                return;
            }
            fetchStatus(function (err, status) {
                if (err) {
                    monitor.coreReachable = false;
                    respond(null, err);
                    return;
                }
                monitor.coreReachable = true;
                monitor.lastStatus = status;
                monitor.lastStatusAt = Date.now();
                respond(status, null);
            });
        });
    });
}

function handleConnect(msg) {
    whenReady(function () {
        if (env.initError) return fail(msg, env.initError);
        beginOp('connect', msg, doConnect);
    });
}

function handleDisconnect(msg) {
    whenReady(function () {
        if (env.initError) return fail(msg, env.initError);
        beginOp('disconnect', msg, doDisconnect);
    });
}

function handleRepairProxy(msg) {
    whenReady(function () {
        if (env.initError) return fail(msg, env.initError);
        beginOp('repair', msg, doRepair);
    });
}

function handleEnsureCore(msg) {
    whenReady(function () {
        if (env.initError) return fail(msg, env.initError);
        runScript('start', function (err, info) {
            var started = !!(info && (info.started || info.running || (info.pid && info.pid > 0)));
            if (err || !started) {
                return fail(msg, 'cannot start the VPN core: ' + ((info && (info.error || info.raw)) || (err && err.message) || 'unknown error'));
            }
            waitForApi(API_WAIT_MS, function (werr) {
                if (werr) return fail(msg, 'the VPN core did not answer: ' + (werr.message || werr));
                msg.respond({
                    returnValue: true,
                    running: true,
                    dataDir: env.dataDir,
                    dashboardUrl: DASHBOARD_URL
                });
            });
        });
    });
}

function handleLaunchLog(msg) {
    whenReady(function () {
        runScript('launchlog', function (err, info) {
            msg.respond({
                returnValue: true,
                log: (info && info.raw) || '',
                dataDir: env.dataDir
            });
        });
    });
}

function handleSetAutoConnect(msg) {
    whenReady(function () {
        var p = msg.payload || {};
        prefs.autoConnect = !!p.value;
        var ok = savePrefs();
        if (!ok) return fail(msg, 'cannot save preferences');
        msg.respond({ returnValue: true, autoConnect: prefs.autoConnect });
    });
}

var ALLOWED_API = {
    GET: [
        /^\/api\/status$/,
        /^\/api\/accounts$/,
        /^\/api\/settings$/,
        /^\/api\/locations$/,
        /^\/api\/logs$/,
        /^\/api\/usage$/,
        /^\/api\/warp$/,
        /^\/api\/routing$/,
        /^\/api\/signin\/[A-Za-z0-9_-]+$/
    ],
    POST: [
        /^\/api\/accounts\/order$/,
        /^\/api\/accounts\/[A-Za-z0-9_-]+\/(activate|enabled|refresh)$/,
        /^\/api\/signin$/,
        /^\/api\/signin\/[A-Za-z0-9_-]+$/,
        /^\/api\/locations\/ping$/,
        /^\/api\/location$/,
        /^\/api\/test$/,
        /^\/api\/retry$/,
        /^\/api\/proxy\/restart$/,
        /^\/api\/settings\/reset$/,
        /^\/api\/warp\/test$/
    ],
    PUT: [/^\/api\/settings$/],
    DELETE: [
        /^\/api\/accounts\/[A-Za-z0-9_-]+$/,
        /^\/api\/signin\/[A-Za-z0-9_-]+$/,
        /^\/api\/usage$/
    ]
};

function validateApiPath(method, raw) {
    if (!raw || raw.charAt(0) !== '/') return 'invalid path';
    var q = raw.indexOf('?');
    var pathname = q >= 0 ? raw.slice(0, q) : raw;
    var query = q >= 0 ? raw.slice(q) : '';
    if (pathname.indexOf('..') >= 0 || pathname.indexOf('//') >= 0) return 'invalid path';
    if (query && !(pathname === '/api/logs' && /^\?after=\d+$/.test(query))) return 'invalid query';
    var list = ALLOWED_API[method];
    if (!list) return 'method not allowed: ' + method;
    for (var i = 0; i < list.length; i++) {
        if (list[i].test(pathname)) return '';
    }
    return 'not allowed: ' + method + ' ' + pathname;
}

function handleApi(msg) {
    whenReady(function () {
        var p = msg.payload || {};
        var method = String(p.method || 'GET').toUpperCase();
        var raw = String(p.path || '');
        var bad = validateApiPath(method, raw);
        if (bad) return fail(msg, bad);

        var timeoutMs = 20000;
        if (raw.indexOf('/api/test') === 0) timeoutMs = 60000;
        else if (raw.indexOf('/api/locations/ping') === 0) timeoutMs = 180000;
        else if (raw.indexOf('/api/signin') === 0) timeoutMs = 60000;
        else if (raw.indexOf('/api/proxy/restart') === 0) timeoutMs = 60000;
        else if (raw.indexOf('/api/retry') === 0) timeoutMs = 30000;

        var body = p.body;
        core.request(method, raw, body === undefined ? undefined : body, { timeoutMs: timeoutMs }, function (err, res) {
            if (err) {
                return fail(msg, 'the VPN core did not answer: ' + (err.message || err), { offline: true });
            }
            var ok = res.status >= 200 && res.status < 300;
            var out = { returnValue: ok, status: res.status, data: res.data };
            if (!ok) out.errorText = apiErrorText(res);
            msg.respond(out);
        });
    });
}

function cleanup() {
    shuttingDown = true;
    try {
        if (monitor.timer) clearInterval(monitor.timer);
    } catch (e) { /* ignore */ }
    if (!service) return;
    try {
        if (global.unified_service) {
            if (service.cleanupUnified) service.cleanupUnified();
            return;
        }
    } catch (e) { /* ignore */ }
    try { if (service.handle && service.handle.unregister) service.handle.unregister(); } catch (e) { /* ignore */ }
    try { if (service.privateHandle && service.privateHandle.unregister) service.privateHandle.unregister(); } catch (e) { /* ignore */ }
    try { if (service.publicHandle && service.publicHandle.unregister) service.publicHandle.unregister(); } catch (e) { /* ignore */ }
}

function shutdown(code) {
    shuttingDown = true;
    try { dropKeepAlive(); } catch (e) { /* ignore */ }
    setTimeout(function () { process.exit(code); }, 50);
}

function main() {
    service = new Service(SERVICE_ID, null, { idleTimer: 8 });

    service.register('getState', handleGetState, undefined, {
        description: 'Returns the combined VPN, core and system proxy state',
        arguments: '{}'
    });
    service.register('connect', handleConnect, undefined, {
        description: 'Starts the core, turns the VPN on and points the TV proxy at it',
        arguments: '{}'
    });
    service.register('disconnect', handleDisconnect, undefined, {
        description: 'Turns the VPN off and gives the TV its own proxy back',
        arguments: '{}'
    });
    service.register('repairProxy', handleRepairProxy, undefined, {
        description: 'Stops the VPN and resets the TV proxy so the internet works again',
        arguments: '{}'
    });
    service.register('ensureCore', handleEnsureCore, undefined, {
        description: 'Starts the core and waits for its API',
        arguments: '{}'
    });
    service.register('api', handleApi, undefined, {
        description: 'Whitelisted bridge to the core dashboard API',
        arguments: '{method, path, body}'
    });
    service.register('launchLog', handleLaunchLog, undefined, {
        description: 'Last lines of the core launch log',
        arguments: '{}'
    });
    service.register('setAutoConnect', handleSetAutoConnect, undefined, {
        description: 'Stores the auto-connect preference',
        arguments: '{value: boolean}'
    });

    process.on('exit', cleanup);
    process.on('SIGTERM', function () { shutdown(0); });
    process.on('SIGINT', function () { shutdown(0); });
    process.on('uncaughtException', function (err) {
        log('uncaught exception: ' + ((err && err.stack) || err));
    });

    init();
}

main();
