// Server-side checks in front of the contact form: who is sending (rate limit key) and
// whether Cloudflare Turnstile vouches for the submission.

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const SITEVERIFY_TIMEOUT_MS = 10_000;
// Documented maximum length of a Turnstile token.
const MAX_TOKEN_LENGTH = 2048;
// Pages the production widget may be solved on.
const EXPECTED_HOSTNAMES: readonly string[] = ['www.cauchye.com'];
// Cloudflare's published testing secrets (not credentials): always pass, always fail, and
// "token already spent". They accept any token, so they only count on a local server.
const TEST_SECRETS: readonly string[] = [
	'1x0000000000000000000000000000000AA',
	'2x0000000000000000000000000000000AA',
	'3x0000000000000000000000000000000AA'
];
const LOOPBACK_HOSTNAMES: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];
// Answers about our own setup or Cloudflare's service rather than about the visitor.
const SERVICE_ERROR_CODES: readonly string[] = [
	'internal-error',
	'invalid-input-secret',
	'missing-input-secret'
];

// One counter per IPv4 address or IPv6 /64, the block a single subscriber usually controls.
export function rateLimitKey(address: string | null): string {
	if (!address) return 'unknown';
	if (!address.includes(':')) return address;
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
	if (mapped) return mapped[1];

	const [head, tail] = address.split('::');
	const groups = head ? head.split(':') : [];
	if (tail !== undefined) {
		const tailGroups = tail ? tail.split(':') : [];
		while (groups.length + tailGroups.length < 8) groups.push('0');
		groups.push(...tailGroups);
	}
	const network = groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16));
	return `${network.join(':')}::/64`;
}

// The secret to verify with, or undefined when the server must refuse submissions: none is
// configured, or a testing secret ended up on a public host.
export function usableTurnstileSecret(
	secret: string | undefined,
	requestHostname: string
): string | undefined {
	if (!secret) return undefined;
	if (TEST_SECRETS.includes(secret) && !LOOPBACK_HOSTNAMES.includes(requestHostname)) {
		return undefined;
	}
	return secret;
}

export interface TurnstileResult {
	// `unavailable`: the check itself could not be completed. Callers must refuse the
	// submission for both `rejected` and `unavailable`.
	status: 'passed' | 'rejected' | 'unavailable';
	errorCodes: string[];
}

interface SiteverifyResponse {
	success?: unknown;
	hostname?: unknown;
	action?: unknown;
	'error-codes'?: unknown;
}

export async function verifyTurnstile({
	secret,
	token,
	action,
	remoteIp
}: {
	secret: string;
	token: string;
	action: string;
	remoteIp: string | null;
}): Promise<TurnstileResult> {
	if (token.length > MAX_TOKEN_LENGTH) {
		return { status: 'rejected', errorCodes: ['token-too-long'] };
	}

	const body = new URLSearchParams({ secret, response: token });
	if (remoteIp) body.set('remoteip', remoteIp);

	let result: SiteverifyResponse;
	try {
		const response = await fetch(SITEVERIFY_URL, {
			method: 'POST',
			body,
			signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS)
		});
		if (response.status >= 500) {
			return { status: 'unavailable', errorCodes: [`http-${response.status}`] };
		}
		result = ((await response.json()) ?? {}) as SiteverifyResponse;
	} catch (error) {
		const timedOut = error instanceof Error && error.name === 'TimeoutError';
		return { status: 'unavailable', errorCodes: [timedOut ? 'timeout' : 'request-failed'] };
	}

	if (result.success !== true) {
		const errorCodes = Array.isArray(result['error-codes'])
			? result['error-codes'].map(String)
			: [];
		return {
			status: errorCodes.some((code) => SERVICE_ERROR_CODES.includes(code))
				? 'unavailable'
				: 'rejected',
			errorCodes
		};
	}

	// Testing secrets always answer for `example.com` and leave the action out.
	if (TEST_SECRETS.includes(secret)) return { status: 'passed', errorCodes: [] };

	const errorCodes = [
		...(EXPECTED_HOSTNAMES.includes(String(result.hostname)) ? [] : ['hostname-mismatch']),
		...(result.action === action ? [] : ['action-mismatch'])
	];
	return { status: errorCodes.length ? 'rejected' : 'passed', errorCodes };
}
