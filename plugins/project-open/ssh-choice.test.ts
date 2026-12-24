import { expect, it } from 'vitest';
import { parseChoices, withChoice } from './ssh-choice';

it('reads the setting and refuses anything that is not a map of entry names', () => {
  expect(parseChoices('')).toEqual({});
  expect(parseChoices(undefined)).toEqual({});
  expect(parseChoices('{"mac":{"srv":"work-1"}}')).toEqual({ mac: { srv: 'work-1' } });
  for (const bad of ['{', '[]', '"a"', '{"mac":"srv"}', '{"mac":{"srv":1}}', '{"mac":{"srv":"-oProxyCommand=x"}}', '{"mac":{"srv":"a b"}}'])
    expect(parseChoices(bad)).toBeNull();
});

it('changes one machine of one Mac; automatic leaves nothing behind', () => {
  const both = { mac: { srv: 'a', other: 'b' }, second: { srv: 'c' } };
  expect(parseChoices(withChoice(both, 'mac', 'srv', 'z'))).toEqual({ mac: { srv: 'z', other: 'b' }, second: { srv: 'c' } });
  expect(parseChoices(withChoice(both, 'second', 'srv', null))).toEqual({ mac: { srv: 'a', other: 'b' } });
  expect(withChoice({ mac: { srv: 'a' } }, 'mac', 'srv', null)).toBe('');
});
