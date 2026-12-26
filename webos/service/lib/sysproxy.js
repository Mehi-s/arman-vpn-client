'use strict';

// System proxy management for webOS through the connection manager Luna
// service (com.webos.service.connectionmanager, with the older
// com.palm.connectionmanager as fallback).
//
// The flow keeps the user's TV connected to the internet at all times:
//   prepare()  snapshot the current network and proxy into a state file
//   apply()    switch the proxy to our local SOCKS/HTTP port and verify it
//   restore()  put the original proxy back, only when the live proxy is still
//              the one we applied and the TV is on the same network
// If the TV has moved to another network since apply(), restore() reports
// RESTORE_PENDING and leaves the new network untouched.
//
// All luna calls are injected (busCall) and the route/interface readers can be
// replaced, so the whole flow is testable off-device. ES5 only (Node 0.12).

var fs = require('fs');
var path = require('path');
var os = require('os');

var STATE_FILE = 'sysproxy.state.json';
var DEFAULT_TARGET = '127.0.0.1:10810';
var DEFAULT_EXCLUDES = ['127.0.0.1', 'localhost', '::1'];
var CONNECTED_STATES = { connected: 1, online: 1, ready: 1, associated: 1 };

function trim(s) {
    return String(s === undefined || s === null ? '' : s).replace(/^\s+|\s+$/g, '');
}

function trimLower(s) {
    return trim(s).toLowerCase();
}

// ---------------------------------------------------------------------------
// /proc/net/route parsing
// ---------------------------------------------------------------------------

function hexToIPv4(hex) {
    if (!/^[0-9a-fA-F]{8}$/.test(hex)) return '';
    var b = [
        parseInt(hex.substr(6, 2), 16),
        parseInt(hex.substr(4, 2), 16),
        parseInt(hex.substr(2, 2), 16),
        parseInt(hex.substr(0, 2), 16)
    ];
    return b.join('.');
}

// readDefaultRouteFromProc returns {device, gateway} for the IPv4 default
// route, or null when /proc/net/route is unreadable or has no default route.
function readDefaultRouteFromProc() {
    var text;
    try {
        text = fs.readFileSync('/proc/net/route', 'utf8');
    } catch (e) {
        return null;
    }
    var lines = text.split(/\r?\n/);
    for (var i = 1; i < lines.length; i++) {
        var f = trim(lines[i]).split(/\s+/);
        if (f.length < 8) continue;
        // Destination and Mask both 0.0.0.0 -> default route; flags & RTF_UP.
        if (f[1] !== '00000000' || f[7] !== '00000000') continue;
        var flags = parseInt(f[3], 16);
        if (!(flags & 0x1)) continue;
        return { device: f[0], gateway: hexToIPv4(f[2]) };
    }
    return null;
}

// ---------------------------------------------------------------------------
// Proxy value helpers
// ---------------------------------------------------------------------------

function splitList(v) {
    if (!v) return [];
    if (typeof v === 'string') v = v.split(',');
    var out = [];
    if (v && v.length) {
        for (var i = 0; i < v.length; i++) {
            var s = trimLower(v[i]);
            if (s) out.push(s);
        }
    }
    return out;
}

// normalizeProxy turns any connectionmanager proxyInfo shape into
// {method: 'direct'|'manual'|'auto', servers: [], excludes: [], url: ''}
// with sorted, lower-cased lists so two proxies compare by value.
function normalizeProxy(raw) {
    if (raw && typeof raw === 'object' && raw.proxyInfo && typeof raw.proxyInfo === 'object') {
        raw = raw.proxyInfo;
    }
    raw = (raw && typeof raw === 'object') ? raw : {};
    var method = trimLower(raw.method || raw.proxyMethod || 'direct');
    if (method !== 'manual' && method !== 'auto') method = 'direct';
    if (method === 'direct') {
        return { method: 'direct', servers: [], excludes: [], url: '' };
    }
    var servers = splitList(raw.servers || raw.proxyServers || raw.server || raw.proxyServer);
    var excludes = splitList(raw.excludes || raw.proxyExcludes || raw.exclude);
    var url = method === 'auto' ? trim(raw.url || raw.pacUrl || raw.autoProxyUrl || '') : '';
    servers.sort();
    excludes.sort();
    return { method: method, servers: servers, excludes: excludes, url: url };
}

function proxyEqual(a, b) {
    var na = normalizeProxy(a);
    var nb = normalizeProxy(b);
    return na.method === nb.method &&
        na.url === nb.url &&
        na.servers.join(',') === nb.servers.join(',') &&
        na.excludes.join(',') === nb.excludes.join(',');
}

function isOurProxy(raw, target) {
    target = trimLower(target || DEFAULT_TARGET);
    var p = normalizeProxy(raw);
    if (p.method !== 'manual') return false;
    for (var i = 0; i < p.servers.length; i++) {
        if (p.servers[i] === target) return true;
    }
    return false;
}

// proxyStringIsTarget checks the findProxyForURL answer, e.g.
// "PROXY 127.0.0.1:10810; DIRECT" or "DIRECT".
function proxyStringIsTarget(proxyString, target) {
    target = trimLower(target || DEFAULT_TARGET);
    var parts = String(proxyString || '').split(';');
    for (var i = 0; i < parts.length; i++) {
        var t = trim(parts[i]);
        if (!t) continue;
        if (t.toUpperCase() === 'DIRECT') continue;
        var m = /^PROXY\s+(\S+)$/i.exec(t);
        if (m && trimLower(m[1]) === target) return true;
    }
    return false;
}

function proxyAllowsDirect(proxyString) {
    var parts = String(proxyString || '').split(';');
    for (var i = 0; i < parts.length; i++) {
        if (trim(parts[i]).toUpperCase() === 'DIRECT') return true;
    }
    return false;
}

// ---------------------------------------------------------------------------
// Network description
// ---------------------------------------------------------------------------

function pickNetwork(raw, kind) {
    if (!raw || typeof raw !== 'object') return null;
    var state = trimLower(raw.state || raw.status || raw.connectionState);
    if (state && !CONNECTED_STATES[state]) return null;
    var iface = trim(raw.interfaceName || raw.ifName || raw.interface || raw.device || '');
    var ssid = kind === 'wifi' ? trim(raw.ssid || raw.SSID || '') : '';
    if (kind === 'wifi' && !ssid) return null;
    if (kind === 'wired' && !state && !iface) return null;
    if (kind === 'wifi' && !state && !iface) return null;
    var network = { kind: kind, interfaceName: iface };
    if (ssid) network.ssid = ssid;
    var ip = trim(raw.ipAddress || raw.ip || '');
    if (ip) network.ipAddress = ip;
    network._raw = raw;
    return network;
}

function stripRaw(network) {
    if (!network) return null;
    var out = { kind: network.kind, interfaceName: network.interfaceName || '' };
    if (network.ssid) out.ssid = network.ssid;
    if (network.ipAddress) out.ipAddress = network.ipAddress;
    return out;
}

// connectedNetwork picks the network the TV is actually using: the one bound
// to the default route device from the kernel, or, without route info, the
// single connected interface that carries an IPv4 address.
function connectedNetwork(status, route, getInterfaces) {
    status = status || {};
    var candidates = [];
    var w = pickNetwork(status.wired, 'wired');
    if (w) candidates.push(w);
    var f = pickNetwork(status.wifi, 'wifi');
    if (f) candidates.push(f);
    if (!candidates.length) return null;

    var routeDevice = route && route.device ? trim(route.device) : '';
    if (routeDevice) {
        var i;
        for (i = 0; i < candidates.length; i++) {
            if (candidates[i].interfaceName === routeDevice) return candidates[i];
        }
        var noIface = [];
        for (i = 0; i < candidates.length; i++) {
            if (!candidates[i].interfaceName) noIface.push(candidates[i]);
        }
        if (noIface.length === 1 && candidates.length === 1) return noIface[0];
        return null;
    }

    var ifs = {};
    try { ifs = (getInterfaces || os.networkInterfaces)() || {}; } catch (e) { ifs = {}; }
    function hasIPv4(name) {
        if (!name) return false;
        var list = ifs[name];
        if (!list || !list.length) return false;
        for (var j = 0; j < list.length; j++) {
            var fam = list[j].family;
            if ((fam === 'IPv4' || fam === 4) && !list[j].internal) return true;
        }
        return false;
    }
    var withIp = [];
    var k;
    for (k = 0; k < candidates.length; k++) {
        if (hasIPv4(candidates[k].interfaceName)) withIp.push(candidates[k]);
    }
    if (withIp.length === 1) return withIp[0];
    if (withIp.length > 1) {
        for (k = 0; k < withIp.length; k++) {
            if (withIp[k].kind === 'wired') return withIp[k];
        }
        return withIp[0];
    }
    if (candidates.length === 1) return candidates[0];
    return null;
}

// sameNetwork decides whether a saved network description still matches the
// live one. Unknown fields (missing interface names, missing ssid) do not
// count as a mismatch by themselves.
function sameNetwork(a, b) {
    if (!a || !b) return false;
    if (a.kind !== b.kind) return false;
    if (a.ssid && b.ssid && a.ssid !== b.ssid) return false;
    if (a.interfaceName && b.interfaceName && a.interfaceName !== b.interfaceName) return false;
    return true;
}

// ---------------------------------------------------------------------------
// SystemProxy
// ---------------------------------------------------------------------------

function SystemProxy(opts) {
    opts = opts || {};
    this.busCall = opts.busCall;
    this.serviceUris = opts.serviceUris || [
        'luna://com.webos.service.connectionmanager',
        'luna://com.palm.connectionmanager'
    ];
    this.statePath = opts.statePath || '';
    this.proxyTarget = opts.proxyTarget || DEFAULT_TARGET;
    this.excludes = opts.excludes || DEFAULT_EXCLUDES.slice();
    this.readRoute = opts.readRoute || readDefaultRouteFromProc;
    this.getInterfaces = opts.getInterfaces || function () { return os.networkInterfaces(); };
    this.log = opts.log || function () {};
    this.activeUri = null;
    this.pending = false;
}

SystemProxy.prototype.call = function (method, payload, cb) {
    var self = this;
    var uris = [];
    if (self.activeUri) uris.push(self.activeUri);
    for (var i = 0; i < self.serviceUris.length; i++) {
        if (self.serviceUris[i] !== self.activeUri) uris.push(self.serviceUris[i]);
    }
    var idx = 0;
    var firstErr = null;

    function next(lastErr) {
        if (lastErr && !firstErr) firstErr = lastErr;
        if (idx >= uris.length) {
            cb(firstErr || lastErr || new Error('connection manager is not available'));
            return;
        }
        var uri = uris[idx++];
        var called = false;
        try {
            self.busCall(uri + '/' + method, payload, function (err, reply) {
                if (called) return;
                called = true;
                reply = reply || {};
                if (!err && reply.returnValue === false) {
                    err = new Error(reply.errorText || reply.error || ('luna call failed: ' + method));
                    err.lunaError = reply.errorCode || '';
                }
                if (err) {
                    if (self.activeUri === uri) self.activeUri = null;
                    next(err);
                    return;
                }
                self.activeUri = uri;
                cb(null, reply);
            });
        } catch (e) {
            if (self.activeUri === uri) self.activeUri = null;
            next(e);
        }
    }
    next();
};

SystemProxy.prototype.getStatus = function (cb) {
    this.call('getStatus', { subscribe: false }, cb);
};

SystemProxy.prototype.findProxy = function (cb) {
    this.call('findProxyForURL', { url: 'http://example.com/', host: 'example.com' }, function (err, reply) {
        if (err) return cb(err);
        var s = reply.proxy;
        if (s === undefined) s = reply.proxyForURL;
        if (s === undefined) s = reply.result;
        cb(null, String(s === undefined || s === null ? '' : s));
    });
};

SystemProxy.prototype.setProxy = function (proxy, network, cb) {
    this.call('setProxy', proxyPayload(proxy, network), function (err) {
        cb(err || null);
    });
};

SystemProxy.prototype.snapshot = function (cb) {
    var self = this;
    var route = null;
    try { route = self.readRoute(); } catch (e) { route = null; }
    self.getStatus(function (err, status) {
        if (err) return cb(err);
        var net = connectedNetwork(status, route, self.getInterfaces);
        var rawProxy = null;
        if (net && net._raw && net._raw.proxyInfo) rawProxy = net._raw.proxyInfo;
        if (!rawProxy && status && status.proxyInfo) rawProxy = status.proxyInfo;
        cb(null, {
            network: stripRaw(net),
            route: route ? { device: route.device, gateway: route.gateway || '' } : null,
            proxy: normalizeProxy(rawProxy || { method: 'direct' })
        });
    });
};

SystemProxy.prototype.readState = function () {
    if (!this.statePath) return null;
    try {
        var state = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
        if (state && typeof state === 'object' && state.network) return state;
    } catch (e) { /* missing or corrupt */ }
    return null;
};

SystemProxy.prototype.writeState = function (state) {
    if (!this.statePath) return false;
    try {
        var tmp = this.statePath + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
        fs.renameSync(tmp, this.statePath);
        return true;
    } catch (e) {
        this.log('cannot write proxy state: ' + (e && e.message));
        return false;
    }
};

SystemProxy.prototype.clearState = function () {
    if (!this.statePath) return;
    try { fs.unlinkSync(this.statePath); } catch (e) { /* already gone */ }
};

SystemProxy.prototype.makeApplied = function () {
    return {
        method: 'manual',
        servers: [this.proxyTarget],
        excludes: this.excludes.slice(),
        url: ''
    };
};

// prepare snapshots the current network and proxy. Fails when a previous
// change is still recorded (it has to be restored or resolved first).
SystemProxy.prototype.prepare = function (cb) {
    var self = this;
    var existing = self.readState();
    if (existing && existing.stage !== 'prepared') {
        return cb(new Error('a system proxy change is already pending'));
    }
    self.snapshot(function (err, cur) {
        if (err) return cb(err);
        if (!cur.network) return cb(new Error('no usable network connection'));
        var state = {
            stage: 'prepared',
            savedAt: new Date().toISOString(),
            network: cur.network,
            route: cur.route,
            originalProxy: cur.proxy,
            appliedProxy: null
        };
        if (!self.writeState(state)) return cb(new Error('cannot save the proxy state'));
        self.log('system proxy prepared for ' + describeNetwork(cur.network));
        cb(null, state);
    });
};

// apply switches the TV proxy to our local port and verifies it took effect.
SystemProxy.prototype.apply = function (cb) {
    var self = this;
    var state = self.readState();
    if (!state) return cb(new Error('no prepared proxy state'));
    if (state.stage === 'applied' || state.stage === 'applying') {
        if (state.stage === 'applied') return cb(null, state);
    }
    var applied = self.makeApplied();
    state.appliedProxy = applied;
    state.stage = 'applying';
    self.pending = true;
    if (!self.writeState(state)) {
        self.pending = false;
        return cb(new Error('cannot save the proxy state'));
    }
    self.setProxy(applied, state.network, function (err) {
        if (err) {
            self.pending = false;
            return cb(err);
        }
        self.findProxy(function (ferr, proxyString) {
            if (ferr) {
                self.pending = false;
                return cb(ferr);
            }
            if (!proxyStringIsTarget(proxyString, self.proxyTarget)) {
                self.pending = false;
                return cb(new Error('the system proxy did not take effect'));
            }
            state.stage = 'applied';
            state.appliedAt = new Date().toISOString();
            if (!self.writeState(state)) {
                self.pending = false;
                return cb(new Error('cannot save the proxy state'));
            }
            self.pending = false;
            self.log('system proxy applied on ' + describeNetwork(state.network));
            cb(null, state);
        });
    });
};

SystemProxy.prototype.setAndVerify = function (proxy, network, cb) {
    var self = this;
    self.setProxy(proxy, network, function (err) {
        if (err) return cb(err);
        self.findProxy(function (ferr, proxyString) {
            if (ferr) return cb(ferr);
            var want = normalizeProxy(proxy);
            var ok;
            if (want.method === 'direct') {
                ok = proxyAllowsDirect(proxyString);
            } else if (want.method === 'manual') {
                ok = true;
                for (var i = 0; i < want.servers.length; i++) {
                    if (!proxyStringIsTarget(proxyString, want.servers[i])) { ok = false; break; }
                }
            } else {
                ok = true;
            }
            cb(null, ok);
        });
    });
};

function pendingError(message) {
    var e = new Error(message);
    e.code = 'RESTORE_PENDING';
    return e;
}

// restore puts the original proxy back. It refuses (RESTORE_PENDING) when the
// TV is no longer on the network the proxy was applied on, and leaves the
// proxy alone when somebody else changed it since.
SystemProxy.prototype.restore = function (cb) {
    var self = this;
    var state = self.readState();
    if (!state) return cb(null, { restored: false, reason: 'none' });
    self.snapshot(function (err, cur) {
        if (err) return cb(err);
        if (!cur.network) return cb(pendingError('no usable network connection'));
        if (!sameNetwork(state.network, cur.network)) {
            return cb(pendingError('the system proxy was applied on a different network'));
        }
        var original = normalizeProxy(state.originalProxy || { method: 'direct' });
        if (proxyEqual(cur.proxy, original)) {
            self.clearState();
            return cb(null, { restored: false, reason: 'already_original', network: cur.network });
        }
        if (!state.appliedProxy || !proxyEqual(cur.proxy, state.appliedProxy)) {
            // Someone else changed the proxy since we applied ours.
            self.clearState();
            return cb(null, { restored: false, reason: 'conflict' });
        }
        self.setAndVerify(original, cur.network, function (werr, ok) {
            if (werr) return cb(werr);
            if (!ok) return cb(new Error('restoring the system proxy did not take effect'));
            self.clearState();
            self.log('system proxy restored on ' + describeNetwork(cur.network));
            cb(null, { restored: true, reason: 'restored', network: cur.network });
        });
    });
};

// ensureDirectIfOurs is the repair path when the state file was lost: if the
// live proxy still points at our local port, switch the TV back to direct.
SystemProxy.prototype.ensureDirectIfOurs = function (cb) {
    var self = this;
    if (self.readState()) return cb(null, { needed: false, restored: false, reason: 'state_present' });
    self.snapshot(function (err, cur) {
        if (err) return cb(err);
        if (!cur.network || !isOurProxy(cur.proxy, self.proxyTarget)) {
            return cb(null, { needed: false, restored: false, reason: 'not_ours' });
        }
        self.setAndVerify({ method: 'direct', servers: [], excludes: [], url: '' }, cur.network, function (werr, ok) {
            if (werr) return cb(werr);
            if (!ok) return cb(new Error('switching the system proxy off did not take effect'));
            self.log('system proxy was still pointing at the core; switched back to direct');
            cb(null, { needed: true, restored: true, reason: 'directed' });
        });
    });
};

// proxyPayload builds the setProxy arguments for a proxy on a network.
function proxyPayload(proxy, network) {
    var p = normalizeProxy(proxy);
    var payload = { method: p.method };
    if (p.method === 'manual') {
        payload.servers = p.servers.slice();
        payload.excludes = p.excludes.slice();
    } else if (p.method === 'auto') {
        payload.url = p.url;
    }
    if (network && network.kind === 'wifi' && network.ssid) {
        payload.ssid = network.ssid;
    }
    return payload;
}

function describeNetwork(net) {
    if (!net) return 'unknown network';
    if (net.kind === 'wifi') return 'wifi ' + (net.ssid || '') + (net.interfaceName ? ' (' + net.interfaceName + ')' : '');
    return 'wired' + (net.interfaceName ? ' (' + net.interfaceName + ')' : '');
}

exports.SystemProxy = SystemProxy;
exports.STATE_FILE = STATE_FILE;
exports.DEFAULT_TARGET = DEFAULT_TARGET;
exports.normalizeProxy = normalizeProxy;
exports.proxyEqual = proxyEqual;
exports.isOurProxy = isOurProxy;
exports.proxyStringIsTarget = proxyStringIsTarget;
exports.proxyPayload = proxyPayload;
exports.connectedNetwork = connectedNetwork;
exports.sameNetwork = sameNetwork;
exports.readDefaultRouteFromProc = readDefaultRouteFromProc;
exports.hexToIPv4 = hexToIPv4;
exports.describeNetwork = describeNetwork;
exports.pendingError = pendingError;
