/// <reference types="astro/client" />

declare namespace Cloudflare {
	interface Env {
		SLACK_WEBHOOK_URL?: string;
		// Turnstile secret of the contact forms. EmDash reads TURNSTILE_SECRET_KEY for its own
		// comments, hence the prefix.
		CONTACT_TURNSTILE_SECRET_KEY?: string;
		// One-time credential for initialising EmDash while its admin is closed.
		EMDASH_BOOTSTRAP_TOKEN?: string;
	}
}
