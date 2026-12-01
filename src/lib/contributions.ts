type ContributionAmount = {
  amount: number;
  status: 'PENDING' | 'VERIFIED' | 'REJECTED';
};

export function weeklyContributionAllocation(
  amount: number,
  previouslySubmitted = 0,
  previouslyAllocatedSavings = 0,
): {
  rotationAmount: number;
  savingsAmount: number;
} {
  if (
    !Number.isFinite(amount) || amount < 0
    || !Number.isFinite(previouslySubmitted) || previouslySubmitted < 0
    || !Number.isFinite(previouslyAllocatedSavings) || previouslyAllocatedSavings < 0
  ) {
    throw new Error('Contribution and previous allocation amounts must be non-negative numbers.');
  }
  const savingsAmount = Math.round(((previouslySubmitted + amount) / 6 + Number.EPSILON) * 100) / 100
    - previouslyAllocatedSavings;
  if (savingsAmount < 0 || savingsAmount > amount) {
    throw new Error('Previous contribution allocations are inconsistent.');
  }
  return {
    rotationAmount: Math.round((amount - savingsAmount) * 100) / 100,
    savingsAmount: Math.round(savingsAmount * 100) / 100,
  };
}

export function rotationPayoutAmount(memberCount: number): number {
  if (!Number.isInteger(memberCount) || memberCount < 1) {
    throw new Error('A rotation payout requires at least one member.');
  }
  return memberCount * 1000;
}

export function sumVerifiedContributionAmount(
  contributions: readonly ContributionAmount[],
): number {
  return contributions.reduce(
    (total, contribution) => contribution.status === 'VERIFIED'
      ? total + contribution.amount
      : total,
    0,
  );
}
