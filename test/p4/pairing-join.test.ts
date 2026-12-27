/** Joining another identity: nothing changes on this machine until it is approved. */
import { afterEach, describe, expect, test } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createIdentity,
  ensurePersonIdentity,
  getSigningMaterial,
  listDevices,
  pairAccept,
  pairApprove,
  pairJoin,
  pairStart,
  publicKeyFromDid,
} from '../../src/identity/index.js';

const homeBefore = process.env.HOME;
const made: string[] = [];
afterEach(() => {
  process.env.HOME = homeBefore;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A machine with an identity of its own; `as` runs as that machine. */
function machine() {
  const home = mkdtempSync(join(tmpdir(), 'pair-join-'));
  made.push(home);
  const dir = join(home, 'repo', '.trellis');
  mkdirSync(dir, { recursive: true });
  const as = <T>(fn: () => T): T => {
    const before = process.env.HOME;
    process.env.HOME = home;
    try { return fn(); } finally { process.env.HOME = before; }
  };
  const identity = as(() => ensurePersonIdentity());
  return { dir, as, identity, signsAs: () => as(() => getSigningMaterial(dir)) };
}

type Machine = ReturnType<typeof machine>;
function join1(approver: Machine, joiner: Machine) {
  const start = approver.as(() => pairStart(approver.dir));
  const asked = joiner.as(() => pairJoin(joiner.dir, start.payload));
  return approver.as(() => pairApprove(approver.dir, asked.payload, { yes: true }));
}

describe('joining another identity', () => {
  test('a machine signs as before until the approval arrives', () => {
    const [mac, air] = [machine(), machine()];
    const before = air.signsAs();
    expect(before).toMatchObject({ identityEntityId: air.identity.entityId, signedWith: 'root' });
    const auth = join1(mac, air);
    expect(air.signsAs()).toEqual(before);
    const pending = join(air.dir, 'devices', 'pending-device.json');
    expect(statSync(pending).mode & 0o777).toBe(0o600);

    air.as(() => pairAccept(air.dir, auth.payload));
    expect(air.signsAs()).toMatchObject({ identityEntityId: mac.identity.entityId, signedWith: auth.signed.authorization.deviceId });
    expect(existsSync(pending)).toBe(false);
    expect(readdirSync(join(air.dir, 'devices')).filter((f) => f.startsWith('pending'))).toEqual([]);
  });

  test('a second join that is never approved leaves the first one working', () => {
    const [mac, other, air] = [machine(), machine(), machine()];
    const auth = join1(mac, air);
    air.as(() => pairAccept(air.dir, auth.payload));
    const joined = air.signsAs();
    join1(other, air);
    expect(air.signsAs()).toEqual(joined);
  });

  test("another identity's device cannot approve, and an approver cannot join", () => {
    const [mac, air] = [machine(), machine()];
    const auth = join1(mac, air);
    air.as(() => pairAccept(air.dir, auth.payload));
    expect(() => air.as(() => pairStart(air.dir))).toThrow('cannot approve others');

    const other = machine();
    const start = other.as(() => pairStart(other.dir));
    expect(() => mac.as(() => pairJoin(mac.dir, start.payload))).toThrow('approved devices of its own');
    expect(mac.as(() => listDevices(mac.dir))).toHaveLength(1);
  });
});

test('an Ed25519 did:key gives its own public key, and nothing else does', () => {
  for (let i = 0; i < 50; i++) {
    const { did, publicKey } = createIdentity({ displayName: 'x' });
    expect(publicKeyFromDid(did)).toBe(publicKey);
  }
  for (const bad of ['', 'did:key:unverified-bob', 'did:key:z6Mk', `did:key:z${'1'.repeat(48)}`, 'did:web:example.com', `did:key:z${'0'.repeat(48)}`]) {
    expect(publicKeyFromDid(bad)).toBeNull();
  }
});
