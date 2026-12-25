import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	rateLimitKey,
	usableTurnstileSecret,
	verifyTurnstile
} from '../../src/lib/server/contact-protection';

const PASSING_TEST_SECRET = '1x0000000000000000000000000000000AA';

function siteverifyReturns(body: unknown, status = 200) {
	const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
		Response.json(body, { status })
	);
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

function verify(overrides: Partial<Parameters<typeof verifyTurnstile>[0]> = {}) {
	return verifyTurnstile({
		secret: 'real-secret',
		token: 'token',
		action: 'cauchye-contact',
		remoteIp: '203.0.113.7',
		...overrides
	});
}

afterEach(() => vi.unstubAllGlobals());

describe('rateLimitKey', () => {
	it('keeps IPv4 addresses, including IPv4-mapped ones', () => {
		expect(rateLimitKey('203.0.113.7')).toBe('203.0.113.7');
		expect(rateLimitKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
	});

	it('groups IPv6 addresses by /64', () => {
		const key = '2001:db8:1:2::/64';
		expect(rateLimitKey('2001:db8:1:2:3:4:5:6')).toBe(key);
		expect(rateLimitKey('2001:0DB8:0001:0002::9')).toBe(key);
		expect(rateLimitKey('2001:db8:1:3::9')).not.toBe(key);
		expect(rateLimitKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
		expect(rateLimitKey('::1')).toBe('0:0:0:0::/64');
	});

	it('shares one counter when the address is unknown', () => {
		expect(rateLimitKey(null)).toBe('unknown');
	});
});

describe('usableTurnstileSecret', () => {
	it('refuses a missing secret and a testing secret on a public host', () => {
		expect(usableTurnstileSecret(undefined, 'www.cauchye.com')).toBeUndefined();
		expect(usableTurnstileSecret('', 'www.cauchye.com')).toBeUndefined();
		expect(usableTurnstileSecret(PASSING_TEST_SECRET, 'www.cauchye.com')).toBeUndefined();
		expect(usableTurnstileSecret(PASSING_TEST_SECRET, '127.0.0.1')).toBe(PASSING_TEST_SECRET);
		expect(usableTurnstileSecret('real-secret', 'www.cauchye.com')).toBe('real-secret');
	});
});

describe('verifyTurnstile', () => {
	const passing = { success: true, hostname: 'www.cauchye.com', action: 'cauchye-contact' };

	it('passes a token solved on this site for this form', async () => {
		const fetchMock = siteverifyReturns(passing);
		await expect(verify()).resolves.toEqual({ status: 'passed', errorCodes: [] });
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
		expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({
			secret: 'real-secret',
			response: 'token',
			remoteip: '203.0.113.7'
		});
		expect(init.signal).toBeInstanceOf(AbortSignal);
	});

	it('rejects a token from another hostname or form', async () => {
		siteverifyReturns({ ...passing, hostname: 'evil.example' });
		await expect(verify()).resolves.toEqual({
			status: 'rejected',
			errorCodes: ['hostname-mismatch']
		});
		siteverifyReturns({ ...passing, action: 'cauchye-book' });
		await expect(verify()).resolves.toEqual({
			status: 'rejected',
			errorCodes: ['action-mismatch']
		});
		siteverifyReturns({ success: true });
		await expect(verify()).resolves.toEqual({
			status: 'rejected',
			errorCodes: ['hostname-mismatch', 'action-mismatch']
		});
	});

	it('rejects what Cloudflare rejects, and overlong tokens without asking', async () => {
		siteverifyReturns({ success: false, 'error-codes': ['timeout-or-duplicate'] });
		await expect(verify()).resolves.toEqual({
			status: 'rejected',
			errorCodes: ['timeout-or-duplicate']
		});
		siteverifyReturns({ success: 'true' });
		await expect(verify()).resolves.toEqual({ status: 'rejected', errorCodes: [] });

		const fetchMock = siteverifyReturns(passing);
		await expect(verify({ token: 'x'.repeat(2049) })).resolves.toEqual({
			status: 'rejected',
			errorCodes: ['token-too-long']
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('is unavailable, never passed, when the check cannot be completed', async () => {
		siteverifyReturns({ success: false, 'error-codes': ['invalid-input-secret'] });
		await expect(verify()).resolves.toMatchObject({ status: 'unavailable' });
		siteverifyReturns(passing, 503);
		await expect(verify()).resolves.toEqual({ status: 'unavailable', errorCodes: ['http-503'] });
		vi.stubGlobal('fetch', async () => new Response('not json'));
		await expect(verify()).resolves.toMatchObject({ status: 'unavailable' });
		vi.stubGlobal('fetch', async () => {
			throw new DOMException('timed out', 'TimeoutError');
		});
		await expect(verify()).resolves.toEqual({ status: 'unavailable', errorCodes: ['timeout'] });
	});

	it('skips the hostname and action only for testing secrets, which never return them', async () => {
		siteverifyReturns({ success: true, hostname: 'example.com' });
		await expect(verify({ secret: PASSING_TEST_SECRET })).resolves.toMatchObject({
			status: 'passed'
		});
		await expect(verify()).resolves.toMatchObject({ status: 'rejected' });
	});
});
