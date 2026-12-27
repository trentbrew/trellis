/**
 * Who may read this store over the wire (ADR 0072 §4): this person's own
 * identity, and the devices approved under it with `trellis pair`.
 *
 * The caller signs both endpoint ids with its device key. The QUIC handshake
 * already proves the endpoint ids, so a copied proof is useless from any other
 * endpoint or towards any other machine. Keys are looked up on every message:
 * a revoked device is cut off at once, even in the middle of a pull.
 */

import { signMessage, verifySignature } from '../identity/identity.js';
import { getSigningMaterial, resolveDevicePublicKey } from '../identity/pairing.js';
import type { WireProof } from './types.js';

const text = (from: string, to: string) => `trellis-wire/1\n${from}\n${to}`;

/** Undefined when this machine has no identity to prove. */
export function wireProof(trellisDir: string, from: string, to: string): WireProof | undefined {
  const me = getSigningMaterial(trellisDir);
  if (!me) return undefined;
  return {
    identity: me.identityEntityId,
    device: me.signedWith,
    signature: signMessage(text(from, to), me.privateKey),
  };
}

export function mayRead(trellisDir: string, proof: unknown, from: string, to: string): boolean {
  const { identity, device, signature } = (proof ?? {}) as Partial<WireProof>;
  if (typeof identity !== 'string' || typeof device !== 'string' || typeof signature !== 'string') return false;
  // People in peers.json are known, not approved: their ops verify, but they may not read.
  if (getSigningMaterial(trellisDir)?.identityEntityId !== identity) return false;
  const key = resolveDevicePublicKey(trellisDir, identity, device);
  if (!key) return false;
  try {
    return verifySignature(text(from, to), signature, key);
  } catch {
    return false;
  }
}
