import { describe, expect, test } from 'bun:test';
import { blankDirectoryState, decodeDirectoryState } from './serverDirectory';

describe('decoded tenant-owned lookup maps', () => {
  test('workspace and proof lookups never inherit Object.prototype keys', () => {
    const state = blankDirectoryState();
    state.organizations['org-a'] = { name: 'Acme', issuer: 'https://idp.invalid/a', members: {},
      workspaces: {}, domainProofs: {} };
    const org = decodeDirectoryState(JSON.stringify(state)).organizations['org-a']!;
    expect(Object.getPrototypeOf(org.workspaces)).toBeNull();
    expect(Object.getPrototypeOf(org.domainProofs)).toBeNull();
    expect(org.workspaces?.['toString']).toBeUndefined();
    expect(org.domainProofs?.['toString']).toBeUndefined();
  });

  test('a valid own workspace key named toString survives exact dictionary decoding', () => {
    const state = blankDirectoryState();
    state.organizations['org-a'] = { name: 'Acme', issuer: 'https://idp.invalid/a', members: {},
      workspaces: { toString: { id: 'toString', name: 'Literal key', active: false } } };
    const org = decodeDirectoryState(JSON.stringify(state)).organizations['org-a']!;
    expect(Object.hasOwn(org.workspaces!, 'toString')).toBe(true);
    expect(org.workspaces?.toString).toEqual({ id: 'toString', name: 'Literal key', active: false });
  });
});
