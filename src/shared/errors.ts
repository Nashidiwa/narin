export type NarinErrorOptions = {
  readonly code?: string;
  readonly cause?: unknown;
  readonly details?: Record<string, unknown>;
};

/**
 * Base typed error hierarchy for all narin subsystems.
 */
export class NarinError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = options.code ?? "NARIN_ERROR";
    this.details = options.details;
  }
}

export class ValidationError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "VALIDATION_ERROR" });
  }
}

export class StorageError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "STORAGE_ERROR" });
  }
}

export class SqliteBusyError extends StorageError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "SQLITE_BUSY" });
  }
}

export class EvidenceError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "EVIDENCE_ERROR" });
  }
}

export class DiskSpaceError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "DISK_SPACE_ERROR" });
  }
}

export class PathTraversalError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "PATH_TRAVERSAL_ERROR" });
  }
}

export class SecurityError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "SECURITY_ERROR" });
  }
}

export class BudgetExceededError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "BUDGET_EXCEEDED" });
  }
}

export class LoopBreakerError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "LOOP_BREAKER_TRIPPED" });
  }
}

export class GuardrailError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "GUARDRAIL_ERROR" });
  }
}

export class VetoError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "VETO_BLOCKING" });
  }
}

export class ConfigError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "CONFIG_ERROR" });
  }
}

export class RateLimitError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "RATE_LIMIT_EXCEEDED" });
  }
}

export class ApprovalError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "APPROVAL_ERROR" });
  }
}

export class IdempotencyError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "IDEMPOTENCY_ERROR" });
  }
}

export class StagingError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "STAGING_ERROR" });
  }
}

export class VerificationError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "VERIFICATION_ERROR" });
  }
}

export class PrivacyPolicyError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "PRIVACY_POLICY_ERROR" });
  }
}

export class ConflictError extends NarinError {
  constructor(message: string, options: NarinErrorOptions = {}) {
    super(message, { ...options, code: options.code ?? "CONFLICT_ERROR" });
  }
}

export function isNarinError(err: unknown): err is NarinError {
  return err instanceof NarinError;
}
