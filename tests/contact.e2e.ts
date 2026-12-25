import { type Server, createServer } from 'node:http';

import { type APIRequestContext, type Page, expect, test } from '@playwright/test';

import { slackPort } from '../playwright.config';
import { HONEYPOT_FIELD, TURNSTILE_TOKEN_FIELD, bookingWindow } from '../src/contact';

// What the widget returns for Cloudflare's testing site key.
const DUMMY_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js*';

interface SlackMessage {
	text: string;
	blocks: { type: string; text?: { text: string } }[];
}

let slack: Server;
let slackMessages: SlackMessage[] = [];

test.beforeAll(async () => {
	slack = createServer((request, response) => {
		let body = '';
		request.on('data', (chunk) => (body += chunk));
		request.on('end', () => {
			slackMessages.push(JSON.parse(body) as SlackMessage);
			response.end('ok');
		});
	});
	await new Promise<void>((resolve) => slack.listen(slackPort, '127.0.0.1', resolve));
});
test.afterAll(() => new Promise((resolve) => slack.close(resolve)));
test.beforeEach(() => {
	slackMessages = [];
});

// The rate limit counts per address, so every test sends from its own (documentation range).
let lastAddress = 0;
const nextAddress = () => `198.51.100.${(lastAddress += 1)}`;

function send(
	request: APIRequestContext,
	fields: Record<string, string>,
	{ address = nextAddress(), headers = {} }: { address?: string; headers?: object } = {}
) {
	const origin = test.info().project.use.baseURL ?? '';
	return request.post('/api/contact?locale=ja', {
		headers: { origin, 'cf-connecting-ip': address, ...headers },
		maxRedirects: 0,
		multipart: {
			locale: 'ja',
			inquiryType: 'it-ai',
			name: '自動テスト',
			company: '',
			email: 'e2e@example.com',
			message: '',
			...fields
		}
	});
}

async function openForm(page: Page, path: string) {
	const address = nextAddress();
	await page.route('**/api/contact?*', (route) =>
		route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': address } })
	);
	// Not `load`: one test holds back the Turnstile script.
	await page.goto(path, { waitUntil: 'domcontentloaded' });
	return page.locator('[data-contact-form]');
}

const checkPassed = (page: Page) =>
	expect(page.locator('[data-turnstile]')).toHaveAttribute('data-state', 'passed', {
		timeout: 15_000
	});

async function fillContact(page: Page) {
	await page.locator('#inquiryType').click();
	await page.getByRole('option', { name: /^(IT・AIソリューション|IT & AI Solutions)$/ }).click();
	await page.locator('#name').fill('自動テスト');
	await page.locator('#email').fill('e2e@example.com');
}

test('shows localized server validation without native browser messages', async ({ page }) => {
	const form = await openForm(page, '/ja/contact');
	await expect(form).toHaveAttribute('novalidate', '');
	const inquiryType = form.getByLabel('お問い合わせ種別');
	await expect(inquiryType).toHaveText('選択してください');
	await inquiryType.click();
	await expect(page.getByRole('option')).toHaveText([
		'IT・AIソリューション',
		'コーポレートアドバイザリー',
		'会社について',
		'弊社への営業'
	]);
	await page.keyboard.press('Escape');
	const submitButton = form.getByRole('button', { name: '送信する' });
	await expect(submitButton.locator('svg.lucide-send')).toBeVisible();
	await checkPassed(page);
	await submitButton.click();
	await expect(page.locator('#inquiryType-error')).toHaveText('入力してください。');
	await expect(page.locator('#name-error')).toHaveText('入力してください。');
	await expect(page.locator('#message-error')).toBeHidden();
	await expect(inquiryType).toHaveAttribute('aria-invalid', 'true');
	await expect(page.locator('#name')).toHaveAttribute('aria-invalid', 'true');

	// The spent token is replaced, so the corrected form can be sent.
	await checkPassed(page);
	await fillContact(page);
	await submitButton.click();
	await expect(page.getByText('送信しました')).toBeVisible();
	expect(slackMessages).toHaveLength(1);
});

test('returns locale-aware contact validation errors', async ({ request }) => {
	const response = await send(request, {
		inquiryType: 'forged-category',
		name: '',
		email: '',
		[TURNSTILE_TOKEN_FIELD]: DUMMY_TOKEN
	});
	expect(response.status()).toBe(400);
	const result = await response.json();
	expect(result.errors.inquiryType[0]).toBe('入力してください。');
	expect(result.errors.name[0]).toBe('入力してください。');
	expect(result.errors.message).toBeUndefined();
});

test('delivers a meeting request from the English booking page', async ({ page }) => {
	await openForm(page, '/en/book');
	await fillContact(page);
	await page.locator('#slot1_date').fill(bookingWindow().min);
	await page.locator('[name="slot1_time"]').selectOption('10:00');
	await checkPassed(page);
	await page.getByRole('button', { name: 'Request a meeting' }).click();
	await expect(page.locator('[data-contact-success]')).toBeVisible();
	expect(slackMessages).toHaveLength(1);
	expect(slackMessages[0].text).toBe('MTG予約リクエスト（IT &amp; AI Solutions）: 自動テスト');
	expect(JSON.stringify(slackMessages[0])).not.toContain('要確認');
	expect(JSON.stringify(slackMessages[0])).not.toContain(DUMMY_TOKEN);
});

test('delivers an inquiry with a filled hidden field under a review label', async ({ page }) => {
	await openForm(page, '/ja/contact');
	const honeypot = page.locator(`#${HONEYPOT_FIELD}`);
	await expect(honeypot).not.toBeInViewport();
	await expect(honeypot).toHaveAttribute('tabindex', '-1');
	await expect(honeypot).toHaveAttribute('autocomplete', 'off');
	await honeypot.evaluate((input: HTMLInputElement) => (input.value = '03-0000-0000'));
	await fillContact(page);
	await checkPassed(page);
	await page.getByRole('button', { name: '送信する' }).click();
	await expect(page.getByText('送信しました')).toBeVisible();
	expect(slackMessages).toHaveLength(1);
	expect(slackMessages[0].text).toMatch(/^\[要確認\] お問い合わせ/);
	expect(slackMessages[0].blocks[0].text?.text).toBe('[要確認] 新しいお問い合わせ');
});

test('refuses submissions without a token, also from native form posts', async ({ request }) => {
	for (const accept of ['application/json', 'text/html']) {
		const response = await send(
			request,
			{ [HONEYPOT_FIELD]: 'https://spam.invalid' },
			{ headers: { accept } }
		);
		expect(response.status()).toBe(400);
		await expect(response.json()).resolves.toEqual({ verificationFailed: true });
	}
	expect(slackMessages).toHaveLength(0);
});

test('refuses submissions from another or an unknown origin', async ({ request }) => {
	const token = { [TURNSTILE_TOKEN_FIELD]: DUMMY_TOKEN };
	const crossSite = await send(request, token, { headers: { origin: 'https://evil.example' } });
	expect(crossSite.status()).toBe(403);

	// Astro's own origin check only looks at form content types; the endpoint covers the rest.
	for (const headers of [{ origin: 'https://evil.example' }, {}]) {
		const response = await request.post('/api/contact', { headers, data: { name: 'x' } });
		expect(response.status()).toBe(403);
	}
	expect(slackMessages).toHaveLength(0);
});

test('limits submissions per address', async ({ request }) => {
	const address = nextAddress();
	// Local windows follow the clock, so a run can straddle two of them: 11 requests always
	// put at least 6 into one.
	const statuses: number[] = [];
	for (let count = 0; count < 11; count += 1) {
		const response = await send(request, {}, { address });
		statuses.push(response.status());
		if (response.status() === 429) {
			expect(response.headers()['retry-after']).toBe('60');
			await expect(response.json()).resolves.toEqual({ rateLimited: true });
		}
	}
	expect(statuses.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
	expect(statuses).toContain(429);
	expect((await send(request, {})).status()).toBe(400);
});

// Oversized bodies are covered by the unit tests: answering before the body is read stops
// `wrangler dev` (4.127) with "Network connection lost".
test('accepts the longest Japanese message', async ({ request }) => {
	const response = await send(request, {
		message: 'あ'.repeat(4000),
		utm_source: 'x'.repeat(2000),
		[TURNSTILE_TOKEN_FIELD]: 'x'.repeat(2048)
	});
	expect(response.status()).toBe(200);
	expect(slackMessages).toHaveLength(1);
});

test('holds sending until the check is done and explains a failed check', async ({ page }) => {
	let submissions = 0;
	let failScript = () => {};
	const scriptHeld = new Promise<void>((resolve) => (failScript = resolve));
	await page.route(TURNSTILE_SCRIPT, async (route) => {
		await scriptHeld;
		await route.abort();
	});
	await openForm(page, '/ja/contact');
	page.on('request', (request) => {
		if (request.url().includes('/api/contact')) submissions += 1;
	});
	await fillContact(page);
	await page.getByRole('button', { name: '送信する' }).click();
	await expect(page.locator('[data-form-notice]')).toContainText('数秒待ってから');

	failScript();
	await expect(page.locator('[data-form-error]')).toContainText('確認できませんでした');
	await expect(page.locator('[data-form-notice]')).toBeHidden();
	expect(submissions).toBe(0);

	// Sending again retries the check without losing what was typed.
	await page.unroute(TURNSTILE_SCRIPT);
	await page.getByRole('button', { name: '送信する' }).click();
	await checkPassed(page);
	await expect(page.locator('[data-form-error]')).toBeHidden();
	await expect(page.locator('#name')).toHaveValue('自動テスト');
	await page.getByRole('button', { name: '送信する' }).click();
	await expect(page.getByText('送信しました')).toBeVisible();
});

test('renews the token after every failure except the rate limit', async ({ page }) => {
	await openForm(page, '/en/contact');
	await fillContact(page);
	await page.evaluate(() => {
		const { turnstile } = window as unknown as { turnstile?: { reset(id: string): void } };
		if (!turnstile) return;
		const reset = turnstile.reset.bind(turnstile);
		turnstile.reset = (id) => {
			document.body.dataset.resets = String(Number(document.body.dataset.resets ?? 0) + 1);
			reset(id);
		};
	});
	const submit = page.getByRole('button', { name: 'Send' });
	const error = page.locator('[data-form-error]');

	for (const { reply, message, resets } of [
		{ reply: { status: 429, json: { rateLimited: true } }, message: 'about a minute', resets: 0 },
		{ reply: { status: 502, json: { unavailable: true } }, message: 'Sending failed', resets: 1 },
		{
			reply: { status: 403, json: { verificationFailed: true } },
			message: 'could not confirm',
			resets: 2
		},
		{ reply: undefined, message: 'Sending failed', resets: 3 }
	]) {
		await page.route('**/api/contact?*', (route) => (reply ? route.fulfill(reply) : route.abort()));
		await checkPassed(page);
		await submit.click();
		await expect(error).toContainText(message);
		await expect(submit).toBeEnabled();
		expect(Number((await page.locator('body').getAttribute('data-resets')) ?? 0)).toBe(resets);
	}
});

test.describe('without JavaScript', () => {
	test.use({ javaScriptEnabled: false });

	for (const path of ['/ja/contact', '/en/contact', '/ja/book', '/en/book']) {
		test(`explains why ${path} cannot be sent and shows no address`, async ({ page }) => {
			await page.goto(path);
			const form = page.locator('[data-contact-form]');
			await expect(form.locator('noscript p')).toBeVisible();
			await expect(form.locator('noscript p')).toContainText('JavaScript');
			await expect(form.locator('button[type="submit"]')).toBeDisabled();
			await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
		});
	}
});
