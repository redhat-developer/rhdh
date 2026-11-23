import {
  addPreloadGates,
  getPreloadContributions,
  resetPreloadContributionsForTest,
  setPreloadContributionDiagnostics,
  setPreloadContributionTimeout,
} from './contributions';

describe('preload contributions', () => {
  beforeEach(() => {
    resetPreloadContributionsForTest();
  });

  it('drops gates past the deadline and reports them through the sink', async () => {
    const events: unknown[] = [];
    setPreloadContributionTimeout(20);
    setPreloadContributionDiagnostics(event => events.push(event));
    addPreloadGates({
      category: 'never-settles',
      urls: new Promise<string[]>(() => {}),
    });
    addPreloadGates({ category: 'settles', urls: ['/ok'] });

    const data = await getPreloadContributions();
    expect(data.gates.map(gate => gate.category)).toEqual(['settles']);
    expect(events).toEqual([
      {
        type: 'contribution-gates-dropped',
        droppedCategories: ['never-settles'],
        timeoutMs: 20,
      },
    ]);
  });

  it('reports nothing when every gate settles in time', async () => {
    const events: unknown[] = [];
    setPreloadContributionDiagnostics(event => events.push(event));
    addPreloadGates({ category: 'settles', urls: Promise.resolve(['/ok']) });

    const data = await getPreloadContributions();
    expect(data.gates.map(gate => gate.category)).toEqual(['settles']);
    expect(events).toEqual([]);
  });

  it('ignores an undefined timeout override and resets with the registry', async () => {
    setPreloadContributionTimeout(1);
    resetPreloadContributionsForTest();
    addPreloadGates({
      category: 'slow',
      // Settles after 50 ms: past the 1 ms override, inside the reset
      // default of 10 s.
      urls: new Promise<string[]>(resolve =>
        setTimeout(() => resolve(['/late']), 50),
      ),
    });

    const data = await getPreloadContributions();
    expect(data.gates.map(gate => gate.category)).toEqual(['slow']);
    setPreloadContributionTimeout(undefined);
    const again = await getPreloadContributions();
    expect(again.gates.map(gate => gate.category)).toEqual(['slow']);
  });
});
