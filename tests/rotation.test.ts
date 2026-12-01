import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { rotationPayoutAmount, weeklyContributionAllocation } from '../src/lib/contributions.ts';

test('allocates the weekly payment to rotation and savings in the agreed ratio', () => {
  assert.deepEqual(weeklyContributionAllocation(1200), {
    rotationAmount: 1000,
    savingsAmount: 200,
  });
  assert.deepEqual(weeklyContributionAllocation(600), {
    rotationAmount: 500,
    savingsAmount: 100,
  });
  assert.deepEqual(weeklyContributionAllocation(1), {
    rotationAmount: 0.83,
    savingsAmount: 0.17,
  });

  const firstPartial = weeklyContributionAllocation(0.01);
  const secondPartial = weeklyContributionAllocation(0.01, 0.01, firstPartial.savingsAmount);
  const thirdPartial = weeklyContributionAllocation(0.01, 0.02, firstPartial.savingsAmount + secondPartial.savingsAmount);
  assert.deepEqual([firstPartial, secondPartial, thirdPartial], [
    { rotationAmount: 0.01, savingsAmount: 0 },
    { rotationAmount: 0.01, savingsAmount: 0 },
    { rotationAmount: 0, savingsAmount: 0.01 },
  ]);
});

test('calculates the payout from every circle member, including the recipient', () => {
  assert.equal(rotationPayoutAmount(5), 5000);
  assert.throws(() => rotationPayoutAmount(0), /at least one member/);
});
