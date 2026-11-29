/**
 * Contract for the real Telegram-wallet fulfillment integration.
 *
 * IMPORTANT: activate() must be idempotent by idempotencyKey and must return
 * only after the outgoing transfer has been verified on-chain. A raw MTProto
 * send acknowledgement is not proof of delivery.
 */
export interface ActivationTarget {
  userId: number;
  username: string | null;
  alreadyActive: boolean;
  canActivate: boolean;
}

export interface ActivationResult {
  /** Stable transaction identifier/hash, not a local request id. */
  transactionRef: string;
}

export type ActivationDeliveryState = 'not_sent' | 'unknown';
export type ActivationFailureKind = 'retryable' | 'permanent';

export class ActivationError extends Error {
  public constructor(
    message: string,
    public readonly kind: ActivationFailureKind,
    public readonly deliveryState: ActivationDeliveryState,
  ) {
    super(message);
    this.name = 'ActivationError';
  }
}

export interface ActivationProvider {
  readonly ready: boolean;
  readonly readinessReason: string;
  inspectTarget(userId: number): Promise<ActivationTarget>;
  activate(input: {
    targetUserId: number;
    orderId: string;
    idempotencyKey: string;
  }): Promise<ActivationResult>;
}

/**
 * Fail-closed default. The submitted implementation relies on MTProto methods
 * that have not been verified against Telegram's published TL schema. This adapter makes it
 * impossible to accidentally accept Stars while fulfillment is unverified.
 */
export class UnconfiguredActivationProvider implements ActivationProvider {
  public readonly ready = false;
  public readonly readinessReason =
    'Activation provider is not configured: the proposed wallet.* MTProto methods and their TL signatures have not been verified against a supported Telegram integration.';

  public async inspectTarget(_userId: number): Promise<ActivationTarget> {
    throw new ActivationError(this.readinessReason, 'permanent', 'not_sent');
  }

  public async activate(_input: {
    targetUserId: number;
    orderId: string;
    idempotencyKey: string;
  }): Promise<ActivationResult> {
    throw new ActivationError(this.readinessReason, 'permanent', 'not_sent');
  }
}
