import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HONEYPOT_FIELD, TURNSTILE_TOKEN_FIELD } from '../../src/contact';

const { env } = vi.hoisted(() => ({ env: {} as Record<string, unknown> }));
vi.mock('cloudflare:workers', () => ({ env }));

const { POST } = await import('../../src/pages/api/contact');

const ORIGIN = 'https://www.cauchye.com';
const SLACK_URL = 'https://slack.invalid/services/webhook-secret';
const PERSONAL = {
	name: '青山 太郎',
	company: 'テスト株式会社',
	email: 'taro@example.com',
	message: '折り返しのご連絡をお願いします'
};
const TOKEN = 'token-from-the-widget';
const ADDRESS = '203.0.113.7';

let siteverify: () => Response | Promise<Response>;
let slack: () => Response | Promise<Response>;
let slackMessages: { text: string; blocks: { text?: { text: string } }[] }[];
let siteverifyCalls: number;
let logLines: string[];

beforeEach(() => {
	Object.assign(env, {
		CONTACT_TURNSTILE_SECRET_KEY: 'turnstile-secret',
		SLACK_WEBHOOK_URL: SLACK_URL,
		CONTACT_RATE_LIMITER: { limit: vi.fn(async () => ({ success: true })) }
	});
	siteverify = () =>
		Response.json({ success: true, hostname: 'www.cauchye.com', action: 'cauchye-contact' });
	slack = () => new Response('ok');
	slackMessages = [];
	siteverifyCalls = 0;
	logLines = [];
	vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
		if (url === SLACK_URL) {
			slackMessages.push(JSON.parse(String(init.body)));
			return slack();
		}
		siteverifyCalls += 1;
		return siteverify();
	});
	for (const method of ['log', 'warn', 'error'] as const) {
		vi.spyOn(console, method).mockImplementation((...values) => {
			logLines.push(values.map(String).join(' '));
		});
	}
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function submit(
	fields: Record<string, string> = {},
	{ origin = ORIGIN, accept = 'application/json' }: { origin?: string; accept?: string } = {}
) {
	const body = new FormData();
	const values = {
		locale: 'ja',
		mode: 'contact',
		inquiryType: 'it-ai',
		...PERSONAL,
		[TURNSTILE_TOKEN_FIELD]: TOKEN,
		...fields
	};
	for (const [name, value] of Object.entries(values)) body.set(name, value);
	const request = new Request(`${ORIGIN}/api/contact?locale=ja`, {
		method: 'POST',
		headers: { origin, accept, 'cf-connecting-ip': ADDRESS },
		body
	});
	const response = await POST({ request } as Parameters<typeof POST>[0]);
	expect(logLines).toHaveLength(1);
	return {
		response,
		body: await response.json(),
		log: JSON.parse(logLines[0]) as Record<string, unknown>
	};
}

describe('POST /api/contact', () => {
	it('delivers a verified inquiry and logs only the outcome', async () => {
		const { response, body, log } = await submit();
		expect(response.status).toBe(200);
		expect(body).toEqual({ success: true });
		expect(slackMessages).toHaveLength(1);
		expect(slackMessages[0].text).toBe('お問い合わせ（IT・AIソリューション）: 青山 太郎');
		expect(JSON.stringify(slackMessages[0])).not.toContain('要確認');
		expect(log).toEqual({
			event: 'contact_submission',
			outcome: 'accepted',
			status: 200,
			form: 'cauchye-contact',
			mode: 'contact',
			locale: 'ja',
			hasToken: true,
			turnstileErrorCodes: []
		});
	});

	it('labels a verified inquiry whose hidden field has a value', async () => {
		const { response, log } = await submit({ [HONEYPOT_FIELD]: '03-0000-0000' });
		expect(response.status).toBe(200);
		expect(slackMessages[0].text).toMatch(/^\[要確認\] お問い合わせ/);
		expect(slackMessages[0].blocks[0].text?.text).toBe('[要確認] 新しいお問い合わせ');
		expect(log.outcome).toBe('accepted_honeypot_flagged');
	});

	it('refuses a submission without a token before asking Cloudflare', async () => {
		const { response, body, log } = await submit({
			[TURNSTILE_TOKEN_FIELD]: '',
			[HONEYPOT_FIELD]: 'https://spam.invalid'
		});
		expect(response.status).toBe(400);
		expect(body).toEqual({ verificationFailed: true });
		expect(log).toMatchObject({ outcome: 'rejected_no_token', hasToken: false });
		expect(siteverifyCalls).toBe(0);
		expect(slackMessages).toHaveLength(0);
	});

	it('refuses a rejected token, and a token of the other form', async () => {
		siteverify = () => Response.json({ success: false, 'error-codes': ['invalid-input-response'] });
		const rejected = await submit();
		expect(rejected.response.status).toBe(403);
		expect(rejected.body).toEqual({ verificationFailed: true });
		expect(rejected.log).toMatchObject({
			outcome: 'rejected_turnstile',
			turnstileErrorCodes: ['invalid-input-response']
		});

		logLines = [];
		siteverify = () =>
			Response.json({ success: true, hostname: 'www.cauchye.com', action: 'cauchye-contact' });
		const otherForm = await submit({ mode: 'book' });
		expect(otherForm.response.status).toBe(403);
		expect(otherForm.log).toMatchObject({
			form: 'cauchye-book',
			mode: 'book',
			turnstileErrorCodes: ['action-mismatch']
		});
		expect(slackMessages).toHaveLength(0);
	});

	it('fails closed when verification is down or not configured', async () => {
		siteverify = () => {
			throw new TypeError('network');
		};
		const down = await submit();
		expect(down.response.status).toBe(503);
		expect(down.body).toEqual({ unavailable: true });
		expect(down.log.outcome).toBe('failed_turnstile_unavailable');

		for (const secret of [undefined, '1x0000000000000000000000000000000AA']) {
			logLines = [];
			env.CONTACT_TURNSTILE_SECRET_KEY = secret;
			const unset = await submit();
			expect(unset.response.status).toBe(503);
			expect(unset.log.outcome).toBe('failed_turnstile_not_configured');
		}
		expect(slackMessages).toHaveLength(0);
	});

	it('refuses another origin before counting or reading the submission', async () => {
		const { response, log } = await submit({}, { origin: 'https://evil.example' });
		expect(response.status).toBe(403);
		expect(log.outcome).toBe('rejected_origin');
		expect(siteverifyCalls).toBe(0);
	});

	it('answers 429 with Retry-After once the address is over the limit', async () => {
		const limit = vi.fn(async () => ({ success: false }));
		env.CONTACT_RATE_LIMITER = { limit };
		const { response, body, log } = await submit();
		expect(response.status).toBe(429);
		expect(response.headers.get('retry-after')).toBe('60');
		expect(body).toEqual({ rateLimited: true });
		expect(log.outcome).toBe('rejected_rate_limit');
		expect(limit).toHaveBeenCalledWith({ key: ADDRESS });
		expect(siteverifyCalls).toBe(0);
	});

	it('refuses a body over 64 KB, with or without a declared length', async () => {
		const oversized = 'x'.repeat(65_537);
		const { response, log } = await submit({ message: oversized });
		expect(response.status).toBe(413);
		expect(log.outcome).toBe('rejected_too_large');

		logLines = [];
		const declared = await POST({
			request: new Request(`${ORIGIN}/api/contact`, {
				method: 'POST',
				headers: { origin: ORIGIN, 'content-length': String(oversized.length) },
				body: 'x'
			})
		} as Parameters<typeof POST>[0]);
		expect(declared.status).toBe(413);
		expect(JSON.parse(logLines[0]).outcome).toBe('rejected_too_large');
		expect(siteverifyCalls).toBe(0);
	});

	it('still relies on Turnstile when the rate limiter itself fails', async () => {
		env.CONTACT_RATE_LIMITER = {
			limit: async () => {
				throw new Error('limiter down');
			}
		};
		const { response, log } = await submit();
		expect(response.status).toBe(200);
		expect(log.rateLimiterFailed).toBe(true);
	});

	it('never redirects a native form post', async () => {
		const { response } = await submit({ [TURNSTILE_TOKEN_FIELD]: '' }, { accept: 'text/html' });
		expect(response.status).toBe(400);
		expect(response.headers.get('content-type')).toContain('application/json');
	});

	it('keeps personal data, tokens, and secrets out of every log line', async () => {
		const secrets = [...Object.values(PERSONAL), TOKEN, ADDRESS, 'turnstile-secret', SLACK_URL];
		const scenarios: (() => void)[] = [
			() => {},
			() => (slack = () => new Response('no', { status: 500 })),
			() =>
				(slack = () => {
					throw new TypeError(`Invalid URL: ${SLACK_URL}`);
				}),
			() => (env.SLACK_WEBHOOK_URL = undefined),
			() => (siteverify = () => Response.json({ success: false }))
		];
		const outcomes = [];
		for (const arrange of scenarios) {
			logLines = [];
			arrange();
			outcomes.push((await submit()).log.outcome);
			for (const secret of secrets) expect(logLines[0]).not.toContain(secret);
		}
		expect(outcomes).toEqual([
			'accepted',
			'failed_slack',
			'failed_slack',
			'failed_slack_not_configured',
			'rejected_turnstile'
		]);
	});
});
