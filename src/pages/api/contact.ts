import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';

import {
	type ContactInquiryType,
	type ContactMode,
	contactSchema,
	escapeSlackMrkdwn,
	HONEYPOT_FIELD,
	MEETING_TOOLS,
	readAttribution,
	readBooking,
	readContactValues,
	splitSlackMessage,
	TURNSTILE_ACTIONS,
	TURNSTILE_TOKEN_FIELD
} from '../../contact';
import { getDictionary, isLocale } from '../../i18n';
import {
	rateLimitKey,
	usableTurnstileSecret,
	verifyTurnstile
} from '../../lib/server/contact-protection';

// Room for the longest message in Japanese, the attribution fields, and a Turnstile token.
const MAX_BODY_BYTES = 65_536;
const RATE_LIMIT_PERIOD_SECONDS = 60;

class BodyTooLargeError extends Error {}

type Outcome =
	| 'accepted'
	| 'accepted_honeypot_flagged'
	| 'rejected_origin'
	| 'rejected_rate_limit'
	| 'rejected_too_large'
	| 'rejected_malformed'
	| 'rejected_no_token'
	| 'rejected_turnstile'
	| 'rejected_invalid_input'
	| 'failed_turnstile_not_configured'
	| 'failed_turnstile_unavailable'
	| 'failed_slack_not_configured'
	| 'failed_slack';

// What the log line may carry. Never add contact details, message text, tokens, secrets, or
// IP addresses here.
interface SubmissionLog {
	form: string | null;
	mode: ContactMode | null;
	locale: string | null;
	hasToken: boolean | null;
	turnstileErrorCodes: string[];
	rateLimiterFailed?: boolean;
	slackStatus?: number;
	slackError?: string;
}

function json(body: object, status: number, headers: Record<string, string> = {}) {
	return Response.json(body, {
		status,
		headers: {
			'cache-control': 'no-store',
			'content-type': 'application/json; charset=utf-8',
			...headers
		}
	});
}

async function readLimitedFormData(request: Request) {
	if (!request.body) return new FormData();

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_BODY_BYTES) {
			await reader.cancel();
			throw new BodyTooLargeError();
		}
		chunks.push(value);
	}

	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}

	return new Request(request.url, {
		method: request.method,
		headers: request.headers,
		body
	}).formData();
}

export const POST: APIRoute = async ({ request }) => {
	const url = new URL(request.url);
	const log: SubmissionLog = {
		form: null,
		mode: null,
		locale: null,
		hasToken: null,
		turnstileErrorCodes: []
	};
	// Every submission ends here, with exactly one structured log line.
	const finish = (
		outcome: Outcome,
		status: number,
		body: object,
		headers?: Record<string, string>
	) => {
		const line = JSON.stringify({ event: 'contact_submission', outcome, status, ...log });
		if (status >= 500) console.error(line);
		else console.log(line);
		return json(body, status, headers);
	};

	if (request.headers.get('origin') !== url.origin) {
		return finish('rejected_origin', 403, { unavailable: true });
	}

	const remoteIp = request.headers.get('cf-connecting-ip');
	try {
		const { success } = await env.CONTACT_RATE_LIMITER.limit({ key: rateLimitKey(remoteIp) });
		if (!success) {
			return finish(
				'rejected_rate_limit',
				429,
				{ rateLimited: true },
				{ 'retry-after': String(RATE_LIMIT_PERIOD_SECONDS) }
			);
		}
	} catch {
		// The limiter only caps volume; Turnstile still decides about this submission.
		log.rateLimiterFailed = true;
	}

	const contentLength = Number(request.headers.get('content-length') ?? 0);
	if (contentLength > MAX_BODY_BYTES) {
		return finish('rejected_too_large', 413, { unavailable: true });
	}

	let data: FormData;
	try {
		data = await readLimitedFormData(request);
	} catch (error) {
		return error instanceof BodyTooLargeError
			? finish('rejected_too_large', 413, { unavailable: true })
			: finish('rejected_malformed', 400, { unavailable: true });
	}

	const localeValue = String(data.get('locale') ?? url.searchParams.get('locale') ?? '');
	const locale = isLocale(localeValue) ? localeValue : 'en';
	const messages = getDictionary(locale);
	const values = readContactValues(data);
	const isBooking = String(data.get('mode') ?? '') === 'book';
	const mode: ContactMode = isBooking ? 'book' : 'contact';
	const action = TURNSTILE_ACTIONS[mode];
	const token = String(data.get(TURNSTILE_TOKEN_FIELD) ?? '');
	Object.assign(log, { form: action, mode, locale, hasToken: token !== '' });

	const secret = usableTurnstileSecret(env.CONTACT_TURNSTILE_SECRET_KEY, url.hostname);
	if (!secret) {
		return finish('failed_turnstile_not_configured', 503, { unavailable: true });
	}
	if (!token) return finish('rejected_no_token', 400, { verificationFailed: true });

	const verification = await verifyTurnstile({ secret, token, action, remoteIp });
	log.turnstileErrorCodes = verification.errorCodes;
	if (verification.status === 'unavailable') {
		return finish('failed_turnstile_unavailable', 503, { unavailable: true });
	}
	if (verification.status !== 'passed') {
		return finish('rejected_turnstile', 403, { verificationFailed: true });
	}

	const parsed = contactSchema(messages).safeParse(values);
	const bookingResult = readBooking(data, messages, isBooking);
	if (!parsed.success || Object.keys(bookingResult.errors).length) {
		const errors = {
			...(parsed.success ? {} : z.flattenError(parsed.error).fieldErrors),
			...bookingResult.errors
		};
		return finish('rejected_invalid_input', 400, { values, errors });
	}

	const webhook = env.SLACK_WEBHOOK_URL;
	if (!webhook) return finish('failed_slack_not_configured', 503, { values, unavailable: true });

	// A person can end up here when the browser fills in the hidden field, so the inquiry is
	// delivered with a label instead of being dropped.
	const honeypotFilled = String(data.get(HONEYPOT_FIELD) ?? '') !== '';
	const label = honeypotFilled ? '[要確認] ' : '';

	const { inquiryType, name, company, email, message } = parsed.data;
	const { booking } = bookingResult;
	const toolLabels: Record<(typeof MEETING_TOOLS)[number], string> = {
		'google-meet': 'Google Meet',
		zoom: 'Zoom',
		teams: 'Microsoft Teams',
		any: '指定なし'
	};
	const weekdays = ['日', '月', '火', '水', '木', '金', '土'];
	const bookingText = booking
		? booking.slots
				.map((slot, index) => {
					const weekday = weekdays[new Date(`${slot.date}T00:00:00Z`).getUTCDay()];
					return `第${index + 1}希望: ${slot.date}（${weekday}）${slot.time}〜（30分・JST）`;
				})
				.join('\n') + `\nオンライン会議: ${toolLabels[booking.meetingTool]}`
		: '';
	const inquiryTypeLabels: Record<ContactInquiryType, string> = {
		'it-ai': messages.form_inquiry_it_ai,
		'corporate-advisory': messages.form_inquiry_advisory,
		company: messages.form_inquiry_company,
		sales: messages.form_inquiry_sales
	};
	const inquiryTypeLabel = inquiryTypeLabels[inquiryType];
	const messageChunks = message ? splitSlackMessage(message) : [];
	const attribution = readAttribution(data);
	const attributionText = [
		`流入元: ${attribution.utm_source ? `utm_source=${attribution.utm_source}` : attribution.referrer ? `referrer=${attribution.referrer}` : 'リファラなし（直接・メールアプリ等）'}`,
		...(attribution.utm_medium ? [`utm_medium=${attribution.utm_medium}`] : []),
		...(attribution.utm_campaign ? [`utm_campaign=${attribution.utm_campaign}`] : []),
		...(attribution.utm_content ? [`utm_content=${attribution.utm_content}`] : []),
		...(attribution.utm_term ? [`utm_term=${attribution.utm_term}`] : []),
		...(attribution.utm_source && attribution.referrer ? [`referrer=${attribution.referrer}`] : []),
		`着地ページ: ${attribution.landing ?? '不明'}`,
		...(attribution.cta ? [`押したボタン: ${attribution.cta}`] : [])
	].join('\n');
	const detail = (label: string, value: string) => ({
		type: 'section',
		text: { type: 'mrkdwn', text: `*${label}*\n${value}` }
	});

	let response: Response;
	try {
		response = await fetch(webhook, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				text: `${label}${booking ? 'MTG予約リクエスト' : 'お問い合わせ'}（${escapeSlackMrkdwn(inquiryTypeLabel)}）: ${escapeSlackMrkdwn(name)}`,
				blocks: [
					{
						type: 'header',
						text: {
							type: 'plain_text',
							text: `${label}${booking ? '新しいMTG予約リクエスト' : '新しいお問い合わせ'}`
						}
					},
					...(honeypotFilled
						? [
								detail(
									'要確認',
									'画面に表示されない項目に入力がありました。自動送信の可能性があります（ブラウザの自動入力でも起こります）。'
								)
							]
						: []),
					...(booking ? [detail('希望日時', escapeSlackMrkdwn(bookingText))] : []),
					detail('お問い合わせ種別', escapeSlackMrkdwn(inquiryTypeLabel)),
					detail('お名前', escapeSlackMrkdwn(name)),
					...(company ? [detail('会社名', escapeSlackMrkdwn(company))] : []),
					detail(
						'メールアドレス',
						`<mailto:${escapeSlackMrkdwn(email)}|${escapeSlackMrkdwn(email)}>`
					),
					{ type: 'divider' },
					...(messageChunks.length
						? messageChunks.map((chunk, index) =>
								detail(index === 0 ? 'ご相談内容' : `ご相談内容（続き ${index + 1}）`, chunk)
							)
						: [detail('ご相談内容', '（未記入）')]),
					{ type: 'divider' },
					detail('流入情報', escapeSlackMrkdwn(attributionText)),
					{
						type: 'context',
						elements: [{ type: 'mrkdwn', text: `${locale} · cauchye.com` }]
					}
				]
			})
		});
	} catch (error) {
		// Only the error name: the message can contain the webhook URL.
		log.slackError = error instanceof Error ? error.name : 'unknown';
		return finish('failed_slack', 502, { values, unavailable: true });
	}

	if (!response.ok) {
		log.slackStatus = response.status;
		return finish('failed_slack', 502, { values, unavailable: true });
	}

	return finish(honeypotFilled ? 'accepted_honeypot_flagged' : 'accepted', 200, { success: true });
};
