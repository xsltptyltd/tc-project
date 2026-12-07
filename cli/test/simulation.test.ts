// What the simulations share (cli/src/simulation.ts): their options, and the inbox.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { simulationOptions } from '../src/simulation';

afterEach(() => vi.restoreAllMocks());

describe('what a simulation is run with', () => {
  it('takes a seed, and --replace', () => {
    expect(simulationOptions('simulate-x', {}, ['--seed', '7'])).toEqual({ seed: 7, replace: false });
    expect(simulationOptions('simulate-x', {}, ['--replace', '--seed', '42'])).toEqual({ seed: 42, replace: true });
  });

  it('makes up a seed when given none, to be printed', () => {
    const { seed } = simulationOptions('simulate-x', {}, []);
    expect(Number.isInteger(seed) && seed >= 0).toBe(true);
  });

  it('takes no seed for a story that has none', () => {
    expect(simulationOptions('simulate-x', { seeded: false }, ['--replace']).replace).toBe(true);
  });

  it.each([
    ['an unknown option', {}, ['--fast']],
    ['a seed that is not a whole number', {}, ['--seed', 'x']],
    ['a seed for a story that has none', { seeded: false }, ['--seed', '7']],
  ])('refuses %s, saying how it is used', (_label, how, args) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => simulationOptions('simulate-x', how, args)).toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(error.mock.calls.flat().join('\n')).toMatch(/usage: npm run simulate-x|--seed takes a whole number/);
  });
});
