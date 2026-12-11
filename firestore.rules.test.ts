/**
 * Phase 0 Security Test Runner Spec for Firestore Rules.
 * Covers the adversarial payloads defined in security_spec.md.
 */
import assert from 'node:assert/strict';

export interface AdversarialCase {
  id: number;
  name: string;
  targetPath: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  expected: 'PERMISSION_DENIED';
  payload?: Record<string, unknown>;
}

export const ADVERSARIAL_CASES: AdversarialCase[] = [
  {
    id: 1,
    name: 'Invalid Room Code Create',
    targetPath: '/rooms/BAD1',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    payload: { code: 'BAD1', maxPlayers: 2 },
  },
  {
    id: 2,
    name: 'Pre-populated Guest on Create',
    targetPath: '/rooms/K7M4P2',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    payload: { code: 'K7M4P2', guestPlayerId: 'p-sneaky', status: 'ready' },
  },
  {
    id: 3,
    name: '3rd Player Capacity Bypass',
    targetPath: '/rooms/K7M4P2',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    payload: { guestPlayerId: 'p-third', maxPlayers: 3 },
  },
  {
    id: 4,
    name: 'Shadow Ghost Field Injection',
    targetPath: '/rooms/K7M4P2',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    payload: { isAdmin: true, status: 'ready' },
  },
  {
    id: 5,
    name: 'Client-Spoofed Timestamp',
    targetPath: '/rooms/K7M4P2',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    payload: { createdAt: '2020-01-01T00:00:00Z' },
  },
  {
    id: 6,
    name: 'Orphan Player Creation',
    targetPath: '/rooms/K7M4P2/players/p-evil',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    payload: { id: 'p-evil', role: 'guest' },
  },
  {
    id: 7,
    name: 'State Shortcutting',
    targetPath: '/rooms/K7M4P2',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    payload: { status: 'playing' },
  },
  {
    id: 8,
    name: 'Terminal State Resurrection',
    targetPath: '/rooms/K7M4P2',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    payload: { status: 'ready' },
  },
  {
    id: 9,
    name: 'Blanket Room List Scraping',
    targetPath: '/rooms',
    operation: 'list',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 10,
    name: 'Oversized Resource Poisoning',
    targetPath: '/rooms/K7M4P2/players/../../../bad',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    payload: { fullName: 'X'.repeat(5000) },
  },
];

assert.equal(ADVERSARIAL_CASES.length, 10);
