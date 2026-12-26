'use strict';

// Unit tests for lib/sysproxy.js with a fake connectionmanager bus.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mod = require('../lib/sysproxy');
const SystemProxy = mod.SystemProxy;

function direct() {
    return { method: 'direct', servers: [], excludes: [], url: '' };
}

function makeLuna() {
    const luna = {
        calls: [],
        failSetProxy: false,
        active: 'wired',
        networks: {
            wired: { state: 'connected', interfaceName: 'eth0', ipAddress: '192.168.1.20', proxyInfo: direct() },
            wifi: { state: 'disconnected', interfaceName: 'wlan0', ssid: '', proxyInfo: direct() }
        },
        failUris: {}
    };
    luna.busCall = function (uri, payload, cb) {
        const m = /\/([^/]+)$/.exec(uri)[1];
        luna.calls.push({ uri: uri, method: m, payload: payload });
        setImmediate(function () {
            if (!/^luna:\/\/(com\.webos\.service|com\.palm)\.connectionmanager\//.test(uri)) {
                return cb(null, { returnValue: false, errorText: 'service not found', errorCode: -1 });
            }
            if (m === 'getStatus') {
                return cb(null, {
                    returnValue: true,
                    isInternetConnectionAvailable: true,
                    wired: JSON.parse(JSON.stringify(luna.networks.wired)),
                    wifi: JSON.parse(JSON.stringify(luna.networks.wifi))
                });
            }
            if (m === 'findProxyForURL') {
                const net = luna.networks[luna.active];
                const p = net ? net.proxyInfo : direct();
                const s = (p.method === 'manual' && p.servers && p.servers.length) ? 'PROXY ' + p.servers[0] + '; DIRECT' : 'DIRECT';
                return cb(null, { returnValue: true, proxy: s });
            }
            if (m === 'setProxy') {
                if (luna.failSetProxy) return cb(null, { returnValue: false, errorText: 'permission denied', errorCode: 1 });
                const target = payload.ssid ? luna.networks.wifi : luna.networks.wired;
                target.proxyInfo = {
                    method: payload.method,
                    servers: payload.servers || [],
                    excludes: payload.excludes || [],
                    url: payload.url || ''
                };
                return cb(null, { returnValue: true });
            }
            cb(new Error('unknown method ' + m));
        });
    };
    return luna;
}

function makeProxy(luna, extra) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysproxy-test-'));
    const statePath = path.join(dir, 'sysproxy.state.json');
    const opts = Object.assign({
        busCall: luna.busCall,
        statePath: statePath,
        readRoute: function () { return luna.route || null; },
        getInterfaces: function () { return luna.ifaces || {}; }
    }, extra || {});
    const proxy = new SystemProxy(opts);
    return { proxy: proxy, statePath: statePath, dir: dir };
}

function pcall(fn) {
    return new Promise(function (resolve, reject) {
        fn(function (err, res) { if (err) reject(err); else resolve(res); });
    });
}

test('proxy value helpers', function () {
    assert.deepStrictEqual(mod.normalizeProxy({ method: 'manual', servers: ['Proxy.Corp:3128'], excludes: ['*.corp', 'localhost'] }), {
        method: 'manual', servers: ['proxy.corp:3128'], excludes: ['*.corp', 'localhost'], url: ''
    });
    assert.deepStrictEqual(mod.normalizeProxy({ method: 'auto', url: 'http://wpad/wpad.dat' }), {
        method: 'auto', servers: [], excludes: [], url: 'http://wpad/wpad.dat'
    });
    assert.deepStrictEqual(mod.normalizeProxy(null), { method: 'direct', servers: [], excludes: [], url: '' });
    assert.deepStrictEqual(mod.normalizeProxy({ method: 'weird' }).method, 'direct');
    assert.ok(mod.proxyEqual({ method: 'manual', servers: ['A:1'] }, { method: 'manual', servers: ['a:1'] }));
    assert.ok(!mod.proxyEqual({ method: 'manual', servers: ['a:1'] }, { method: 'direct' }));
    assert.ok(mod.isOurProxy({ method: 'manual', servers: ['127.0.0.1:10810'] }));
    assert.ok(!mod.isOurProxy({ method: 'manual', servers: ['127.0.0.1:10811'] }));
    assert.ok(!mod.isOurProxy(direct()));
    assert.ok(mod.proxyStringIsTarget('PROXY 127.0.0.1:10810; DIRECT', '127.0.0.1:10810'));
    assert.ok(!mod.proxyStringIsTarget('DIRECT', '127.0.0.1:10810'));
    assert.ok(!mod.proxyStringIsTarget('PROXY 10.0.0.1:8080', '127.0.0.1:10810'));
    assert.deepStrictEqual(mod.proxyPayload({ method: 'manual', servers: ['127.0.0.1:10810'], excludes: ['localhost'] }, { kind: 'wifi', ssid: 'Home' }), {
        method: 'manual', servers: ['127.0.0.1:10810'], excludes: ['localhost'], ssid: 'Home'
    });
    assert.deepStrictEqual(mod.proxyPayload(direct(), { kind: 'wired' }), { method: 'direct' });
    assert.strictEqual(mod.hexToIPv4('0101A8C0'), '192.168.1.1');
    assert.strictEqual(mod.hexToIPv4('zz'), '');
});

test('connectedNetwork follows the default route and falls back to interfaces', function () {
    const status = {
        wired: { state: 'connected', interfaceName: 'eth0' },
        wifi: { state: 'connected', interfaceName: 'wlan0', ssid: 'Home' }
    };
    assert.strictEqual(mod.connectedNetwork(status, { device: 'wlan0' }, function () { return {}; }).kind, 'wifi');
    assert.strictEqual(mod.connectedNetwork(status, { device: 'eth0' }, function () { return {}; }).kind, 'wired');
    assert.strictEqual(mod.connectedNetwork(status, { device: 'usb0' }, function () { return {}; }), null);
    // No route table: use the interface list.
    const ifaces = { wlan0: [{ family: 'IPv4', internal: false }] };
    assert.strictEqual(mod.connectedNetwork(status, null, function () { return ifaces; }).kind, 'wifi');
    // Single candidate without route info.
    assert.strictEqual(mod.connectedNetwork({ wired: { state: 'connected', interfaceName: 'eth0' } }, null, function () { return {}; }).kind, 'wired');
    // WiFi without a connected state is not a candidate.
    assert.strictEqual(mod.connectedNetwork({ wifi: { state: 'disconnected', interfaceName: 'wlan0', ssid: 'Home' } }, null, function () { return {}; }), null);
    assert.strictEqual(mod.connectedNetwork({ wifi: { state: 'connected', interfaceName: 'wlan0' } }, null, function () { return {}; }), null);
});

test('sameNetwork compares kind, ssid and interface', function () {
    assert.ok(mod.sameNetwork({ kind: 'wired', interfaceName: 'eth0' }, { kind: 'wired', interfaceName: 'eth0' }));
    assert.ok(mod.sameNetwork({ kind: 'wifi', ssid: 'A' }, { kind: 'wifi', ssid: 'A', interfaceName: 'wlan0' }));
    assert.ok(!mod.sameNetwork({ kind: 'wifi', ssid: 'A' }, { kind: 'wifi', ssid: 'B' }));
    assert.ok(!mod.sameNetwork({ kind: 'wired' }, { kind: 'wifi', ssid: 'A' }));
    assert.ok(!mod.sameNetwork({ kind: 'wired', interfaceName: 'eth0' }, { kind: 'wired', interfaceName: 'eth1' }));
});

test('prepare, apply and restore give the original proxy back', async function () {
    const luna = makeLuna();
    const env = makeProxy(luna);
    const proxy = env.proxy;

    const snap = await pcall(function (cb) { proxy.prepare(cb); });
    assert.strictEqual(snap.stage, 'prepared');
    assert.strictEqual(snap.originalProxy.method, 'direct');
    assert.strictEqual(snap.network.kind, 'wired');
    assert.ok(fs.existsSync(env.statePath));

    const applied = await pcall(function (cb) { proxy.apply(cb); });
    assert.strictEqual(applied.stage, 'applied');
    assert.deepStrictEqual(luna.networks.wired.proxyInfo.servers, ['127.0.0.1:10810']);
    assert.deepStrictEqual(luna.networks.wired.proxyInfo.excludes, ['127.0.0.1', '::1', 'localhost']);
    assert.strictEqual(luna.networks.wired.proxyInfo.method, 'manual');
    assert.deepStrictEqual(luna.networks.wifi.proxyInfo, direct());

    const res = await pcall(function (cb) { proxy.restore(cb); });
    assert.deepStrictEqual(res, { restored: true, reason: 'restored', network: { kind: 'wired', interfaceName: 'eth0', ipAddress: '192.168.1.20' } });
    assert.deepStrictEqual(luna.networks.wired.proxyInfo, direct());
    assert.ok(!fs.existsSync(env.statePath));

    // Restoring again is a no-op.
    const again = await pcall(function (cb) { proxy.restore(cb); });
    assert.strictEqual(again.reason, 'none');
    fs.rmSync(env.dir, { recursive: true, force: true });
});

test('the user proxy (manual with excludes) is preserved', async function () {
    const luna = makeLuna();
    luna.networks.wired.proxyInfo = { method: 'manual', servers: ['proxy.corp:3128'], excludes: ['*.corp', 'localhost'], url: '' };
    const env = makeProxy(luna);
    await pcall(function (cb) { env.proxy.prepare(cb); });
    await pcall(function (cb) { env.proxy.apply(cb); });
    assert.deepStrictEqual(luna.networks.wired.proxyInfo.servers, ['127.0.0.1:10810']);
    const res = await pcall(function (cb) { env.proxy.restore(cb); });
    assert.strictEqual(res.restored, true);
    assert.deepStrictEqual(luna.networks.wired.proxyInfo, { method: 'manual', servers: ['proxy.corp:3128'], excludes: ['*.corp', 'localhost'], url: '' });
    fs.rmSync(env.dir, { recursive: true, force: true });
});

test('a second prepare is refused while a change is pending', async function () {
    const luna = makeLuna();
    const env = makeProxy(luna);
    await pcall(function (cb) { env.proxy.prepare(cb); });
    await pcall(function (cb) { env.proxy.apply(cb); });
    await assert.rejects(pcall(function (cb) { env.proxy.prepare(cb); }), /already pending/);
    fs.rmSync(env.dir, { recursive: true, force: true });
});

test('apply fails when the proxy does not take effect', async function () {
    const luna = makeLuna();
    const env = makeProxy(luna);
    luna.failSetProxy = true;
    await pcall(function (cb) { env.proxy.prepare(cb); });
    await assert.rejects(pcall(function (cb) { env.proxy.apply(cb); }), /permission denied/);
    // The record is still there and restore clears it since the live proxy never changed.
    const res = await pcall(function (cb) { env.proxy.restore(cb); });
    assert.strictEqual(res.reason, 'already_original');
    assert.ok(!fs.existsSync(env.statePath));
    luna.failSetProxy = false;
    fs.rmSync(env.dir, { recursive: true, force: true });
});

test('apply fails verification when findProxyForURL does not report the proxy', async function () {
    const luna = makeLuna();
    const env = makeProxy(luna);
    // setProxy answers ok but changes nothing.
    const realBus = luna.busCall;
    luna.busCall = function (uri, payload, cb) {
        if (/\/setProxy$/.test(uri)) return setImmediate(function () { cb(null, { returnValue: true }); });
        return realBus(uri, payload, cb);
    };
    const proxy = new SystemProxy({ busCall: luna.busCall, statePath: env.statePath, readRoute: function () { return null; }, getInterfaces: function () { return {}; } });
    await pcall(function (cb) { proxy.prepare(cb); });
    await assert.rejects(pcall(function (cb) { proxy.apply(cb); }), /did not take effect/);
    fs.rmSync(env.dir, { recursive: true, force: true });
});

test('restore leaves a proxy someone else changed alone', async function () {
    const luna = makeLuna();
    const env = makeProxy(luna);
    await pcall(function (cb) { env.proxy.prepare(cb); });
    await pcall(function (cb) { env.proxy.apply(cb); });
    luna.networks.wired.proxyInfo = { method: 'manual', servers: ['10.0.0.9:8080'], excludes: [], url: '' };
    const res = await pcall(function (cb) { env.proxy.restore(cb); });
    assert.strictEqual(res.restored, false);
    assert.strictEqual(res.reason, 'conflict');
    assert.deepStrictEqual(luna.networks.wired.proxyInfo.servers, ['10.0.0.9:8080']);
    assert.ok(!fs.existsSync(env.statePath));
    fs.rmSync(env.dir, { recursive: true, force: true });
});

test('restore is pending after the TV moved to another network', async function () {
    const luna = makeLuna();
    const env = makeProxy(luna);
    await pcall(function (cb) { env.proxy.prepare(cb); });
    await pcall(function (cb) { env.proxy.apply(cb); });
    // Switch to a wifi network with its own (direct) proxy.
    luna.networks.wired.state = 'disconnected';
    luna.networks.wifi.state = 'connected';
    luna.networks.wifi.ssid = 'Cafe';
    luna.active = 'wifi';

    await assert.rejects(pcall(function (cb) { env.proxy.restore(cb); }), function (err) {
        return err.code === 'RESTORE_PENDING';
    });
    assert.ok(fs.existsSync(env.statePath));
    assert.deepStrictEqual(luna.networks.wifi.proxyInfo, direct());
    assert.deepStrictEqual(luna.networks.wired.proxyInfo.servers, ['127.0.0.1:10810']);

    // Back on the original network the restore goes through.
    luna.networks.wired.state = 'connected';
    luna.networks.wifi.state = 'disconnected';
    luna.networks.wifi.ssid = '';
    luna.active = 'wired';
    const res = await pcall(function (cb) { env.proxy.restore(cb); });
    assert.strictEqual(res.restored, true);
    assert.deepStrictEqual(luna.networks.wired.proxyInfo, direct());
    fs.rmSync(env.dir, { recursive: true, force: true });
});

test('restore is pending without any network', async function () {
    const luna = makeLuna();
    const env = makeProxy(luna);
    await pcall(function (cb) { env.proxy.prepare(cb); });
    await pcall(function (cb) { env.proxy.apply(cb); });
    luna.networks.wired.state = 'disconnected';
    await assert.rejects(pcall(function (cb) { env.proxy.restore(cb); }), function (err) {
        return err.code === 'RESTORE_PENDING';
    });
    fs.rmSync(env.dir, { recursive: true, force: true });
});

test('ensureDirectIfOurs repairs a lost state file', async function () {
    const luna = makeLuna();
    const env = makeProxy(luna);
    // No state file, but the live proxy still points at our port.
    luna.networks.wired.proxyInfo = { method: 'manual', servers: ['127.0.0.1:10810'], excludes: [], url: '' };
    const res = await pcall(function (cb) { env.proxy.ensureDirectIfOurs(cb); });
    assert.deepStrictEqual(res, { needed: true, restored: true, reason: 'directed' });
    assert.deepStrictEqual(luna.networks.wired.proxyInfo, direct());

    // Nothing of ours: leave it alone.
    luna.networks.wired.proxyInfo = { method: 'manual', servers: ['10.0.0.9:8080'], excludes: [], url: '' };
    const res2 = await pcall(function (cb) { env.proxy.ensureDirectIfOurs(cb); });
    assert.strictEqual(res2.restored, false);
    assert.deepStrictEqual(luna.networks.wired.proxyInfo.servers, ['10.0.0.9:8080']);
    fs.rmSync(env.dir, { recursive: true, force: true });
});

test('falls back to the older connectionmanager service uri', async function () {
    const luna = makeLuna();
    const env = makeProxy(luna);
    luna.busCall = (function (real) {
        return function (uri, payload, cb) {
            if (uri.indexOf('luna://com.webos.service.connectionmanager/') === 0) {
                return setImmediate(function () { cb(null, { returnValue: false, errorText: 'unknown service', errorCode: -1 }); });
            }
            return real(uri, payload, cb);
        };
    })(luna.busCall);
    const proxy = new SystemProxy({ busCall: luna.busCall, statePath: env.statePath, readRoute: function () { return null; }, getInterfaces: function () { return {}; } });
    const res = await pcall(function (cb) { proxy.getStatus(cb); });
    assert.strictEqual(res.returnValue, true);
    assert.strictEqual(proxy.activeUri, 'luna://com.palm.connectionmanager');
    fs.rmSync(env.dir, { recursive: true, force: true });
});
