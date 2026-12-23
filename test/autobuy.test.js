const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `autobuy-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
delete process.env.AUTOBUY_API_KEY;
delete process.env.AUTOBUY_URL;

const autobuy = require('../autobuy');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('normalizeProvider: nhận mã và tên hiển thị cũ', () => {
    assert.equal(autobuy.normalizeProvider('vm'), 'vm');
    assert.equal(autobuy.normalizeProvider('VMOS'), 'vm');
    assert.equal(autobuy.normalizeProvider('VSphone'), 'vs');
    assert.equal(autobuy.normalizeProvider('UMOCloud'), 'umo');
    assert.equal(autobuy.normalizeProvider('ug'), '');
    assert.equal(autobuy.normalizeProvider(null), '');
});

test('parseError: 401 / 503 / 500 / 400 và hint lỗi provider', () => {
    assert.equal(autobuy.parseError(401, { error: 'invalid api key' }, ''), 'Kho tài khoản: API key không hợp lệ.');
    assert.match(autobuy.parseError(503, { error: 'pool umo chưa có account đủ điều kiện' }, ''), /pool chưa có account/);
    assert.match(autobuy.parseError(500, { provider: 'vs', error: 'Old user claim failed 1084' }, ''), /VSPhone/);
    assert.match(autobuy.parseError(400, { error: 'cần provider và account' }, ''), /yêu cầu không hợp lệ/);
    assert.match(autobuy.parseError(418, null, ' teapot  '), /HTTP 418.*teapot/);
    assert.match(autobuy.parseError(500, { error: 'code 3316' }, ''), /claimProxies/);
});

test('providerCost: VM 60, VS 150, UMO 150 và tôn trọng cấu hình kinh tế', () => {
    assert.equal(autobuy.providerCost('vm', {}), 60);
    assert.equal(autobuy.providerCost('vs', {}), 150);
    assert.equal(autobuy.providerCost('umo', {}), 150);
    assert.equal(autobuy.providerCost('VMOS', { VM: 99 }), 99);
    assert.equal(autobuy.providerCost('ug', {}), null);
});

test('cloudBuyCost: mặc định 10 xu, đọc cấu hình economy', () => {
    assert.equal(autobuy.cloudBuyCost({}), 10);
    assert.equal(autobuy.cloudBuyCost({ BUYCLOUD: 25 }), 25);
    assert.equal(autobuy.cloudBuyCost({ BUYCLOUD: 0 }), 10);
});

test('parseAccountText: email|pass, umo email|userId|token, JSON lỗi', () => {
    const vm = autobuy.parseAccountText('a@gmail.com|pass1', 'vm');
    assert.equal(vm.ok, true);
    assert.equal(vm.account, 'a@gmail.com');
    assert.equal(vm.password, 'pass1');

    const umo = autobuy.parseAccountText('b@gmail.com|uid-1|tok-2', 'umo');
    assert.equal(umo.ok, true);
    assert.equal(umo.userId, 'uid-1');
    assert.equal(umo.token, 'tok-2');

    const error = autobuy.parseAccountText('{"ok":false,"error":"pool vm chưa có account đủ điều kiện"}', 'vm');
    assert.equal(error.ok, false);
    assert.match(error.message, /pool/);

    assert.equal(autobuy.parseAccountText('', 'vm').ok, false);
    assert.equal(autobuy.parseAccountText('khong-hop-le', 'vm').ok, false);
});

test('claim: gửi đúng /claim, provider chuẩn hoá, claimProxies và header key', async () => {
    const calls = [];
    const original = global.fetch;
    global.fetch = async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ provider: 'umo', service: 'UMOCloud', ok: true, email: 'a@b.c' }), { status: 200 });
    };
    try {
        const result = await autobuy.claim({ provider: 'UMOCloud', account: 'a@b.c|pass', claimProxies: 'socks4://1.2.3.4:1080' });
        assert.equal(result.ok, true);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, `${autobuy.DEFAULT_URL}/claim`);
        const body = JSON.parse(calls[0].init.body);
        assert.equal(body.provider, 'umo');
        assert.equal(body.account, 'a@b.c|pass');
        assert.equal(body.claimProxies, 'socks4://1.2.3.4:1080');
        assert.equal(calls[0].init.headers['x-api-key'], 'sk-asynctas');
    } finally {
        global.fetch = original;
    }
});

test('share: POST /share đúng body/header, VM/VS/CP, trả link từ response', async () => {
    const calls = [];
    const original = global.fetch;
    global.fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({
            provider: 'vs', service: 'VSPhone', shareUrl: 'https://cloud.vsphone.com/screen/share/abc123',
        }), { status: 200 });
    };
    try {
        assert.equal(autobuy.isShareableProvider('VSPhone'), true);
        assert.equal(autobuy.isShareableProvider('vm'), true);
        assert.equal(autobuy.isShareableProvider('CirroPlay'), true);
        assert.equal(autobuy.isShareableProvider('cp'), true);
        assert.equal(autobuy.isShareableProvider('umo'), false);
        assert.equal(autobuy.normalizeShareHours('12'), 12);
        assert.equal(autobuy.normalizeShareHours(0), 1);
        assert.equal(autobuy.normalizeShareHours(999), 168);
        assert.equal(autobuy.normalizeShareHours('abc'), 12);

        const result = await autobuy.share({ provider: 'vs', account: 'a@b.c|pass', shareHours: 12 });
        assert.equal(result.ok, true);
        assert.equal(result.status, 200);
        assert.equal(result.provider, 'vs');
        assert.equal(result.service, 'VSPhone');
        assert.equal(result.link, 'https://cloud.vsphone.com/screen/share/abc123');
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, `${autobuy.DEFAULT_URL}/share`);
        assert.equal(calls[0].init.method, 'POST');
        assert.equal(calls[0].init.headers['x-api-key'], 'sk-asynctas');
        assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
        assert.deepEqual(JSON.parse(calls[0].init.body), { provider: 'vs', account: 'a@b.c|pass', shareHours: 12 });

        // CirroPlay dùng chung /share với provider 'cp'.
        const cp = await autobuy.share({ provider: 'CirroPlay', account: 'c@d.e|pass', shareHours: 12 });
        assert.equal(cp.ok, true);
        assert.equal(cp.provider, 'cp');
        assert.equal(calls.length, 2);
        assert.deepEqual(JSON.parse(calls[1].init.body), { provider: 'cp', account: 'c@d.e|pass', shareHours: 12 });
    } finally {
        global.fetch = original;
    }
});

test('share: chặn provider ngoài whitelist và account rỗng, không gọi mạng', async () => {
    const calls = [];
    const original = global.fetch;
    global.fetch = async (...args) => { calls.push(args); throw new Error('không được gọi mạng'); };
    try {
        for (const provider of ['umo', 'bb', 'ug', '']) {
            const result = await autobuy.share({ provider, account: 'a@b.c|pass' });
            assert.equal(result.ok, false);
            assert.equal(result.status, 400);
            assert.match(result.message, /VM\/VS/);
        }
        const empty = await autobuy.share({ provider: 'vm', account: '   ' });
        assert.equal(empty.ok, false);
        assert.match(empty.message, /Thiếu tài khoản/);
        assert.equal(calls.length, 0);
    } finally {
        global.fetch = original;
    }
});

test('share: giữ status upstream 400/401/500/502/504 và báo lỗi tiếng Việt', async () => {
    const original = global.fetch;
    const cases = [
        [400, '{"error":"provider và account bắt buộc"}', /yêu cầu không hợp lệ/],
        [401, '{"error":"invalid api key"}', /API key không hợp lệ/],
        [500, '{"error":"claim failed"}', /lỗi provider/],
        [502, '{"error":"bad gateway"}', /502/],
        [504, '{"error":"timeout"}', /504/],
    ];
    try {
        for (const [status, body, pattern] of cases) {
            global.fetch = async () => new Response(body, { status });
            const result = await autobuy.share({ provider: 'vm', account: 'a@b.c|pass' });
            assert.equal(result.ok, false);
            assert.equal(result.status, status, `phải giữ status ${status}`);
            assert.match(result.message, pattern);
        }
    } finally {
        global.fetch = original;
    }
});

test('takeAccount: gọi đúng /reg_umo và parse account', async () => {
    const calls = [];
    const original = global.fetch;
    global.fetch = async url => {
        calls.push(String(url));
        return new Response('x@y.com|uid|tok', { status: 200 });
    };
    try {
        const result = await autobuy.takeAccount('umo');
        assert.equal(calls[0], `${autobuy.DEFAULT_URL}/reg_umo`);
        assert.equal(result.ok, true);
        assert.equal(result.account, 'x@y.com');
        assert.equal(result.userId, 'uid');
        assert.equal(result.token, 'tok');
    } finally {
        global.fetch = original;
    }
});

test('takeAccount: HTTP 503 trả lỗi pool, không ném', async () => {
    const original = global.fetch;
    global.fetch = async () => new Response('{"ok":false,"error":"pool vs chưa có account đủ điều kiện"}', { status: 503 });
    try {
        const result = await autobuy.takeAccount('vs');
        assert.equal(result.ok, false);
        assert.match(result.message, /pool chưa có account/);
    } finally {
        global.fetch = original;
    }
});

test('provider bb: mapping, giá mặc định 150 và endpoint /reg_bb', async () => {
    assert.equal(autobuy.normalizeProvider('bb'), 'bb');
    assert.equal(autobuy.normalizeProvider('BBCloud'), 'bb');
    assert.equal(autobuy.PROVIDER_META.bb.label, 'BBCloud');
    assert.equal(autobuy.POOL_PATHS.bb, '/reg_bb');
    assert.equal(autobuy.providerCost('bb', {}), 150);
    assert.equal(autobuy.providerCost('bb', { BB: 175 }), 175);

    const calls = [];
    const original = global.fetch;
    global.fetch = async url => {
        calls.push(String(url));
        return new Response('bb@example.com|pass-bb', { status: 200 });
    };
    try {
        const result = await autobuy.takeAccount('bb');
        assert.equal(calls[0], `${autobuy.DEFAULT_URL}/reg_bb`);
        assert.equal(result.ok, true);
        assert.equal(result.account, 'bb@example.com');
        assert.equal(result.password, 'pass-bb');
    } finally {
        global.fetch = original;
    }
});

test('provider bb: JSON lỗi pool không làm hỏng luồng provider khác', async () => {
    const original = global.fetch;
    global.fetch = async url => String(url).endsWith('/reg_bb')
        ? new Response('{"ok":false,"error":"pool bb chưa có account đủ điều kiện"}', { status: 503 })
        : new Response('vs@example.com|pass-vs', { status: 200 });
    try {
        const bb = await autobuy.takeAccount('bb');
        assert.equal(bb.ok, false);
        assert.match(bb.message, /pool chưa có account/);
        const vs = await autobuy.takeAccount('vs');
        assert.equal(vs.ok, true);
        assert.equal(vs.account, 'vs@example.com');
    } finally {
        global.fetch = original;
    }
});

test('provider cp: mapping CirroPlay, giá mặc định 150 và endpoint /reg_cp', async () => {
    assert.equal(autobuy.normalizeProvider('cp'), 'cp');
    assert.equal(autobuy.normalizeProvider('CirroPlay'), 'cp');
    assert.equal(autobuy.normalizeProvider('Cirro'), 'cp');
    assert.equal(autobuy.PROVIDER_META.cp.label, 'CirroPlay');
    assert.equal(autobuy.PROVIDER_META.cp.economyKey, 'CP');
    assert.equal(autobuy.POOL_PATHS.cp, '/reg_cp');
    // Giá mặc định 150 xu (deviceCosts.CP); Admin → Kinh tế có thể đổi.
    assert.equal(autobuy.providerCost('cp', {}), 150);
    assert.equal(autobuy.providerCost('CirroPlay', { CP: 175 }), 175);
    assert.equal(autobuy.providerCost('cp', { CP: 0 }), 150);

    const calls = [];
    const original = global.fetch;
    global.fetch = async url => {
        calls.push(String(url));
        return new Response('cp@example.com|pass-cp', { status: 200 });
    };
    try {
        const result = await autobuy.takeAccount('cp');
        assert.equal(calls[0], `${autobuy.DEFAULT_URL}/reg_cp`);
        assert.equal(result.ok, true);
        assert.equal(result.provider, 'cp');
        assert.equal(result.account, 'cp@example.com');
        assert.equal(result.password, 'pass-cp');
        assert.equal(result.copyText, 'cp@example.com|pass-cp');
    } finally {
        global.fetch = original;
    }
});

test('provider cp: JSON pool lỗi không làm hỏng provider khác', async () => {
    const original = global.fetch;
    const poolError = '{"ok":false,"error":"pool cp chưa có account đủ điều kiện"}';
    global.fetch = async url => String(url).endsWith('/reg_cp')
        ? new Response(poolError, { status: 503 })
        : new Response('vs@example.com|pass-vs', { status: 200 });
    try {
        const cp = await autobuy.takeAccount('cp');
        assert.equal(cp.ok, false);
        assert.match(cp.message, /pool chưa có account/);

        // Response 200 nhưng body JSON lỗi cũng được parse thành lỗi pool.
        const parsed = autobuy.parseAccountText(poolError, 'cp');
        assert.equal(parsed.ok, false);
        assert.match(parsed.message, /pool/);

        const vs = await autobuy.takeAccount('vs');
        assert.equal(vs.ok, true);
        assert.equal(vs.account, 'vs@example.com');
    } finally {
        global.fetch = original;
    }
});

test('claim cp: gửi provider "cp" trong body /claim', async () => {
    const calls = [];
    const original = global.fetch;
    global.fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ provider: 'cp', service: 'CirroPlay', ok: true, email: 'a@b.c' }), { status: 200 });
    };
    try {
        const result = await autobuy.claim({ provider: 'CirroPlay', account: 'a@b.c|pass' });
        assert.equal(result.ok, true);
        assert.match(result.message, /CirroPlay/);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, `${autobuy.DEFAULT_URL}/claim`);
        assert.equal(calls[0].init.method, 'POST');
        assert.deepEqual(JSON.parse(calls[0].init.body), { provider: 'cp', account: 'a@b.c|pass' });
        assert.equal(calls[0].init.headers['x-api-key'], 'sk-asynctas');
    } finally {
        global.fetch = original;
    }
});
