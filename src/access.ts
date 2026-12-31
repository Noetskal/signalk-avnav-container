import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** Name of the device in Signal K under Security -> Devices. */
const CLIENT_ID = 'signalk-avnav-container';
const TOKEN_FILE = 'access-token.json';
const PENDING_POLL_MS = 5_000;
const CHECK_MS = 30_000;

export type AccessState =
  | 'checking'
  /** Signal K runs without security, no permission needed. */
  | 'unsecured'
  /** Requested, the user has not decided yet. */
  | 'pending'
  | 'denied'
  /** Signal K does not accept access requests from devices. */
  | 'blocked'
  | 'approved'
  /** Approved, but AvNav cannot send anything. */
  | 'readonly';

export interface AccessInfo {
  state: AccessState;
  /** Signal K also answers without login ("Allow Readonly Access"). */
  openForAll: boolean;
}

interface LoginStatus {
  status?: string;
  authenticationRequired?: boolean;
  readOnlyAccess?: boolean;
  userLevel?: string;
}

interface Reply {
  state?: string;
  statusCode?: number;
  requestId?: string;
  accessRequest?: { permission?: string; token?: string };
}

/**
 * Gets this plugin its own access to Signal K through an access request, which
 * an admin approves once. The token is kept in the plugin's data directory,
 * outside of what AvNav can see.
 */
export class Access {
  token: string | null = null;
  info: AccessInfo = { state: 'checking', openForAll: false };
  /** Called when the token changes while running. */
  onChange: () => void = () => {};
  /** Kept over plugin restarts: Signal K refuses a second pending request. */
  private requestId: string | null = null;

  constructor(
    private readonly dataDir: string,
    private readonly log: (message: string) => void
  ) {}

  private get file(): string {
    return path.join(this.dataDir, TOKEN_FILE);
  }

  /** Follows the state until the signal is aborted. */
  async run(origin: string, signal: AbortSignal): Promise<void> {
    this.info = { state: 'checking', openForAll: false };
    this.token = await this.load();

    while (!signal.aborted) {
      try {
        await this.step(origin, signal);
      } catch (error) {
        // Signal K may not accept connections yet; keep what is known.
        if (!signal.aborted) this.log(`Access check failed: ${error}`);
      }
      const waiting = ['checking', 'pending'].includes(this.info.state);
      await sleep(waiting ? PENDING_POLL_MS : CHECK_MS, undefined, {
        signal,
        ref: false
      });
    }
  }

  private async step(origin: string, signal: AbortSignal): Promise<void> {
    const call = (url: string, init: RequestInit = {}) =>
      fetch(origin + url, {
        ...init,
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])
      });

    const response = await call('/skServer/loginStatus', {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {}
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const login = (await response.json()) as LoginStatus;
    const openForAll = login.readOnlyAccess === true;
    const set = (state: AccessState) => (this.info = { state, openForAll });

    if (login.authenticationRequired === false) return void set('unsecured');

    if (this.token) {
      if (login.status === 'loggedIn') {
        return void set(login.userLevel === 'readonly' ? 'readonly' : 'approved');
      }
      // Removed in Signal K or expired: ask again.
      this.log('Signal K no longer accepts the access token');
      await this.store(null);
    }

    // Asking again after a refusal is up to the user, by saving the settings.
    if (this.info.state === 'denied') return void set('denied');

    const reply = this.requestId
      ? await call(`/signalk/v1/requests/${this.requestId}`)
      : await call('/signalk/v1/access/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: CLIENT_ID,
            description: 'AvNav',
            permissions: 'readwrite'
          })
        });
    if (reply.status === 403) return void set('blocked');
    // The only cause for a well-formed request: one is already waiting.
    if (reply.status === 400) return void set('pending');
    if (!reply.ok) {
      // Signal K forgets requests after an hour.
      this.requestId = null;
      throw new Error(`Access request: HTTP ${reply.status}`);
    }

    const body = (await reply.json()) as Reply;
    if (body.state === 'PENDING') {
      this.requestId = body.requestId ?? null;
      return void set('pending');
    }

    this.requestId = null;
    if (body.accessRequest?.permission === 'APPROVED' && body.accessRequest.token) {
      await this.store(body.accessRequest.token);
      set('approved');
    } else {
      set('denied');
    }
  }

  private async load(): Promise<string | null> {
    try {
      const { token } = JSON.parse(await fs.readFile(this.file, 'utf8'));
      return typeof token === 'string' ? token : null;
    } catch {
      return null;
    }
  }

  private async store(token: string | null): Promise<void> {
    this.token = token;
    this.onChange();
    if (token === null) {
      await fs.rm(this.file, { force: true });
      return;
    }
    // The mode only applies to new files.
    await fs.rm(this.file, { force: true });
    await fs.writeFile(this.file, JSON.stringify({ token }), { mode: 0o600 });
  }
}
