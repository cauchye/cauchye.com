// Runs one Cloudflare Turnstile widget in the browser and tracks whether the visitor has a
// usable token. https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

interface TurnstileApi {
	render(container: HTMLElement, options: Record<string, unknown>): string | null | undefined;
	reset(widgetId: string): void;
	remove(widgetId: string): void;
}

declare global {
	interface Window {
		turnstile?: TurnstileApi;
	}
}

// `interactive`: Cloudflare shows the widget and waits for the visitor.
export type TurnstileState = 'pending' | 'interactive' | 'passed' | 'failed';

export interface TurnstileCheck {
	readonly state: TurnstileState;
	readonly token: string;
	// Drops the current token and asks for a new one.
	restart(): void;
	// Removes the widget once the form is done.
	stop(): void;
}

function loadApi(): Promise<TurnstileApi> {
	return new Promise((resolve, reject) => {
		if (window.turnstile) return resolve(window.turnstile);
		const script = document.createElement('script');
		script.src = SCRIPT_URL;
		script.async = true;
		script.onload = () =>
			window.turnstile ? resolve(window.turnstile) : reject(new Error('Turnstile is missing'));
		script.onerror = () => {
			script.remove();
			reject(new Error('Turnstile could not be loaded'));
		};
		document.head.appendChild(script);
	});
}

export function createTurnstileCheck(container: HTMLElement, onChange: () => void): TurnstileCheck {
	let state: TurnstileState = 'pending';
	let token = '';
	let widgetId: string | null | undefined;
	let starting = false;
	let stopped = false;

	const update = (next: TurnstileState, nextToken = '') => {
		if (stopped) return;
		state = next;
		token = nextToken;
		container.dataset.state = next;
		onChange();
	};

	const start = async () => {
		if (starting) return;
		starting = true;
		try {
			const api = await loadApi();
			widgetId = api.render(container, {
				sitekey: container.dataset.sitekey,
				action: container.dataset.action,
				language: container.dataset.language,
				theme: 'dark',
				size: 'flexible',
				appearance: 'interaction-only',
				'response-field': false,
				// Expired tokens are replaced by `restart` below, not by the widget as well.
				'refresh-expired': 'never',
				callback: (value: string) => update('passed', value),
				'before-interactive-callback': () => {
					// The widget takes up space from now on.
					container.dataset.interactive = '';
					update('interactive');
				},
				'after-interactive-callback': () => {
					if (state === 'interactive') update('pending');
				},
				'expired-callback': restart,
				'timeout-callback': () => update('pending'),
				'unsupported-callback': () => update('failed'),
				// Turnstile keeps retrying by itself; a later success replaces this state.
				'error-callback': () => {
					update('failed');
					return true;
				}
			});
			if (!widgetId) update('failed');
		} catch {
			update('failed');
		} finally {
			starting = false;
		}
	};

	function restart() {
		if (stopped) return;
		update('pending');
		if (widgetId) window.turnstile?.reset(widgetId);
		else void start();
	}

	void start();

	return {
		get state() {
			return state;
		},
		get token() {
			return token;
		},
		restart,
		stop() {
			stopped = true;
			if (widgetId) window.turnstile?.remove(widgetId);
		}
	};
}
