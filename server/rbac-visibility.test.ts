import { describe, it, expect } from 'vitest';
import {
  tierRank,
  readableVisibilities,
  readableVisibilitiesFor,
  visibilityGrantsRead,
  canReadTableAs,
  canWriteTableAs,
  canReadRowAs,
  canWriteRowAs,
  principalsOf,
  rowReachOf,
  inRowReach,
  type ShareCaller,
} from './rbac';
import { VISIBILITY_GRADES, type RowSharing, type ShareEntry } from '../shared/contracts/visibility';

/**
 * S2⁶ §4 — the object-graph visibility ladder. These assert the exact SQL IN()
 * list getVisibleObjects/canReadObject compose from a caller's Authentik groups.
 * ONE SOURCE OF TRUTH: readableVisibilitiesFor === readableVisibilities(tierRank).
 * The load-bearing invariants: 'shared' is ALWAYS present (strict superset of
 * today's flat filter), 'private' is NEVER present (never widened by a tier),
 * and no tier ever leaks a visibility above the caller's rank.
 */
describe('tierRank — groups → rank (lower = more privileged)', () => {
  it('maps each recognized tier group to its rank', () => {
    expect(tierRank(['nos-admins'])).toBe(1);
    expect(tierRank(['nos-providers'])).toBe(1);
    expect(tierRank(['nos-managers'])).toBe(2);
    expect(tierRank(['nos-users'])).toBe(3);
    expect(tierRank(['nos-guests'])).toBe(4);
  });

  it('defaults an empty / unrecognized group set to guest (least privilege)', () => {
    expect(tierRank([])).toBe(4);
    expect(tierRank(['some-random-group'])).toBe(4);
  });

  it('takes the MOST privileged rank when a caller holds several tier groups', () => {
    expect(tierRank(['nos-guests', 'nos-users', 'nos-managers'])).toBe(2);
    expect(tierRank(['nos-users', 'nos-admins'])).toBe(1);
  });
});

describe('readableVisibilities — rank → SQL IN() list', () => {
  it('manager (rank 2) reads every tier at or below it + shared', () => {
    expect(readableVisibilities(2)).toEqual(['tier-managers', 'tier-users', 'tier-guests', 'shared']);
  });

  it('user (rank 3) reads tier-users + below + shared, NOT tier-managers', () => {
    expect(readableVisibilities(3)).toEqual(['tier-users', 'tier-guests', 'shared']);
  });

  it('guest (rank 4) reads only tier-guests + shared', () => {
    expect(readableVisibilities(4)).toEqual(['tier-guests', 'shared']);
  });

  it('admin (rank 1) would read all tiers + shared (but seeAll bypasses this)', () => {
    expect(readableVisibilities(1)).toEqual(['tier-managers', 'tier-users', 'tier-guests', 'shared']);
  });

  it("NEVER includes 'private' at any rank", () => {
    for (const rank of [1, 2, 3, 4]) {
      expect(readableVisibilities(rank)).not.toContain('private');
    }
  });

  it("ALWAYS includes 'shared' at every rank (strict superset of the old filter)", () => {
    for (const rank of [1, 2, 3, 4]) {
      expect(readableVisibilities(rank)).toContain('shared');
    }
  });
});

describe('readableVisibilitiesFor — the composed helper db.ts calls', () => {
  it('equals readableVisibilities(tierRank(groups)) for every tier', () => {
    const cases: string[][] = [
      [],
      ['nos-guests'],
      ['nos-users'],
      ['nos-managers'],
      ['nos-admins'],
      ['nos-users', 'nos-managers'],
    ];
    for (const groups of cases) {
      expect(readableVisibilitiesFor(groups)).toEqual(readableVisibilities(tierRank(groups)));
    }
  });

  it('a nos-users caller can read a tier-users object, a nos-guests caller cannot', () => {
    expect(readableVisibilitiesFor(['nos-users'])).toContain('tier-users');
    expect(readableVisibilitiesFor(['nos-guests'])).not.toContain('tier-users');
  });
});

describe('visibilityGrantsRead — the row-level check semantics', () => {
  it('tier-users grants read to rank <= 3, denies rank 4', () => {
    expect(visibilityGrantsRead('tier-users', 3)).toBe(true);
    expect(visibilityGrantsRead('tier-users', 2)).toBe(true);
    expect(visibilityGrantsRead('tier-users', 4)).toBe(false);
  });

  it('private is never granted by a tier rank', () => {
    for (const rank of [1, 2, 3, 4]) expect(visibilityGrantsRead('private', rank)).toBe(false);
  });

  it('shared is granted to every rank; an unknown value is denied', () => {
    for (const rank of [1, 2, 3, 4]) expect(visibilityGrantsRead('shared', rank)).toBe(true);
    expect(visibilityGrantsRead('nonsense', 1)).toBe(false);
  });
});

describe('group grants — a caller matches through its Authentik groups', () => {
  const table = (sharedWith: ShareEntry[]) => ({ ownerId: 'alice', visibility: 'private', sharedWith });
  const carol: ShareCaller = { principal: 'user:carol', id: 'carol', isAdmin: false, groups: ['nos-managers'] };

  it('a group grant opens reads for a member', () => {
    expect(canReadTableAs(table([{ principal: 'group:nos-managers', access: 'read' }]), carol)).toBe(true);
    expect(canWriteTableAs(table([{ principal: 'group:nos-managers', access: 'read' }]), carol)).toBe(false);
  });

  it('the strongest matching grant wins (user read + group write = write)', () => {
    const t = table([
      { principal: 'user:carol', access: 'read' },
      { principal: 'group:nos-managers', access: 'write' },
    ]);
    expect(canWriteTableAs(t, carol)).toBe(true);
    expect(canWriteRowAs(t, undefined, carol)).toBe(true);
  });

  it('a row-level group grant reaches the row', () => {
    const sharing = { sharedWith: [{ principal: 'group:nos-managers' as const, access: 'read' as const }] };
    expect(canReadRowAs(table([]), sharing, carol)).toBe(true);
  });

  it('a non-member, and an agent caller, never match a group grant', () => {
    const t = table([{ principal: 'group:nos-managers', access: 'write' }]);
    const dave: ShareCaller = { principal: 'user:dave', id: 'dave', isAdmin: false, groups: ['nos-users'] };
    const agent: ShareCaller = { principal: 'agent:seeder', id: 'nos-agent', isAdmin: false, groups: [] };
    expect(canReadTableAs(t, dave)).toBe(false);
    expect(canReadTableAs(t, agent)).toBe(false);
    expect(principalsOf(agent)).toEqual(['agent:seeder']);
  });

  it('a header group outside the slug law never becomes a principal', () => {
    // it would reach a LIKE pattern in tables.ts; '%' there is a wildcard
    expect(principalsOf({ ...carol, groups: ['nos-managers', '%', 'Bad Group'] })).toEqual([
      'user:carol',
      'group:nos-managers',
    ]);
  });
});

describe('rowReachOf — the store-side page filter is canReadRowAs, never wider', () => {
  it('agrees with canReadRowAs for every table grade × row sharing × caller', () => {
    const callers: ShareCaller[] = [[], ['nos-guests'], ['nos-users'], ['nos-managers']].map((groups) => ({
      principal: 'user:bob',
      id: 'bob',
      isAdmin: false,
      groups,
    }));
    const sharings: Array<RowSharing | undefined> = [
      undefined,
      { owner: 'user:bob' },
      { sharedWith: [{ principal: 'group:nos-users', access: 'read' }] },
      ...VISIBILITY_GRADES.map((visibility) => ({ visibility })),
    ];
    for (const visibility of VISIBILITY_GRADES)
      for (const c of callers)
        for (const sh of sharings) {
          const t = { ownerId: 'alice', visibility };
          const r = rowReachOf(t, c);
          expect(r ? inRowReach(r, sh) : true, `${visibility} ${c.groups} ${JSON.stringify(sh)}`).toBe(canReadRowAs(t, sh, c));
        }
  });
});
