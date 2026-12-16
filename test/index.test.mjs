import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

// Bundle the worker with a stub in place of the Cloudflare-only puppeteer package
const { outputFiles } = await build({
	entryPoints: ['src/index.ts'],
	bundle: true,
	write: false,
	format: 'esm',
	plugins: [
		{
			name: 'stub-puppeteer',
			setup(b) {
				b.onResolve({ filter: /^@cloudflare\/puppeteer$/ }, () => ({ path: 'puppeteer', namespace: 'stub' }));
				b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default globalThis.puppeteerStub' }));
			},
		},
	],
});
globalThis.puppeteerStub = {};
const { Browser } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);

console.log = console.error = () => {};

function setup({ goto = async () => {}, evaluate = async () => '# Hello', idle = async () => {}, put } = {}) {
	const calls = [];
	const cache = new Map();
	const checkKey = (key) => assert.ok(Buffer.byteLength(key) <= 512, 'KV key is over 512 bytes');
	const page = () => ({
		setBypassCSP: async (on) => calls.push(`bypassCSP ${on}`),
		goto: async (url, options) => (calls.push('goto'), goto(url, options)),
		waitForNetworkIdle: idle,
		addScriptTag: async () => {},
		evaluate,
		close: async () => calls.push('close'),
	});
	Object.assign(globalThis.puppeteerStub, {
		launch: async () => ({ isConnected: () => true, newPage: async () => page() }),
	});
	const browser = new Browser(
		{ storage: {} },
		{
			RATELIMITER: { limit: async () => ({ success: true }) },
			MD_CACHE: {
				get: async (key) => (checkKey(key), cache.get(key) ?? null),
				put: put ?? (async (key, value) => (checkKey(key), cache.set(key, value))),
			},
		},
	);
	const get = (url, { type, query = '' } = {}) =>
		browser.fetch(new Request(`http://worker/?url=${encodeURIComponent(url)}${query}`, { headers: type ? { 'content-type': type } : {} }));
	return { get, calls, cache };
}

const fail = async () => {
	throw new Error('net::ERR_FAILED');
};

for (const type of ['application/json', 'application/json; charset=utf-8', 'Application/JSON']) {
	test(`returns JSON for "${type}"`, async () => {
		const res = await setup().get('https://example.com', { type });
		assert.match(res.headers.get('content-type'), /^application\/json/);
		assert.deepEqual(await res.json(), [{ url: 'https://example.com', md: '# Hello' }]);
	});
}

test('returns plain text by default', async () => {
	const res = await setup().get('https://example.com');
	assert.match(res.headers.get('content-type'), /^text\/plain/);
	assert.equal(await res.text(), '# Hello');
});

test('a page that fails to load is a 502, is closed and is not cached', async () => {
	const { get, calls, cache } = setup({ goto: fail });
	const res = await get('https://example.com');
	assert.equal(res.status, 502);
	assert.match(await res.text(), /ERR_FAILED/);
	assert.equal(calls.at(-1), 'close');
	assert.equal(cache.size, 0);
});

test('one failed subpage does not fail the crawl', async () => {
	const links = ['https://example.com/ok', 'https://example.com/bad'];
	const { get } = setup({
		goto: async (url) => url.endsWith('/bad') && fail(),
		evaluate: async (_, arg) => (typeof arg === 'string' ? links : '# Hello'),
	});
	const res = await get('https://example.com', { type: 'application/json', query: '&crawlSubpages=true' });
	assert.equal(res.status, 200);
	const [ok, bad] = await res.json();
	assert.deepEqual(ok, { url: links[0], md: '# Hello' });
	assert.equal(bad.url, links[1]);
	assert.equal(bad.error, true);
});

test('a crawl whose base page fails is a 502', async () => {
	const res = await setup({ goto: fail }).get('https://example.com', { type: 'application/json', query: '&crawlSubpages=true' });
	assert.equal(res.status, 502);
	assert.equal((await res.json())[0].error, true);
});

test('URLs longer than the KV key limit work', async () => {
	const res = await setup().get(`https://example.com/?q=${'a'.repeat(1000)}`);
	assert.equal(res.status, 200);
});

test('a failed cache write does not lose the result', async () => {
	const res = await setup({ put: fail }).get('https://example.com');
	assert.equal(await res.text(), '# Hello');
});

test('bypasses CSP before navigating', async () => {
	const { get, calls } = setup();
	await get('https://example.com');
	assert.deepEqual(calls, ['bypassCSP true', 'goto', 'close']);
});

test('a page that never goes idle is still converted', async () => {
	const goto = async (_, options) => options?.waitUntil?.startsWith('networkidle') && fail();
	const res = await setup({ goto, idle: fail }).get('https://example.com');
	assert.equal(await res.text(), '# Hello');
});

test('a page that hangs is closed at the deadline', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let reached;
	const hanging = new Promise((resolve) => (reached = resolve));
	const { get, calls } = setup({ evaluate: () => (reached(), new Promise(() => {})) });
	const pending = get('https://example.com');
	await hanging;
	t.mock.timers.tick(60000);
	const res = await pending;
	assert.equal(res.status, 502);
	assert.match(await res.text(), /Timed out/);
	assert.equal(calls.at(-1), 'close');
});

test('recovers when stale browser sessions cannot be closed', async () => {
	const { get } = setup();
	const { launch } = puppeteerStub;
	let attempts = 0;
	Object.assign(puppeteerStub, {
		launch: async () => (++attempts === 1 ? fail() : launch()),
		sessions: async () => [{ sessionId: 'busy' }],
		connect: fail,
	});
	assert.equal((await get('https://example.com')).status, 200);
});
