import { describe, expect, it } from 'vitest';
import { resolveKaspaPublishPath, type KaspaPublishPathInput } from './kaspaPublishPath';

type PublishPath = ReturnType<typeof resolveKaspaPublishPath>;

interface Case extends KaspaPublishPathInput {
  label: string;
  expected: PublishPath;
}

const cases: Case[] = [
  // New normal (`kaspaAnchorBinding: true`): every create uses the content-bound A′ flow.
  {
    label: 'new normal fee sampled',
    policy: 'fee',
    kaspaAnchorBinding: true,
    kaspaSyntheticAnchors: false,
    randomSampling: true,
    expected: 'a-prime',
  },
  {
    label: 'new normal fee unsampled',
    policy: 'fee',
    kaspaAnchorBinding: true,
    kaspaSyntheticAnchors: false,
    randomSampling: false,
    expected: 'a-prime',
  },
  {
    label: 'new normal free sampled',
    policy: 'free',
    kaspaAnchorBinding: true,
    kaspaSyntheticAnchors: false,
    randomSampling: true,
    expected: 'a-prime',
  },
  {
    label: 'new normal free unsampled',
    policy: 'free',
    kaspaAnchorBinding: true,
    kaspaSyntheticAnchors: false,
    randomSampling: false,
    expected: 'a-prime',
  },
  {
    label: 'new normal without synthetic flag',
    policy: 'fee',
    kaspaAnchorBinding: true,
    kaspaSyntheticAnchors: undefined,
    randomSampling: false,
    expected: 'a-prime',
  },

  // Synthetic dev override wins over binding so `dev:kaspa:indexer` stays frictionless.
  {
    label: 'synthetic free sampled',
    policy: 'free',
    kaspaAnchorBinding: true,
    kaspaSyntheticAnchors: true,
    randomSampling: true,
    expected: 'synthetic',
  },
  {
    label: 'synthetic free unsampled',
    policy: 'free',
    kaspaAnchorBinding: true,
    kaspaSyntheticAnchors: true,
    randomSampling: false,
    expected: 'synthetic',
  },
  {
    label: 'synthetic fee sampled',
    policy: 'fee',
    kaspaAnchorBinding: true,
    kaspaSyntheticAnchors: true,
    randomSampling: true,
    expected: 'a-prime',
  },
  {
    label: 'synthetic fee unsampled',
    policy: 'fee',
    kaspaAnchorBinding: true,
    kaspaSyntheticAnchors: true,
    randomSampling: false,
    expected: 'legacy',
  },

  // Old indexer / flags absent: legacy behavior exactly.
  {
    label: 'legacy fee sampled',
    policy: 'fee',
    kaspaAnchorBinding: undefined,
    kaspaSyntheticAnchors: undefined,
    randomSampling: true,
    expected: 'a-prime',
  },
  {
    label: 'legacy fee unsampled',
    policy: 'fee',
    kaspaAnchorBinding: undefined,
    kaspaSyntheticAnchors: undefined,
    randomSampling: false,
    expected: 'legacy',
  },
  {
    label: 'legacy free sampled',
    policy: 'free',
    kaspaAnchorBinding: undefined,
    kaspaSyntheticAnchors: undefined,
    randomSampling: true,
    expected: 'legacy',
  },
  {
    label: 'legacy free unsampled',
    policy: 'free',
    kaspaAnchorBinding: undefined,
    kaspaSyntheticAnchors: undefined,
    randomSampling: false,
    expected: 'legacy',
  },

  // Unbound-samples dev override (`kaspaAnchorBinding: false`): same as legacy.
  {
    label: 'unbound fee sampled',
    policy: 'fee',
    kaspaAnchorBinding: false,
    kaspaSyntheticAnchors: false,
    randomSampling: true,
    expected: 'a-prime',
  },
  {
    label: 'unbound fee unsampled',
    policy: 'fee',
    kaspaAnchorBinding: false,
    kaspaSyntheticAnchors: false,
    randomSampling: false,
    expected: 'legacy',
  },
  {
    label: 'unbound free',
    policy: 'free',
    kaspaAnchorBinding: false,
    kaspaSyntheticAnchors: false,
    randomSampling: false,
    expected: 'legacy',
  },
];

describe('resolveKaspaPublishPath', () => {
  it.each(cases)('$label', ({ expected, label: _label, ...input }) => {
    expect(resolveKaspaPublishPath(input)).toBe(expected);
  });
});
