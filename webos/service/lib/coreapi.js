'use strict';

// Minimal HTTP client for the Arman core's local dashboard API (127.0.0.1:10820).
// Every call carries the core's local API token (read from the data folder)
// and a JSON content type, which is what the dashboard guard expects from
// local clients. Written in ES5 so it runs on webOS 3/4 (Node 0.12).

var http = require('http');
var fs = require('fs');
var path = require('path');

function CoreApi(opts) {
    opts = opts || {};
    this.host = opts.host || '127.0.0.1';
    this.port = opts.port || 10820;
    this.dataDir = opts.dataDir || '';
    this.defaultTimeoutMs = opts.timeoutMs || 15000;
}

CoreApi.prototype.setDataDir = function (dir) {
    this.dataDir = dir || '';
};

CoreApi.prototype.tokenPath = function () {
    return path.join(this.dataDir, 'local-api.token');
};

CoreApi.prototype.readToken = function () {
    if (!this.dataDir) return '';
    try {
        return String(fs.readFileSync(this.tokenPath(), 'utf8')).replace(/^\s+|\s+$/g, '');
    } catch (e) {
        return '';
    }
};

// request(method, path, [body], [opts], cb) -> cb(err, {status, data})
// data is the parsed JSON body, or the raw text when it is not JSON.
CoreApi.prototype.request = function (method, apiPath, body, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = undefined; }
    if (typeof body === 'function') { cb = body; body = undefined; opts = undefined; }
    opts = opts || {};
    var timeoutMs = opts.timeoutMs || this.defaultTimeoutMs;
    var done = false;
    var self = this;

    function finish(err, res) {
        if (done) return;
        done = true;
        cb(err, res);
    }

    var payload = null;
    var headers = {
        'Host': this.host + ':' + this.port,
        'Accept': 'application/json'
    };
    var token = this.readToken();
    if (token) headers['X-Local-Token'] = token;

    if (body !== undefined && body !== null) {
        payload = new Buffer(JSON.stringify(body), 'utf8');
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
    } else if (method !== 'GET' && method !== 'HEAD') {
        payload = new Buffer('{}', 'utf8');
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
    }

    var req;
    try {
        req = http.request({
            host: self.host,
            port: self.port,
            path: apiPath,
            method: method,
            headers: headers
        }, function (res) {
            var chunks = [];
            res.on('data', function (c) { chunks.push(c); });
            res.on('end', function () {
                var text = Buffer.concat(chunks).toString('utf8');
                var data = text;
                try { data = JSON.parse(text); } catch (e) { /* keep text */ }
                finish(null, { status: res.statusCode, data: data });
            });
            res.on('error', function (e) { finish(e); });
        });
    } catch (e) {
        setTimeout(function () { finish(e); }, 0);
        return;
    }
    req.on('error', function (e) { finish(e); });
    if (req.setTimeout) {
        req.setTimeout(timeoutMs, function () {
            try { req.abort(); } catch (e) { /* ignore */ }
            finish(new Error('request timed out'));
        });
    }
    if (payload) req.write(payload);
    req.end();
};

CoreApi.prototype.get = function (apiPath, opts, cb) {
    this.request('GET', apiPath, undefined, opts, cb);
};

CoreApi.prototype.post = function (apiPath, body, opts, cb) {
    this.request('POST', apiPath, body || {}, opts, cb);
};

CoreApi.prototype.put = function (apiPath, body, opts, cb) {
    this.request('PUT', apiPath, body || {}, opts, cb);
};

CoreApi.prototype.del = function (apiPath, opts, cb) {
    this.request('DELETE', apiPath, undefined, opts, cb);
};

// apiErrorText extracts the message from the core's error envelope:
// {"error": "..."} with a non-2xx status.
function apiErrorText(res, fallback) {
    if (res && res.data) {
        if (typeof res.data === 'object' && res.data.error) return String(res.data.error);
        if (typeof res.data === 'string' && res.data && res.status >= 400) return res.data;
    }
    if (res && res.status) return 'HTTP ' + res.status;
    return fallback || 'request failed';
}

exports.CoreApi = CoreApi;
exports.apiErrorText = apiErrorText;
