/**
 * I5 PERMISSION_REQUEST (docs/session-permissions.md, Decision 3): an ERC-7715 `wallet_requestExecutionPermissions`
 * request is what the user approves on the MetaMask path. The digest binds every field of it and the recipient that
 * [S] binds off chain, which ERC-7715's periodic permissions cannot carry.
 */
import { describe, expect, it } from 'vitest';
import { UnsignedPayload, approvalDigest, fixtures, type RenderModel } from '../src/index.ts';

const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const SESSION = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';
const MERCHANT = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const request = {
  chainId: '0xaa36a7', from: USER, to: SESSION,
  permission: { type: 'erc20-token-periodic', isAdjustmentAllowed: false, data: { tokenAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', periodAmount: '0x1312d00', periodDuration: 86400, startTime: 1800000000, justification: 'x' } },
  rules: [{ type: 'expiry', data: { timestamp: 1802592000 } }],
};
const payload = { kind: 'PERMISSION_REQUEST', chain_id: 11155111, from: USER, request, recipient: null };
const rm: RenderModel = fixtures.renderT1();

describe('PERMISSION_REQUEST payload', () => {
  it('parses', () => expect(UnsignedPayload.parse(payload)).toEqual(payload));

  it.each([
    ['an adjustable request', { ...request, permission: { ...request.permission, isAdjustmentAllowed: true } }],
    ['a permission type the app does not grant', { ...request, permission: { ...request.permission, type: 'erc20-token-stream' } }],
    ['no expiry rule', { ...request, rules: [] }],
    ['another account', { ...request, from: MERCHANT }],
    ['another chain', { ...request, chainId: '0x1' }],
  ])('refuses %s', (_, r) => {
    expect(UnsignedPayload.safeParse({ ...payload, request: r }).success).toBe(false);
  });

  it('the digest changes with any field, the recipient included, and not with address casing', () => {
    const d = approvalDigest(UnsignedPayload.parse(payload), null, rm);
    const changed = (p: object) => approvalDigest(UnsignedPayload.parse(p), null, rm);
    expect(changed({ ...payload, recipient: MERCHANT })).not.toBe(d);
    expect(changed({ ...payload, request: { ...request, permission: { ...request.permission, data: { ...request.permission.data, periodAmount: '0x1312d01' } } } })).not.toBe(d);
    expect(changed({ ...payload, request: { ...request, rules: [{ type: 'expiry', data: { timestamp: 1802592001 } }] } })).not.toBe(d);
    expect(changed({ ...payload, from: USER.toLowerCase(), request: { ...request, from: USER.toLowerCase() } })).toBe(d);
  });
});
