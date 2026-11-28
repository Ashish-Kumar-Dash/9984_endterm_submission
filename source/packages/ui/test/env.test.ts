import { describe, expect, it } from 'vitest';
import { unreadEnvWarning } from '../src/env.ts';

describe('unreadEnvWarning', () => {
  it('names each variable the app ignores, with what to use instead', () => {
    const w = unreadEnvWarning({ UI_ORIGIN: 'http://127.0.0.1:5173', NETWORK_PROXY: 'socks5h://127.0.0.1:9050', ACL_UI_ORIGIN: 'x' });
    expect(w).toContain('UI_ORIGIN (use ACL_UI_ORIGIN)');
    expect(w).toContain('NETWORK_PROXY (set the Tor proxy in Settings)');
    expect(w).not.toContain('ACL_UI_ORIGIN (');
  });

  it('says nothing when none is set, or one is set empty (the old example left SEPOLIA_CHECKPOINT empty)', () => {
    expect(unreadEnvWarning({ ACL_UI_ORIGIN: 'x', PATH: '/bin' })).toBeNull();
    expect(unreadEnvWarning({ SEPOLIA_CHECKPOINT: '' })).toBeNull();
  });
});
