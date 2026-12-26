'use strict';

// Stand-in for the real arman-vpn-core used by the service tests.
// Speaks enough of the dashboard API on 127.0.0.1:10820 to exercise the
// service end to end: token guard, JSON content type, power on/off, status.
// Behaviour can be steered with a mode file in the data root (the script
// passes -data-dir <root>/data, the mode file lives at <root>/fake-mode.txt):
//   ok (default)     power on -> phase running
//   fail-noaccount   power on -> phase waiting, code no_accounts
//   fail-error       power on -> phase error, code start_failed

var http = require('http');
var fs = require('fs');
var path = require('path');

var args = process.argv.slice(2);
var dataDir = '';
for (var i = 0; i < args.length; i++) {
    if (args[i] === '-data-dir' && i + 1 < args.length) dataDir = args[i + 1];
}
if (!dataDir) {
    process.stderr.write('fake-core: missing -data-dir\n');
    process.exit(2);
}
var root = path.dirname(dataDir);
var token = 'fake-token-' + process.pid;
var logFile = path.join(root, 'fake-core.log');
var port = 10820;
try {
    port = parseInt(fs.readFileSync(path.join(root, 'fake-port.txt'), 'utf8'), 10) || 10820;
} catch (e) { /* default port */ }

function logLine(s) {
    try { fs.appendFileSync(logFile, s + '\n'); } catch (e) { /* ignore */ }
}

try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'local-api.token'), token + '\n', 'utf8');
} catch (e) {
    process.stderr.write('fake-core: cannot prepare data dir: ' + e.message + '\n');
    process.exit(2);
}

var phase = 'off';
var stateCode = '';
var stateMessage = '';
var connectFailure = '';

function mode() {
    try {
        return String(fs.readFileSync(path.join(root, 'fake-mode.txt'), 'utf8')).replace(/\s+/g, '');
    } catch (e) {
        return 'ok';
    }
}

function statusView() {
    var st = { phase: phase, message: stateMessage || (phase === 'running' ? 'Proxy is running' : 'Proxy is off'), code: stateCode };
    return {
        state: st,
        proxy: { listen: '127.0.0.1:10810', country_code: 'US', country_name: 'United States' },
        selection: 'recommended',
        accounts: {},
        version: '1.0.24-fake',
        data_dir: dataDir,
        connect_pending: false,
        connect_failure: connectFailure || undefined,
        traffic: { bytes_in: 0, bytes_out: 0 }
    };
}

function send(res, status, obj) {
    var text = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
}

var server = http.createServer(function (req, res) {
    var chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
        var bodyText = Buffer.concat(chunks).toString('utf8');
        var body = {};
        if (bodyText) {
            try { body = JSON.parse(bodyText); } catch (e) {
                return send(res, 400, { error: 'invalid json' });
            }
        }
        logLine(req.method + ' ' + req.url + ' host=' + req.headers.host + ' token=' + (req.headers['x-local-token'] === token ? 'ok' : 'bad') + ' ct=' + (req.headers['content-type'] || ''));

        if (req.headers['x-local-token'] !== token) {
            return send(res, 401, { error: 'login required' });
        }
        if (req.method !== 'GET' && req.method !== 'HEAD' && String(req.headers['content-type'] || '').indexOf('application/json') !== 0) {
            return send(res, 415, { error: 'json content type required' });
        }

        var url = req.url.split('?')[0];
        if (req.method === 'GET' && url === '/api/status') {
            return send(res, 200, statusView());
        }
        if (req.method === 'POST' && url === '/api/power') {
            if (body.on) {
                var m = mode();
                if (m === 'fail-noaccount') {
                    phase = 'waiting';
                    stateCode = 'no_accounts';
                    stateMessage = 'Add an account in the dashboard to start the proxy';
                } else if (m === 'fail-error') {
                    phase = 'error';
                    stateCode = 'start_failed';
                    stateMessage = 'the proxy could not start';
                } else {
                    phase = 'running';
                    stateCode = '';
                    stateMessage = '';
                    connectFailure = '';
                }
            } else {
                phase = 'off';
                stateCode = '';
                stateMessage = '';
            }
            logLine('power on=' + !!body.on + ' -> phase=' + phase);
            return send(res, 200, { on: !!body.on });
        }
        if (req.method === 'GET' && url === '/api/accounts') {
            return send(res, 200, { accounts: [{ id: 'acc1', name: 'Test', email: 't@example.com', enabled: true, active: true, status: 'ready' }], switch_threshold_percent: 0 });
        }
        if (req.method === 'GET' && url === '/api/logs') {
            return send(res, 200, { entries: [{ id: 1, time: '2026-01-01T00:00:00Z', level: 'info', message: 'hello from fake core' }] });
        }
        if (req.method === 'POST' && url === '/api/test') {
            if (phase !== 'running') return send(res, 409, { error: 'the proxy is not running' });
            return send(res, 200, { at: '2026-01-01T00:00:00Z', ok: true, exit_ipv4: '203.0.113.7', exit_country: 'US' });
        }
        if (req.method === 'POST' && url === '/api/app/exit') {
            send(res, 200, { exiting: true });
            setTimeout(function () { process.exit(0); }, 30);
            return;
        }
        return send(res, 404, { error: 'not found: ' + req.method + ' ' + url });
    });
});

server.on('error', function (err) {
    process.stderr.write('app-error: dashboard_port_in_use ' + err.message + '\n');
    process.exit(3);
});

server.listen(port, '127.0.0.1', function () {
    logLine('fake-core listening pid=' + process.pid + ' port=' + port + ' dataDir=' + dataDir + ' mode=' + mode());
});

process.on('SIGTERM', function () { process.exit(0); });
process.on('SIGINT', function () { process.exit(0); });
