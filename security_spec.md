# Security Specification — Balap Karung Surfers Nusantara

## 1. Data Invariants
1. Every multiplayer room (`/rooms/{roomCode}`) must have a valid 6-character invite code (`^[A-HJ-NP-Z2-9]{6}$`), `maxPlayers == 2`, a valid `hostPlayerId`, and server timestamps (`createdAt == request.time`, `updatedAt == request.time`).
2. Host creation of `/rooms/{roomCode}` and `/rooms/{roomCode}/players/{hostPlayerId}` must execute atomically in one batch (`getAfter` verifies parent `hostPlayerId`).
3. A guest may join `/rooms/{roomCode}` ONLY if `guestPlayerId == ""` (no second guest exists yet), `status == 'waiting'`, `maxPlayers == 2`, and the guest atomically updates `/rooms/{roomCode}` (`guestPlayerId`, `status: 'ready'`, `updatedAt`) while creating `/rooms/{roomCode}/players/{guestPlayerId}` in the same batch.
4. Once `status == 'closed'`, the room is terminally locked: no subsequent updates are allowed.
5. A player document in `/rooms/{roomCode}/players/{playerId}` requires its parent `/rooms/{roomCode}` to exist (`exists()`), can be created only when atomically referenced as `hostPlayerId` or `guestPlayerId`, and can be updated only with strict schema validation while preserving immutable `id`, `role`, `slotIndex`, and `createdAt`.
6. No PII (`email`, `phone`, `address`) or login credentials are stored in `/rooms` or `/players`, and `/rooms` disallows blanket `list` queries (`allow list: if false`).

## 2. Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Invalid Room Code Create**: Creating `/rooms/ABC` or `/rooms/12345!` (fails `isValidRoomCode`).
2. **Pre-populated Guest on Create**: Creating `/rooms/K7M4P2` with `guestPlayerId != ""` or `status != 'waiting'`.
3. **3rd Player Capacity Bypass**: Updating `/rooms/K7M4P2` to overwrite `guestPlayerId` when `guestPlayerId != ""` or setting `maxPlayers: 3`.
4. **Shadow Ghost Field Injection**: Injecting `isAdmin: true` or `extraField: "hack"` on `/rooms/K7M4P2` create/update.
5. **Client-Spoofed Timestamp**: Client sending a past `createdAt` or `updatedAt != request.time`.
6. **Orphan Player Creation**: Creating `/rooms/K7M4P2/players/p-evil` without matching atomic `/rooms/K7M4P2` parent slot reference.
7. **State Shortcutting**: Jumping directly from `status: 'waiting'` to `status: 'playing'` before a 2nd player joins.
8. **Terminal State Resurrection**: Attempting to update `status: 'ready'` after `/rooms/K7M4P2` reached `status: 'closed'`.
9. **Blanket Room List Scraping**: Executing `getDocs(collection(db, 'rooms'))`.
10. **Oversized Resource Poisoning**: Injecting a 10KB string into `character.fullName` (`> 48` chars) or invalid document ID `../../../bad`.
