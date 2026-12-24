/** SSH entries picked by hand in the plugin's settings: Mac → machine → entry of that Mac's SSH configuration. Empty: automatic. */
export type Choices = Record<string, Record<string, string>>;

/** The same names the Finder handler accepts; never an SSH option. */
export const ALIAS = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const plain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Null when the text is not this setting; an empty text is "automatic everywhere". */
export function parseChoices(text: string | null | undefined): Choices | null {
  if (!text?.trim()) return {};
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!plain(value)) return null;
  for (const machines of Object.values(value))
    if (!plain(machines) || !Object.values(machines).every(alias => typeof alias === 'string' && ALIAS.test(alias))) return null;
  return value as Choices;
}

export function withChoice(choices: Choices, mac: string, machine: string, alias: string | null): string {
  const { [machine]: _, ...others } = choices[mac] ?? {};
  const machines = alias ? { ...others, [machine]: alias } : others;
  const { [mac]: __, ...macs } = choices;
  const next = Object.keys(machines).length ? { ...macs, [mac]: machines } : macs;
  return Object.keys(next).length ? JSON.stringify(next, null, 2) : '';
}
