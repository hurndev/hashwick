import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  canonicalCreatorProfileBytes,
  deriveListingMasterKeyHex,
  sha256Hex,
} from './codec.js';
import type { CreatorProfileBody } from './types.js';

const makeProfileBody = (overrides: Partial<CreatorProfileBody> = {}): CreatorProfileBody => ({
  version: 1,
  creatorId: 'hwk1testcreator',
  revision: 1,
  creatorName: 'Test Creator',
  verifiedDomain: null,
  nostrNpub: null,
  nostrAttestation: null,
  creatorLinks: [],
  tipAddress: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

test('canonicalCreatorProfileBytes is deterministic and prefixed with the domain tag', () => {
  const body = makeProfileBody({
    creatorName: 'Alice',
    verifiedDomain: 'alice.example',
    creatorLinks: [
      { label: 'Codeberg', url: 'https://codeberg.org/alice' },
      { label: 'Bandcamp', url: 'https://alice.bandcamp.com' },
    ],
    tipAddress: 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a',
  });
  const bytes = canonicalCreatorProfileBytes(body);
  const text = new TextDecoder().decode(bytes);
  assert.ok(text.startsWith('hashwick:creator-profile:v1\n'));
  assert.equal(text, `hashwick:creator-profile:v1\n${text.slice('hashwick:creator-profile:v1\n'.length)}`);

  // Object key order must not affect the canonical payload.
  const reordered = JSON.parse(JSON.stringify(body)) as CreatorProfileBody;
  const shuffled = {
    updatedAt: reordered.updatedAt,
    tipAddress: reordered.tipAddress,
    creatorLinks: reordered.creatorLinks,
    nostrAttestation: reordered.nostrAttestation,
    nostrNpub: reordered.nostrNpub,
    verifiedDomain: reordered.verifiedDomain,
    creatorName: reordered.creatorName,
    revision: reordered.revision,
    creatorId: reordered.creatorId,
    version: reordered.version,
  } satisfies CreatorProfileBody;
  assert.deepEqual(canonicalCreatorProfileBytes(shuffled), bytes);
  assert.ok(text.includes('"creatorLinks"'));
  assert.ok(text.includes('"label":"Codeberg"'));
});

test('deriveListingMasterKeyHex matches the deterministic cross-platform test vector', () => {
  const secret = '01'.repeat(32);
  const derived = deriveListingMasterKeyHex(secret, 'listing-test-1');
  assert.equal(
    derived,
    '48129c61f88cb7881b66c780bc9b1536b61341d3faac15d3fe93114f40eaf86c',
  );

  // Deterministic repeatability.
  assert.equal(deriveListingMasterKeyHex(secret, 'listing-test-1'), derived);
  // Whitespace and casing are normalized before derivation.
  assert.equal(deriveListingMasterKeyHex(`  ${secret.toUpperCase()}  `, 'listing-test-1'), derived);

  // Different listing IDs must yield distinct keys.
  const other = deriveListingMasterKeyHex(secret, 'listing-test-2');
  assert.notEqual(other, derived);
  assert.match(other, /^[0-9a-f]{64}$/);

  // Different creator secrets must yield distinct keys for the same listing.
  const otherSecret = deriveListingMasterKeyHex('02'.repeat(32), 'listing-test-1');
  assert.notEqual(otherSecret, derived);

  // The commitment used by listings is SHA256(K_master).
  assert.equal(
    sha256Hex(Buffer.from(derived, 'hex')),
    createHash('sha256').update(Buffer.from(derived, 'hex')).digest('hex'),
  );
});

test('deriveListingMasterKeyHex rejects malformed secrets and empty listing IDs', () => {
  assert.throws(() => deriveListingMasterKeyHex('', 'listing-test-1'), /Invalid creatorSecretKeyHex/);
  assert.throws(() => deriveListingMasterKeyHex('abc', 'listing-test-1'), /Invalid creatorSecretKeyHex/);
  assert.throws(
    () => deriveListingMasterKeyHex('zz'.repeat(32), 'listing-test-1'),
    /Invalid creatorSecretKeyHex/,
  );
  assert.throws(() => deriveListingMasterKeyHex('01'.repeat(32), '   '), /listingId is required/);
});
