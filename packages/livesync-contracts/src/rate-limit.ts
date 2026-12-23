/** Rate-limit identity for a client. IPv6 clients usually control a whole /64. */
export function clientRateLimitKey(request: Request): string {
  const address = request.headers.get('cf-connecting-ip')?.trim().toLowerCase();
  if (!address) return 'unknown';
  if (!address.includes(':')) return address;
  const [head, tail] = address.split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const trailing = tail ? tail.split(':') : [];
    while (groups.length + trailing.length < 8) groups.push('0');
    groups.push(...trailing);
  }
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
