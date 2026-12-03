import { describe, expect, it } from 'vitest';
import { buildWslEnv, classifyDockerProbeError, isWsl } from '../src/detect.ts';

describe('WSL + Windows Docker detection helpers', () => {
  it('detects WSL via env vars or /proc/version without false positives on win32 or plain Linux', () => {
    expect(isWsl('win32', { WSL_DISTRO_NAME: 'Ubuntu' }, 'Linux version 6.6.0-microsoft-standard-WSL2')).toBe(false);
    expect(isWsl('linux', { WSL_DISTRO_NAME: 'Ubuntu' }, '')).toBe(true);
    expect(isWsl('linux', { WSL_INTEROP: '/run/WSL/123_interop' }, '')).toBe(true);
    expect(isWsl('linux', {}, 'Linux version 6.6.36.3-microsoft-standard-WSL2')).toBe(true);
    expect(isWsl('linux', {}, 'Linux version 6.8.0-45-generic (Ubuntu)')).toBe(false);
  });

  it('classifies Docker Desktop WSL stub, permission denied, and stopped daemon errors', () => {
    expect(
      classifyDockerProbeError(
        'The command "docker" could not be found in this WSL 2 distro.\nWe recommend to activate the WSL integration in Docker Desktop settings.',
      ),
    ).toBe('wsl_integration_disabled');
    expect(
      classifyDockerProbeError('permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock'),
    ).toBe('permission_denied');
    expect(
      classifyDockerProbeError('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'),
    ).toBe('daemon_stopped');
  });

  it('builds WSLENV without duplicating existing variables and preserves path flags', () => {
    expect(buildWslEnv(undefined, ['ACL_NETWORK', 'ACL_MODELS_DIR/p', 'ACL_MODEL_NAME'])).toBe(
      'ACL_NETWORK:ACL_MODELS_DIR/p:ACL_MODEL_NAME',
    );
    expect(buildWslEnv('FOO/u:ACL_NETWORK', ['ACL_NETWORK', 'ACL_MODELS_DIR/p', 'ACL_MODEL_NAME'])).toBe(
      'FOO/u:ACL_NETWORK:ACL_MODELS_DIR/p:ACL_MODEL_NAME',
    );
    expect(buildWslEnv('ACL_MODELS_DIR/p', ['ACL_NETWORK', 'ACL_MODELS_DIR/p'])).toBe(
      'ACL_MODELS_DIR/p:ACL_NETWORK',
    );
  });
});
