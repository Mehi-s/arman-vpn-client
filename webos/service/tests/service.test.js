'use strict';

// End-to-end test of service.js: real arman-run.sh, a fake core speaking the
// dashboard API on 127.0.0.1:10820, and a fake Luna bus with a connection
// manager that stores a proxy per network.
//
// Needs `sh` on PATH (Git Bash on Windows, /bin/sh elsewhere).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const Module = require('module');

const SRC = path.resolve(__dirname, '..');
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

function hostRouteDevice() {
    try {
        const lines = fs.readFileSync('/proc/net/route', 'utf8').split(/\r?\n/);
        for (let i = 1; i < lines.length; i++) {
            const f = lines[i].trim().split(/\s+/);
            if (f.length < 8) continue;
            if (f[1] === '00000000' && f[7] === '00000000' && (parseInt(f[3], 16) & 1)) return f[0];
        }
    } catch (e) { /* not Linux */ }
    return '';
}

function clone(o) { return JSON.parse(JSON.stringify(o)); }

function direct() { return { method: 'direct', servers: [], excludes: [], url: '' }; }

function makeLuna(iface) {
    const luna = {
        calls: [],
        failSetProxy: false,
        active: 'wired',
        networks: {
            wired: { state: 'connected', interfaceName: iface, ipAddress: '192.168.1.20', proxyInfo: direct() },
            wifi: { state: 'disconnected', interfaceName: iface, ssid: '', proxyInfo: direct() }
        }
    };
    luna.busCall = function (uri, payload, cb) {
        const m = uri.slice(uri.lastIndexOf('/') + 1);
        luna.calls.push(uri);
        setImmediate(function () {
            if (!/^luna:\/\/(com\.webos\.service|com\.palm)\.connectionmanager\//.test(uri)) {
                return cb(null, { returnValue: false, errorText: 'service not found' });
            }
            if (m === 'getStatus') {
                return cb(null, {
                    returnValue: true,
                    isInternetConnectionAvailable: true,
                    wired: clone(luna.networks.wired),
                    wifi: clone(luna.networks.wifi)
                });
            }
            if (m === 'findProxyForURL') {
                const p = luna.networks[luna.active].proxyInfo;
                const s = (p.method === 'manual' && p.servers.length) ? 'PROXY ' + p.servers[0] + '; DIRECT' : 'DIRECT';
                return cb(null, { returnValue: true, proxy: s });
            }
            if (m === 'setProxy') {
                if (luna.failSetProxy) return cb(null, { returnValue: false, errorText: 'permission denied' });
                const target = payload.ssid ? luna.networks.wifi : luna.networks.wired;
                target.proxyInfo = {
                    method: payload.method,
                    servers: payload.servers || [],
                    excludes: payload.excludes || [],
                    url: payload.url || ''
                };
                return cb(null, { returnValue: true });
            }
            cb(null, { returnValue: false, errorText: 'unknown method ' + m });
        });
    };
    return luna;
}

function makeFakeServiceClass(bus) {
    function FakeService(busId, am, options) {
        this.busId = busId;
        this.options = options || {};
        this.handlers = {};
        this.handle = { unregister: function () { FakeService.unregistered = true; } };
        const am2 = {
            seq: 0,
            active: {},
            create: function (name, cb) {
                const act = { activityId: name + '-' + (++am2.seq) };
                am2.active[act.activityId] = true;
                setTimeout(function () { cb(act); }, 0);
            },
            complete: function (act, cb) {
                delete am2.active[act.activityId];
                if (cb) setTimeout(function () { cb(act); }, 0);
            }
        };
        this.activityManager = am2;
        FakeService.instances.push(this);
    }
    FakeService.prototype.register = function (name, cb) { this.handlers[name] = cb; };
    FakeService.prototype.call = function (uri, payload, cb) {
        bus.busCall(uri, payload, function (err, reply) {
            cb({ payload: reply || { returnValue: false, errorText: String((err && err.message) || err) } });
        });
    };
    FakeService.instances = [];
    return FakeService;
}

function invoke(svc, name, payload, timeoutMs) {
    return new Promise(function (resolve, reject) {
        const h = svc.handlers[name];
        if (!h) return reject(new Error('no handler ' + name));
        const timer = setTimeout(function () { reject(new Error('timeout waiting for ' + name)); }, timeoutMs || 30000);
        let responded = false;
        h({
            payload: payload || {},
            respond: function (obj) {
                if (responded) return;
                responded = true;
                clearTimeout(timer);
                resolve(obj);
            }
        });
    });
}

async function waitFor(fn, timeoutMs, label) {
    const deadline = Date.now() + (timeoutMs || 15000);
    for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() >= deadline) throw new Error('timeout waiting for ' + (label || 'condition'));
        await sleep(150);
    }
}

function portFree(port) {
    return new Promise(function (resolve) {
        const srv = net.createServer();
        srv.once('error', function () { resolve(false); });
        srv.listen(port, '127.0.0.1', function () {
            srv.close(function () { resolve(true); });
        });
    });
}

const TEST_PORT = 20820;

test('service end to end', async function (t) {
    if (!(await portFree(TEST_PORT))) {
        throw new Error('127.0.0.1:' + TEST_PORT + ' is already in use; stop whatever listens there before running the tests');
    }
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arman-webos-test-'));
    const svcDir = path.join(tmpRoot, 'service');
    const dataDir = path.join(tmpRoot, 'data');
    const dataDirArg = dataDir.replace(/\\/g, '/');
    const modeFile = path.join(dataDir, 'fake-mode.txt');

    fs.mkdirSync(path.join(svcDir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(svcDir, 'bin'), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    ['arman-run.sh', 'VERSION'].forEach(function (f) {
        fs.copyFileSync(path.join(SRC, f), path.join(svcDir, f));
    });
    ['coreapi.js', 'sysproxy.js'].forEach(function (f) {
        fs.copyFileSync(path.join(SRC, 'lib', f), path.join(svcDir, 'lib', f));
    });
    // The service uses port 10820 on a TV; the test copy uses another port so
    // it never collides with a real Arman VPN core running on this computer.
    const serviceJs = fs.readFileSync(path.join(SRC, 'service.js'), 'utf8');
    const patched = serviceJs.replace('var CORE_PORT = 10820;', 'var CORE_PORT = ' + TEST_PORT + ';');
    assert.notStrictEqual(patched, serviceJs, 'CORE_PORT constant not found in service.js');
    fs.writeFileSync(path.join(svcDir, 'service.js'), patched, 'utf8');
    fs.writeFileSync(path.join(dataDir, 'fake-port.txt'), String(TEST_PORT), 'utf8');
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'fake-core.js'), path.join(dataDir, 'fake-core.js'));

    const nodePath = process.execPath.replace(/\\/g, '/');
    // The marker argument puts "arman-vpn-core" in the process command line,
    // which is how arman-run.sh recognises its own core process.
    fs.writeFileSync(path.join(svcDir, 'bin', 'arman-vpn-core-linux-armv7'),
        '#!/bin/sh\nexec "' + nodePath + '" "$HOME/fake-core.js" arman-vpn-core "$@"\n', 'utf8');

    process.env.ARMAN_DATA_DIR = dataDirArg;

    const luna = makeLuna(hostRouteDevice() || 'eth0');
    const FakeService = makeFakeServiceClass(luna);
    const origLoad = Module._load;
    Module._load = function (request, parent) {
        if (request === 'webos-service' && parent && parent.filename && parent.filename.indexOf(svcDir) === 0) {
            return FakeService;
        }
        return origLoad.apply(this, arguments);
    };

    const svcPath = path.join(svcDir, 'service.js');
    require(svcPath);
    const svc = FakeService.instances[0];
    assert.ok(svc, 'service registered');
    assert.strictEqual(svc.busId, 'com.mehis.armanvpn.service');

    async function state() {
        const s = await invoke(svc, 'getState', {});
        assert.strictEqual(s.returnValue, true, 'getState ok');
        return s;
    }

    try {
        await t.test('getState before connect', async function () {
            await waitFor(async function () { return FakeService.instances.length > 0; }, 3000, 'service');
            const s = await waitFor(async function () {
                const st = await state();
                return st.service.version === '1.0.24' ? st : null;
            }, 15000, 'init');
            assert.strictEqual(s.service.dataDir, dataDirArg);
            assert.strictEqual(s.service.coreRunning, false);
            assert.strictEqual(s.status, null);
            assert.strictEqual(s.systemProxy.state, 'off');
            assert.strictEqual(s.prefs.autoConnect, false);
            assert.ok(s.device && s.device.nodeVersion);
            assert.strictEqual(s.service.dashboardUrl, 'http://127.0.0.1:' + TEST_PORT + '/app/');
        });

        await t.test('connect starts the core and points the TV proxy at it', async function () {
            const res = await invoke(svc, 'connect', {});
            assert.strictEqual(res.returnValue, true, JSON.stringify(res));
            assert.strictEqual(res.pending, false);
            const s = await state();
            assert.strictEqual(s.service.coreRunning, true);
            assert.ok(s.status && s.status.state.phase === 'running');
            assert.strictEqual(s.systemProxy.state, 'applied');
            assert.strictEqual(s.systemProxy.network.kind, 'wired');
            assert.deepStrictEqual(luna.networks.wired.proxyInfo.servers, ['127.0.0.1:10810']);
            assert.deepStrictEqual(luna.networks.wired.proxyInfo.excludes, ['127.0.0.1', '::1', 'localhost']);
            assert.deepStrictEqual(luna.networks.wifi.proxyInfo, direct());
            assert.ok(fs.existsSync(path.join(dataDir, 'sysproxy.state.json')));
        });

        await t.test('api bridge only allows whitelisted routes', async function () {
            const acc = await invoke(svc, 'api', { method: 'GET', path: '/api/accounts' });
            assert.strictEqual(acc.returnValue, true, JSON.stringify(acc));
            assert.strictEqual(acc.data.accounts.length, 1);

            const testRes = await invoke(svc, 'api', { method: 'POST', path: '/api/test', body: {} });
            assert.strictEqual(testRes.returnValue, true, JSON.stringify(testRes));
            assert.strictEqual(testRes.data.ok, true);

            const logs = await invoke(svc, 'api', { method: 'GET', path: '/api/logs?after=3' });
            assert.strictEqual(logs.returnValue, true);
            assert.strictEqual(logs.data.entries.length, 1);

            const power = await invoke(svc, 'api', { method: 'POST', path: '/api/power', body: { on: false } });
            assert.strictEqual(power.returnValue, false);
            assert.match(power.errorText, /not allowed/);

            const exit = await invoke(svc, 'api', { method: 'POST', path: '/api/app/exit', body: {} });
            assert.strictEqual(exit.returnValue, false);

            const traversal = await invoke(svc, 'api', { method: 'GET', path: '/api/../api/status' });
            assert.strictEqual(traversal.returnValue, false);
            assert.match(traversal.errorText, /invalid path/);

            const badQuery = await invoke(svc, 'api', { method: 'GET', path: '/api/logs?x=1' });
            assert.strictEqual(badQuery.returnValue, false);

            const missing = await invoke(svc, 'api', { method: 'GET', path: '/api/nope' });
            assert.strictEqual(missing.returnValue, false);

            // A 409 from the core is passed through as a failure with data.
            const accounts = await invoke(svc, 'api', { method: 'DELETE', path: '/api/accounts/acc1' });
            assert.strictEqual(accounts.returnValue, false);
            assert.strictEqual(accounts.status, 404);
        });

        await t.test('disconnect restores the TV proxy and stops the core', async function () {
            const res = await invoke(svc, 'disconnect', {});
            assert.strictEqual(res.returnValue, true, JSON.stringify(res));
            assert.strictEqual(res.restored, true);
            const s = await state();
            assert.strictEqual(s.service.coreRunning, false);
            assert.strictEqual(s.status, null);
            assert.strictEqual(s.systemProxy.state, 'off');
            assert.deepStrictEqual(luna.networks.wired.proxyInfo, direct());
            assert.ok(!fs.existsSync(path.join(dataDir, 'sysproxy.state.json')));
        });

        await t.test('a connect that cannot run rolls back and leaves the proxy alone', async function () {
            fs.writeFileSync(modeFile, 'fail-noaccount', 'utf8');
            const res = await invoke(svc, 'connect', {});
            assert.strictEqual(res.returnValue, false, JSON.stringify(res));
            assert.strictEqual(res.stage, 'connect');
            assert.strictEqual(res.errorCode, 'no_accounts');
            assert.deepStrictEqual(luna.networks.wired.proxyInfo, direct());
            const s = await state();
            assert.strictEqual(s.service.coreRunning, false);
            assert.strictEqual(s.status, null);
            assert.strictEqual(s.systemProxy.state, 'off');
            fs.writeFileSync(modeFile, 'ok', 'utf8');
        });

        await t.test('a proxy apply failure rolls back cleanly', async function () {
            luna.failSetProxy = true;
            const res = await invoke(svc, 'connect', {});
            luna.failSetProxy = false;
            assert.strictEqual(res.returnValue, false, JSON.stringify(res));
            assert.strictEqual(res.stage, 'proxy');
            assert.strictEqual(res.errorCode, 'SYSPROXY');
            assert.deepStrictEqual(luna.networks.wired.proxyInfo, direct());
            const s = await state();
            assert.strictEqual(s.service.coreRunning, false);
            assert.strictEqual(s.systemProxy.state, 'off');
            assert.ok(!fs.existsSync(path.join(dataDir, 'sysproxy.state.json')));
        });

        await t.test('moving to another network leaves the restore pending, repair cleans it', async function () {
            const up = await invoke(svc, 'connect', {});
            assert.strictEqual(up.returnValue, true, JSON.stringify(up));

            luna.networks.wired.state = 'disconnected';
            luna.networks.wifi.state = 'connected';
            luna.networks.wifi.ssid = 'CafeNet';
            luna.active = 'wifi';

            const down = await invoke(svc, 'disconnect', {});
            assert.strictEqual(down.returnValue, true, JSON.stringify(down));
            assert.strictEqual(down.restorePending, true);
            let s = await state();
            assert.strictEqual(s.systemProxy.restorePending, true);
            assert.strictEqual(s.systemProxy.state, 'applied');
            assert.strictEqual(s.service.coreRunning, false);
            assert.deepStrictEqual(luna.networks.wifi.proxyInfo, direct());
            assert.ok(fs.existsSync(path.join(dataDir, 'sysproxy.state.json')));

            const rep = await invoke(svc, 'repairProxy', {});
            assert.strictEqual(rep.returnValue, true, JSON.stringify(rep));
            assert.strictEqual(rep.pending, true);
            assert.strictEqual(rep.cleared, true);
            s = await state();
            assert.strictEqual(s.systemProxy.state, 'off');
            assert.strictEqual(s.systemProxy.restorePending, false);
            assert.ok(!fs.existsSync(path.join(dataDir, 'sysproxy.state.json')));
            assert.deepStrictEqual(luna.networks.wifi.proxyInfo, direct());

            // Back on the first network its proxy still points at the core
            // port; repair switches it to direct even without a state file.
            luna.networks.wired.state = 'connected';
            luna.networks.wifi.state = 'disconnected';
            luna.networks.wifi.ssid = '';
            luna.active = 'wired';
            assert.deepStrictEqual(luna.networks.wired.proxyInfo.servers, ['127.0.0.1:10810']);
            const rep2 = await invoke(svc, 'repairProxy', {});
            assert.strictEqual(rep2.returnValue, true, JSON.stringify(rep2));
            assert.strictEqual(rep2.restored, true);
            assert.deepStrictEqual(luna.networks.wired.proxyInfo, direct());
        });

        await t.test('auto-connect preference is stored', async function () {
            const on = await invoke(svc, 'setAutoConnect', { value: true });
            assert.strictEqual(on.returnValue, true);
            assert.strictEqual(on.autoConnect, true);
            const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'prefs.json'), 'utf8'));
            assert.strictEqual(saved.autoConnect, true);
            const s = await state();
            assert.strictEqual(s.prefs.autoConnect, true);
            const off = await invoke(svc, 'setAutoConnect', { value: false });
            assert.strictEqual(off.autoConnect, false);
        });

        await t.test('ensureCore and launchLog', async function () {
            const en = await invoke(svc, 'ensureCore', {});
            assert.strictEqual(en.returnValue, true, JSON.stringify(en));
            assert.strictEqual(en.dashboardUrl, 'http://127.0.0.1:' + TEST_PORT + '/app/');
            const ll = await invoke(svc, 'launchLog', {});
            assert.strictEqual(ll.returnValue, true);
            assert.match(ll.log, /starting/);
            const down = await invoke(svc, 'disconnect', {});
            assert.strictEqual(down.returnValue, true, JSON.stringify(down));
            const s = await state();
            assert.strictEqual(s.service.coreRunning, false);
        });
    } finally {
        Module._load = origLoad;
        try {
            await invoke(svc, 'disconnect', {}, 8000);
        } catch (e) { /* best effort */ }
        await sleep(400);
        for (let i = 0; i < 5; i++) {
            try {
                fs.rmSync(tmpRoot, { recursive: true, force: true });
                break;
            } catch (e) {
                await sleep(300);
            }
        }
    }
});
