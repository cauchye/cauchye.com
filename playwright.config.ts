import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineConfig } from '@playwright/test';

const port = Number(process.env.PLAYWRIGHT_PORT ?? 4173);
const baseURL = `http://127.0.0.1:${port}`;

// Each run gets an empty local D1/R2/KV so the suite always exercises a fresh EmDash
// install: schema bootstrap on the first request, then the seeded content.
const stateDir = (process.env.PLAYWRIGHT_STATE_DIR ??= mkdtempSync(join(tmpdir(), 'cauchye-e2e-')));
export const bootstrapToken = 'e2e-only-emdash-bootstrap-token';
// The contact suite listens here in place of Slack, so no test can reach a real channel.
export const slackPort = port + 1;

const vars = {
	EMDASH_BOOTSTRAP_TOKEN: bootstrapToken,
	SLACK_WEBHOOK_URL: `http://127.0.0.1:${slackPort}/slack`,
	// Cloudflare's published testing keys: the widget and the server check always pass.
	CONTACT_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
	CONTACT_TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA'
};
const varFlags = Object.entries(vars)
	.map(([name, value]) => `--var ${name}:${value}`)
	.join(' ');

export default defineConfig({
	testDir: './tests',
	// The site suite runs against the seeded content, which has no articles; the articles
	// suite then adds its fixtures to the same local database.
	projects: [
		{ name: 'site', testMatch: 'site.e2e.ts' },
		{ name: 'contact', testMatch: 'contact.e2e.ts' },
		{ name: 'articles', testMatch: 'articles.e2e.ts', dependencies: ['site'] }
	],
	globalSetup: './tests/global-setup.ts',
	use: { baseURL },
	webServer: {
		command: `pnpm run build && pnpm exec wrangler dev --ip 127.0.0.1 --port ${port} --persist-to ${stateDir} ${varFlags}`,
		url: `${baseURL}/en`,
		reuseExistingServer: !process.env.CI
	}
});
