// OpenSSH Host and known_hosts use * and ?, with negation vetoing the block.
// Compare literal brackets and dots as-is, including [host]:port endpoints.
function glob(pattern, value) {
  let i = 0, j = 0, star = -1, retry = 0;
  while (j < value.length) {
    if (pattern[i] === '*') { star = i++; retry = j; }
    else if (pattern[i] === '?' || pattern[i] === value[j]) { i++; j++; }
    else if (star !== -1) { i = star + 1; j = ++retry; }
    else return false;
  }
  while (pattern[i] === '*') i++;
  return i === pattern.length;
}

export function matchesHost(patterns, host) {
  const value = host.toLowerCase();
  let found = false;
  for (const pattern of patterns) {
    const negative = pattern.startsWith('!');
    if (glob(pattern.slice(negative ? 1 : 0).toLowerCase(), value)) {
      if (negative) return false;
      found = true;
    }
  }
  return found;
}
