export interface DetectedTargetGroup {
  pattern: string;
  targets: string[];
  totalMatched: number;
}

const USERNAME_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

interface CandidateToken {
  username: string;
  key: string;
  sortValue: number;
  staticLength: number;
  isNumeric: boolean;
}

function buildNumericCandidates(username: string): CandidateToken[] {
  const matches = Array.from(username.matchAll(/\d+/g));
  if (matches.length === 0) return [];

  const results: CandidateToken[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (m.index === undefined) continue;
    const before = username.slice(0, m.index).toLowerCase();
    const after = username.slice(m.index + m[0].length).toLowerCase();
    const key = `${before}{#}${after}`;
    const numVal = Number.parseInt(m[0], 10);
    results.push({
      username,
      key,
      sortValue: Number.isFinite(numVal) ? numVal : 0,
      staticLength: before.length + after.length,
      isNumeric: true,
    });
  }

  // Also include multi-segment pattern when multiple numbers vary together (e.g. "a01b01".."a10b10")
  if (matches.length > 1) {
    const fullKey = username.toLowerCase().replace(/\d+/g, '{#}');
    const firstNum = Number.parseInt(matches[0][0], 10);
    results.push({
      username,
      key: fullKey,
      sortValue: Number.isFinite(firstNum) ? firstNum : 0,
      staticLength: fullKey.replace(/\{#\}/g, '').length,
      isNumeric: true,
    });
  }

  return results;
}

function buildSeparatorPrefixCandidate(username: string): CandidateToken | null {
  const lower = username.toLowerCase();
  const sepMatch = lower.match(/^(.+[._-])([^._-]+)$/);
  if (!sepMatch) return null;
  const prefix = sepMatch[1];
  if (prefix.length < 3) return null;
  return {
    username,
    key: `prefix:${prefix}*`,
    sortValue: 0,
    staticLength: prefix.length,
    isNumeric: false,
  };
}

/**
 * Auto-detects the strongest group of identical/patterned usernames (up to maxTargets=10),
 * supporting patterns such as:
 * - multi.01.multi .. multi.10.multi
 * - dewa.01 .. dewa.10
 * - akusakit.90.akusakit .. akusakit.99.akusakit
 * - troop1 .. troop10, prefix-01-suffix, etc.
 */
export function detectIdenticalTargetGroup(params: {
  roomUsernames: string[];
  excludedUsernames?: string[];
  maxTargets?: number;
}): DetectedTargetGroup | null {
  const maxTargets = Math.max(1, params.maxTargets ?? 10);
  const excludedSet = new Set(
    (params.excludedUsernames ?? [])
      .map((u) => u.trim().toLowerCase())
      .filter(Boolean)
  );

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const raw of params.roomUsernames) {
    const clean = raw.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (excludedSet.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    candidates.push(clean);
  }

  if (candidates.length < 2) return null;

  const groups = new Map<
    string,
    {
      key: string;
      isNumeric: boolean;
      staticLength: number;
      members: Array<{ username: string; sortValue: number; order: number }>;
    }
  >();

  candidates.forEach((username, order) => {
    const seenKeysForUser = new Set<string>();
    const tokens = buildNumericCandidates(username);
    const sepToken = buildSeparatorPrefixCandidate(username);
    if (sepToken) tokens.push(sepToken);

    for (const tok of tokens) {
      if (seenKeysForUser.has(tok.key)) continue;
      seenKeysForUser.add(tok.key);
      let group = groups.get(tok.key);
      if (!group) {
        group = {
          key: tok.key,
          isNumeric: tok.isNumeric,
          staticLength: tok.staticLength,
          members: [],
        };
        groups.set(tok.key, group);
      }
      group.members.push({ username: tok.username, sortValue: tok.sortValue, order });
    }
  });

  // Fallback for shared leading prefix >= 4 chars when no explicit separator/numeric pattern matched >= 2
  const validGroups = Array.from(groups.values()).filter((g) => g.members.length >= 2);
  if (validGroups.length === 0) {
    const prefixMap = new Map<string, Array<{ username: string; sortValue: number; order: number }>>();
    candidates.forEach((username, order) => {
      const lower = username.toLowerCase();
      if (lower.length < 5) return;
      const prefix = lower.slice(0, Math.min(6, lower.length - 1));
      const arr = prefixMap.get(prefix) ?? [];
      arr.push({ username, sortValue: 0, order });
      prefixMap.set(prefix, arr);
    });
    for (const [prefix, members] of prefixMap.entries()) {
      if (members.length >= 2) {
        validGroups.push({
          key: `${prefix}*`,
          isNumeric: false,
          staticLength: prefix.length,
          members,
        });
      }
    }
  }

  if (validGroups.length === 0) return null;

  validGroups.sort((a, b) => {
    // Prefer numeric patterned groups first
    if (a.isNumeric !== b.isNumeric) return a.isNumeric ? -1 : 1;
    // Prefer groups closer to or >= maxTargets (capped score so 10 beats 4, and exact 10/larger groups tie cleanly)
    const aCap = Math.min(a.members.length, maxTargets);
    const bCap = Math.min(b.members.length, maxTargets);
    if (bCap !== aCap) return bCap - aCap;
    // Prefer more specific static template (e.g. "multi.{#}.multi" beats "{#}")
    if (b.staticLength !== a.staticLength) return b.staticLength - a.staticLength;
    // Prefer larger overall match count
    if (b.members.length !== a.members.length) return b.members.length - a.members.length;
    return a.key.localeCompare(b.key);
  });

  const best = validGroups[0];
  const sortedMembers = [...best.members].sort((a, b) => {
    if (best.isNumeric && a.sortValue !== b.sortValue) {
      return a.sortValue - b.sortValue;
    }
    return USERNAME_COLLATOR.compare(a.username, b.username);
  });

  const selected = sortedMembers.slice(0, maxTargets).map((m) => m.username);
  return {
    pattern: best.key.replace(/^prefix:/, ''),
    targets: selected,
    totalMatched: best.members.length,
  };
}
