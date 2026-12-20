export interface OnboardingAuthStatus {
  bootstrap_required?: boolean | null;
  auth_required?: boolean | null;
}

export interface OnboardingStats {
  counts?: {
    observations?: { total?: number | null; archived?: number | null } | null;
    notes?: { total?: number | null } | null;
    trajectories?: { total?: number | null; archived?: number | null } | null;
    sessions?: { total?: number | null } | null;
  } | null;
  sessions?: { total?: number | null } | null;
}

export type OnboardingStatus = 'unknown' | 'dismissed' | 'populated' | 'fresh';

export interface OnboardingState {
  status: OnboardingStatus;
  visible: boolean;
  fresh: boolean;
  totalRecords: number;
  steps: {
    apiKey: { done: boolean; showClaimCta: boolean };
    firstMemory: { done: boolean };
    testSearch: { optional: true };
  };
}

/**
 * Single pure helper shared between server tests and the dashboard client script
 * (serialized via `.toString()` into `src/dashboard/clientScript.ts`).
 * Keep the body strictly self-contained with zero external closures or imports.
 */
export function computeOnboardingState(
  authStatus: OnboardingAuthStatus | null | undefined,
  stats: OnboardingStats | null | undefined,
  dismissed: boolean
): OnboardingState {
  const bootstrapRequired = Boolean(authStatus && authStatus.bootstrap_required);
  const authRequired = !(authStatus && authStatus.auth_required === false);
  const showClaimCta = bootstrapRequired && !authRequired;

  const baseSteps = {
    apiKey: { done: !bootstrapRequired, showClaimCta },
    firstMemory: { done: false },
    testSearch: { optional: true as const },
  };

  if (!stats || typeof stats !== 'object' || !stats.counts || typeof stats.counts !== 'object') {
    return {
      status: 'unknown',
      visible: false,
      fresh: false,
      totalRecords: 0,
      steps: baseSteps,
    };
  }

  const readCount = (value: unknown): number | null => {
    if (value === undefined || value === null) return 0;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    return value;
  };

  const counts = stats.counts;
  const obsTotal = readCount(counts.observations && counts.observations.total);
  const obsArchived = readCount(counts.observations && counts.observations.archived);
  const notesTotal = readCount(counts.notes && counts.notes.total);
  const trajTotal = readCount(counts.trajectories && counts.trajectories.total);
  const trajArchived = readCount(counts.trajectories && counts.trajectories.archived);
  const sessionsTotal = readCount(
    stats.sessions && stats.sessions.total !== undefined
      ? stats.sessions.total
      : counts.sessions && counts.sessions.total
  );

  if (
    obsTotal === null ||
    obsArchived === null ||
    notesTotal === null ||
    trajTotal === null ||
    trajArchived === null ||
    sessionsTotal === null
  ) {
    return {
      status: 'unknown',
      visible: false,
      fresh: false,
      totalRecords: 0,
      steps: baseSteps,
    };
  }

  const totalRecords =
    obsTotal + notesTotal + trajTotal + sessionsTotal + obsArchived + trajArchived;
  const fresh = totalRecords === 0;
  const steps = {
    apiKey: { done: !bootstrapRequired, showClaimCta },
    firstMemory: { done: !fresh },
    testSearch: { optional: true as const },
  };

  if (dismissed) {
    return {
      status: 'dismissed',
      visible: false,
      fresh,
      totalRecords,
      steps,
    };
  }

  if (!fresh) {
    return {
      status: 'populated',
      visible: false,
      fresh: false,
      totalRecords,
      steps,
    };
  }

  return {
    status: 'fresh',
    visible: true,
    fresh: true,
    totalRecords: 0,
    steps,
  };
}
