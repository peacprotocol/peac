/**
 * Receipt issuance
 * Validates input, generates UUIDv7 rid, and signs with Ed25519
 */

import { uuidv7 } from 'uuidv7';
import { sign, CryptoError } from '@peac/crypto';
import { defaultCodec } from './_internal/record-core/codec/jws-jwt.js';
import { runBoundedValidatorShadow } from './_internal/record-core/bounded-validator.js';
import { runBoundedValidationGate } from './_internal/record-core/validation-gate.js';
import { isShadowEnabled, scheduleShadow, type ShadowEnableOptions } from './_internal/shadow.js';
import { readLegacyPathFlag, type LegacyPathOptions } from './_internal/legacy-path.js';
import {
  realObservationForIssue,
  shadowObservationFromBoundedAcceptedOnly,
  type ShadowObservation,
} from './_internal/shadow-observe.js';
import type { JsonValue, EvidencePillar, PolicyBlock, RepresentationFields } from '@peac/kernel';
import { ZodError } from 'zod';
import {
  PEACReceiptClaims,
  ReceiptClaims,
  SubjectProfileSnapshot,
  validateSubjectSnapshot,
  createEvidenceNotJsonError,
  createConstraintViolationError,
  createWorkflowContextInvalidError,
  createWorkflowDagInvalidError,
  validateKernelConstraints,
  type PEACError,
  type PurposeToken,
  type CanonicalPurpose,
  type PurposeReason,
  isValidPurposeToken,
  isCanonicalPurpose,
  isValidPurposeReason,
  // Workflow correlation (v0.10.2+)
  type WorkflowContext,
  isValidWorkflowContext,
  hasValidDagSemantics,
  WORKFLOW_EXTENSION_KEY,
  // Wire 0.2 (v0.12.0-preview.1)
  isCanonicalIss,
  Wire02ClaimsSchema,
  type Wire02Claims,
  type ActorBinding,
} from '@peac/schema';
import { hashReceipt, fireTelemetryHook, type TelemetryHook } from './telemetry.js';

/**
 * Wire 0.1 record options (frozen legacy).
 *
 * @deprecated Use {@link IssueWire02Options} (or the {@link IssueOptions} alias)
 * for current stable issuance.
 */
export interface IssueWire01Options {
  /** Issuer URL (https://) */
  iss: string;

  /** Audience / resource URL (https://) */
  aud: string;

  /** Amount in smallest currency unit */
  amt: number;

  /** ISO 4217 currency code (uppercase) */
  cur: string;

  /** Payment rail identifier */
  rail: string;

  /** Rail-specific payment reference */
  reference: string;

  /** Asset transferred (e.g., "USD", "USDC", "BTC") - defaults to currency if not provided */
  asset?: string;

  /** Environment ("live" or "test") - defaults to "test" */
  env?: 'live' | 'test';

  /** Network/rail identifier (optional, SHOULD for crypto) */
  network?: string;

  /** Facilitator reference (optional) */
  facilitator_ref?: string;

  /** Rail-specific evidence (JSON-safe) - defaults to empty object if not provided */
  evidence?: JsonValue;

  /** Idempotency key (optional) */
  idempotency_key?: string;

  /** Rail-specific metadata (optional) */
  metadata?: Record<string, unknown>;

  /** Subject URI (optional) */
  subject?: string;

  /** Extensions (optional) */
  ext?: PEACReceiptClaims['ext'];

  /** Expiry timestamp (Unix seconds, optional) */
  exp?: number;

  /** Subject profile snapshot for envelope (v0.9.17+, optional) */
  subject_snapshot?: SubjectProfileSnapshot;

  /**
   * Purposes declared by the requesting agent (v0.9.24+, optional)
   *
   * From PEAC-Purpose request header. Accepts single token or array.
   * Unknown tokens are preserved for forward compatibility.
   */
  purpose?: PurposeToken | PurposeToken[];

  /**
   * Single purpose enforced by policy (v0.9.24+, optional)
   *
   * MUST be one of declared purposes OR a more restrictive downgrade.
   * Only canonical purposes have enforcement semantics.
   */
  purpose_enforced?: CanonicalPurpose;

  /**
   * Reason for enforcement decision (v0.9.24+, optional)
   *
   * The audit spine - explains WHY purpose was enforced as it was.
   */
  purpose_reason?: PurposeReason;

  /**
   * Workflow correlation context (v0.10.2+, optional)
   *
   * Links this receipt into a multi-step workflow DAG.
   * Added to ext['org.peacprotocol/workflow'].
   */
  workflow_context?: WorkflowContext;

  /** Ed25519 private key (32 bytes) */
  privateKey: Uint8Array;

  /** Key ID; non-empty, well-formed Unicode, at most 256 UTF-8 bytes */
  kid: string;

  /** Telemetry hook (optional, fire-and-forget) */
  telemetry?: TelemetryHook;
}

/**
 * Result of issuing a receipt
 */
export interface IssueResult {
  /** JWS compact serialization */
  jws: string;

  /** Validated subject snapshot (if provided) */
  subject_snapshot?: SubjectProfileSnapshot;
}

/**
 * Error thrown during receipt issuance
 *
 * Wraps a structured PEACError for programmatic handling.
 */
export class IssueError extends Error {
  /** Structured error details */
  readonly peacError: PEACError;

  constructor(peacError: PEACError) {
    const details = peacError.details as { message?: string } | undefined;
    super(details?.message ?? peacError.code);
    this.name = 'IssueError';
    this.peacError = peacError;
  }
}

/**
 * Protocol code for a crypto signing failure at the issuance boundary.
 *
 * The signer enforces the I-JSON gate (RFC 7493) and the kid rule on the exact bytes it signs, so a
 * claim value that passed schema validation but is not I-JSON, an out-of-range number, or an invalid
 * kid is rejected there rather than emitted. These are the crypto codes reachable when serializing a
 * well-formed claims object, mapped to the same protocol code the verifier reports for the identical
 * raw bytes, so issuance and verification classify the failure the same way. A well-formed claims
 * object cannot produce duplicate member names, but the mapping is complete for robustness. Any other
 * crypto code (for example an invalid key length) falls back to the generic validation code; the
 * original CryptoError is always retained as the cause.
 */
const CRYPTO_ISSUANCE_CODE_MAP: Record<string, string> = {
  CRYPTO_JWS_MISSING_KID: 'E_JWS_MISSING_KID',
  CRYPTO_IJSON_INVALID_STRING: 'E_IJSON_INVALID_STRING',
  CRYPTO_IJSON_NUMBER_OUT_OF_RANGE: 'E_IJSON_NUMBER_OUT_OF_RANGE',
  CRYPTO_IJSON_DUPLICATE_MEMBER_NAME: 'E_IJSON_DUPLICATE_MEMBER_NAME',
};

function issueErrorFromCryptoError(err: CryptoError): IssueError {
  const code = CRYPTO_ISSUANCE_CODE_MAP[err.code] ?? 'E_INVALID_FORMAT';
  const issueError = new IssueError({
    code,
    category: 'validation',
    severity: 'error',
    retryable: false,
    http_status: 400,
    details: { message: err.message },
  } as PEACError);
  // Retain the exact crypto classification for diagnostics without widening the public code surface.
  (issueError as { cause?: unknown }).cause = err;
  return issueError;
}

/**
 * Issues a legacy Wire 0.1 receipt.
 *
 * @deprecated Use {@link issue} for current stable issuance. Wire 0.1
 * issuance is retained for backward compatibility but discouraged for new
 * applications.
 *
 * @param options - Wire 0.1 record options
 * @returns Issue result with JWS and optional subject_snapshot
 * @throws IssueError if evidence contains non-JSON-safe values
 */
export async function issueWire01(options: IssueWire01Options): Promise<IssueResult> {
  // Validate URLs
  if (!options.iss.startsWith('https://')) {
    throw new Error('Issuer URL must start with https://');
  }
  if (!options.aud.startsWith('https://')) {
    throw new Error('Audience URL must start with https://');
  }
  if (options.subject && !options.subject.startsWith('https://')) {
    throw new Error('Subject URI must start with https://');
  }

  // Validate currency code
  if (!/^[A-Z]{3}$/.test(options.cur)) {
    throw new Error('Currency must be ISO 4217 uppercase (e.g., USD)');
  }

  // Validate amount
  if (!Number.isInteger(options.amt) || options.amt < 0) {
    throw new Error('Amount must be a non-negative integer');
  }

  // Validate expiry (if provided)
  if (options.exp !== undefined) {
    if (!Number.isInteger(options.exp) || options.exp < 0) {
      throw new Error('Expiry must be a non-negative integer');
    }
  }

  // Normalize and validate purpose (v0.9.24+)
  let purposeDeclared: PurposeToken[] | undefined;
  if (options.purpose !== undefined) {
    // Normalize to array
    const rawPurposes = Array.isArray(options.purpose) ? options.purpose : [options.purpose];

    // Validate each token
    const invalidTokens: string[] = [];
    for (const token of rawPurposes) {
      if (!isValidPurposeToken(token)) {
        invalidTokens.push(token);
      }
    }
    if (invalidTokens.length > 0) {
      throw new Error(`Invalid purpose tokens: ${invalidTokens.join(', ')}`);
    }

    // Check for explicit 'undeclared' which is invalid on wire
    if (rawPurposes.includes('undeclared')) {
      throw new Error("Explicit 'undeclared' is not a valid purpose token (internal-only)");
    }

    purposeDeclared = rawPurposes;
  }

  // Validate purpose_enforced (must be canonical)
  if (options.purpose_enforced !== undefined) {
    if (!isCanonicalPurpose(options.purpose_enforced)) {
      throw new Error(
        `purpose_enforced must be a canonical purpose, got: ${options.purpose_enforced}`
      );
    }
  }

  // Validate purpose_reason
  if (options.purpose_reason !== undefined) {
    if (!isValidPurposeReason(options.purpose_reason)) {
      throw new Error(`Invalid purpose_reason: ${options.purpose_reason}`);
    }
  }

  // Validate workflow_context (v0.10.2+)
  if (options.workflow_context !== undefined) {
    if (!isValidWorkflowContext(options.workflow_context)) {
      throw new IssueError(
        createWorkflowContextInvalidError('Does not conform to WorkflowContextSchema')
      );
    }
    if (!hasValidDagSemantics(options.workflow_context)) {
      // Determine specific reason
      const ctx = options.workflow_context;
      const isSelfParent = ctx.parent_step_ids.includes(ctx.step_id);
      const hasDuplicates = new Set(ctx.parent_step_ids).size !== ctx.parent_step_ids.length;
      const reason = isSelfParent ? 'self_parent' : hasDuplicates ? 'duplicate_parent' : 'cycle';
      throw new IssueError(createWorkflowDagInvalidError(reason));
    }
  }

  // Generate UUIDv7 for receipt ID
  const rid = uuidv7();

  // Get current timestamp
  const iat = Math.floor(Date.now() / 1000);

  // Build receipt claims
  const claims: PEACReceiptClaims = {
    iss: options.iss,
    aud: options.aud,
    iat,
    rid,
    amt: options.amt,
    cur: options.cur,
    payment: {
      rail: options.rail,
      reference: options.reference,
      amount: options.amt,
      currency: options.cur,
      asset: options.asset ?? options.cur, // Default asset to currency for backward compatibility
      env: options.env ?? 'test', // Default to test environment for backward compatibility
      evidence: options.evidence ?? {}, // Default to empty object for backward compatibility
      ...(options.network && { network: options.network }),
      ...(options.facilitator_ref && { facilitator_ref: options.facilitator_ref }),
      ...(options.idempotency_key && { idempotency_key: options.idempotency_key }),
      ...(options.metadata && { metadata: options.metadata }),
    },
    ...(options.exp && { exp: options.exp }),
    ...(options.subject && { subject: { uri: options.subject } }),
    // Build extensions (merge user-provided ext with workflow_context)
    ...((options.ext || options.workflow_context) && {
      ext: {
        ...options.ext,
        ...(options.workflow_context && {
          [WORKFLOW_EXTENSION_KEY]: options.workflow_context,
        }),
      },
    }),
    // Purpose claims (v0.9.24+)
    ...(purposeDeclared && { purpose_declared: purposeDeclared }),
    ...(options.purpose_enforced && { purpose_enforced: options.purpose_enforced }),
    ...(options.purpose_reason && { purpose_reason: options.purpose_reason }),
  };

  // Validate structural kernel constraints before signing (fail-closed)
  const constraintResult = validateKernelConstraints(claims);
  if (!constraintResult.valid) {
    throw new IssueError(createConstraintViolationError(constraintResult.violations));
  }

  // Validate claims with Zod - map evidence errors to typed error
  try {
    ReceiptClaims.parse(claims);
  } catch (err: unknown) {
    if (err instanceof ZodError) {
      // Check if any error path touches evidence
      const evidenceIssue = err.issues.find((issue) =>
        issue.path.some((p) => p === 'evidence' || p === 'payment')
      );
      if (evidenceIssue && evidenceIssue.path.includes('evidence')) {
        const peacError = createEvidenceNotJsonError(
          evidenceIssue.message,
          evidenceIssue.path as (string | number)[]
        );
        throw new IssueError(peacError);
      }
    }
    throw err;
  }

  // Validate subject_snapshot if provided (v0.9.17+)
  // This validates schema and logs advisory PII warning if applicable
  const validatedSnapshot = validateSubjectSnapshot(options.subject_snapshot);

  // Track start time for telemetry
  const startTime = performance.now();

  // Sign with Ed25519
  const jws = await sign(claims, options.privateKey, options.kid);

  // Emit telemetry (fire-and-forget, guarded)
  fireTelemetryHook(options.telemetry?.onReceiptIssued, {
    receiptHash: hashReceipt(jws),
    issuer: options.iss,
    kid: options.kid,
    durationMs: performance.now() - startTime,
  });

  return {
    jws,
    ...(validatedSnapshot && { subject_snapshot: validatedSnapshot }),
  };
}

/**
 * Issue a Wire 0.1 PEAC record and return just the JWS string
 *
 * @deprecated Wire 0.1 issuance is frozen legacy. Use {@link issue} for the current stable format.
 *
 * @param options - Wire 0.1 record options
 * @returns JWS compact serialization
 */
export async function issueJws(options: IssueWire01Options): Promise<string> {
  const result = await issueWire01(options);
  return result.jws;
}

/**
 * Issue a PEAC record in the current stable public format.
 *
 * This is the canonical public issuance API. It issues Wire 0.2 records
 * (`typ: interaction-record+jwt`). For an explicit wire-pinned API, use
 * {@link issueWire02} directly.
 *
 * @param options - Record options (same as {@link IssueWire02Options})
 * @returns Issue result with JWS
 * @throws IssueError if iss is not canonical or schema validation fails
 */
export async function issue(options: IssueWire02Options): Promise<IssueResult> {
  return issueWire02(options);
}

// ---------------------------------------------------------------------------
// Wire 0.2 issuance (v0.12.0-preview.1)
// ---------------------------------------------------------------------------

/**
 * Options for issuing a Wire 0.2 record
 */
export interface IssueWire02Options {
  /**
   * Canonical issuer.
   * Accepted: https:// ASCII origin or did: identifier.
   * Non-canonical values produce an IssueError.
   */
  iss: string;

  /** Structural kind: 'evidence' or 'challenge' */
  kind: 'evidence' | 'challenge';

  /**
   * Open semantic type.
   * Accepted: reverse-DNS notation (e.g., 'org.example/flow') or absolute URI.
   */
  type: string;

  /** Ed25519 private key (32 bytes) */
  privateKey: Uint8Array;

  /** Key ID: non-empty, well-formed Unicode, at most 256 UTF-8 bytes (a PEAC constraint; RFC 7515 leaves kid structure unspecified) */
  kid: string;

  /**
   * Unique receipt identifier.
   * Generated via uuidv7 if not provided.
   */
  jti?: string;

  /** Subject identifier (max 2048 chars, optional) */
  sub?: string;

  /**
   * Evidence pillars (sorted ascending, closed 10-value taxonomy).
   * Validated against Wire02ClaimsSchema before signing.
   */
  pillars?: EvidencePillar[];

  /**
   * Actor identity binding.
   * Only the shape is validated, at issuance and by verifyLocal(); the proof
   * that proof_ref points to is not evaluated.
   */
  actor?: ActorBinding;

  /**
   * ISO 8601 / RFC 3339 timestamp when the interaction occurred.
   * Evidence kind only; rejected on challenge kind with E_OCCURRED_AT_ON_CHALLENGE.
   */
  occurred_at?: string;

  /** Declared purpose string (max 256 chars, optional) */
  purpose_declared?: string;

  /**
   * Policy binding block.
   * digest must be 'sha256:<64 lowercase hex>' format (use computePolicyDigestJcs from @peac/protocol).
   */
  policy?: PolicyBlock;

  /**
   * Metadata about the content that was observed or served.
   * content_hash must be 'sha256:<64 lowercase hex>'.
   */
  representation?: RepresentationFields;

  /** Extension groups (open; caller-provided, not validated here) */
  extensions?: Record<string, unknown>;
}

/**
 * Canonical issuance options type.
 *
 * Alias for {@link IssueWire02Options}: the current stable receipt format.
 */
export type IssueOptions = IssueWire02Options;

/**
 * Issue a Wire 0.2 record (explicit wire-pinned API).
 *
 * Most callers should use {@link issue} instead, which delegates here.
 * Use `issueWire02` directly for conformance tests, benchmarks, and
 * callers that need explicit wire version pinning.
 *
 * Validates the iss canonical form and Wire02ClaimsSchema before signing.
 * Always sets typ to 'interaction-record+jwt' (WIRE_02_JWS_TYP).
 *
 * @param options - Wire 0.2 record options
 * @returns Issue result with JWS
 * @throws IssueError if iss is not canonical or schema validation fails
 */
export async function issueWire02(options: IssueWire02Options): Promise<IssueResult> {
  // Internal rollback-path flag. Selects the bounded-validation
  // admission gate (default) or the inline canonical schema check
  // (rollback). Both branches share the canonical materializer that
  // builds the IssueResult and the JWS bytes.
  const legacyPath = readLegacyPathFlag(options as unknown as LegacyPathOptions);

  // Validate canonical iss before signing
  if (!isCanonicalIss(options.iss)) {
    throw new IssueError({
      code: 'E_ISS_NOT_CANONICAL',
      category: 'validation',
      severity: 'error',
      retryable: false,
      http_status: 400,
      details: {
        message: `iss is not in canonical form: "${options.iss}". Use an https://<origin> or did:<method> identifier.`,
      },
    } as PEACError);
  }

  // Generate jti if not provided
  const jti = options.jti ?? uuidv7();

  // Get current timestamp
  const iat = Math.floor(Date.now() / 1000);

  // Build Wire 0.2 claims
  const claims: Wire02Claims = {
    peac_version: '0.2',
    kind: options.kind,
    type: options.type,
    iss: options.iss,
    iat,
    jti,
    ...(options.sub !== undefined && { sub: options.sub }),
    ...(options.pillars !== undefined && { pillars: options.pillars }),
    ...(options.actor !== undefined && { actor: options.actor }),
    ...(options.occurred_at !== undefined && { occurred_at: options.occurred_at }),
    ...(options.purpose_declared !== undefined && { purpose_declared: options.purpose_declared }),
    ...(options.policy !== undefined && { policy: options.policy }),
    ...(options.representation !== undefined && { representation: options.representation }),
    ...(options.extensions !== undefined && { extensions: options.extensions }),
  };

  // Validate schema before signing (fail-closed). The default branch
  // routes through the bounded validation gate; the rollback branch
  // retains the inline canonical schema check. Both branches produce
  // byte-identical JWS bytes for every input both branches accept.
  if (legacyPath) {
    const parseResult = Wire02ClaimsSchema.safeParse(claims);
    if (!parseResult.success) {
      const firstIssue = parseResult.error.issues[0];
      throw new IssueError({
        code: 'E_INVALID_FORMAT',
        category: 'validation',
        severity: 'error',
        retryable: false,
        http_status: 400,
        details: {
          message: `Wire 0.2 claims schema validation failed: ${firstIssue?.message ?? 'unknown'}`,
        },
      } as PEACError);
    }
  } else {
    const gateResult = runBoundedValidationGate({
      surface: 'issueWire02',
      payload: claims as unknown,
    });
    if (!gateResult.ok) {
      throw new IssueError({
        code: gateResult.code,
        category: 'validation',
        severity: 'error',
        retryable: false,
        http_status: 400,
        details: { message: gateResult.message },
      } as PEACError);
    }
  }

  // Sign with Wire 0.2 via the internal codec boundary (always sets
  // typ: 'interaction-record+jwt'). Default codec is a pure pass-through
  // to @peac/crypto.signWire02; serialized output is byte-identical to
  // the prior release. The signer enforces the raw-bytes I-JSON gate and
  // the kid rule; present any such failure through the same structured
  // IssueError surface as every other issuance failure rather than leaking
  // a raw crypto error from this public API.
  let jws: string;
  try {
    jws = await defaultCodec.encode(claims, options.privateKey, options.kid);
  } catch (err) {
    if (err instanceof CryptoError) {
      throw issueErrorFromCryptoError(err);
    }
    throw err;
  }

  // Shadow scheduling fires only on the rollback branch where the
  // bounded validator is genuinely a comparison path; under the
  // default branch the bounded validator runs as the production
  // admission gate, so a duplicate shadow run would compare the same
  // code path against itself.
  if (legacyPath && isShadowEnabled(options as unknown as ShadowEnableOptions)) {
    scheduleShadow<ShadowObservation>({
      call: 'issue',
      realResult: realObservationForIssue(),
      realError: undefined,
      shadowFn: async () =>
        shadowObservationFromBoundedAcceptedOnly(
          runBoundedValidatorShadow({
            claims: {
              kind: claims.kind,
              type: claims.type,
              iss: claims.iss,
              iat: claims.iat,
              occurred_at: claims.occurred_at,
              extensions: claims.extensions,
            },
            now: iat,
          })
        ),
      recordRef: jws,
    });
  }

  return { jws };
}
