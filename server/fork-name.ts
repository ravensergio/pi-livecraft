/** "X" → "X - Forked"; "X - Forked" → "X - Forked2"; "X - Forked3" → "X - Forked4". */
export function nextForkName(name: string): string {
  const suffixed = / - Forked(?:\d+)?$/.test(name)
  const numbered = name.match(/ - Forked(\d+)$/)
  const base = suffixed ? name.replace(/ - Forked(?:\d+)?$/, '') : name
  const suffix = suffixed
    ? ` - Forked${numbered ? Number(numbered[1]) + 1 : 2}`
    : ' - Forked'
  return `${base.slice(0, 120 - suffix.length)}${suffix}`
}
