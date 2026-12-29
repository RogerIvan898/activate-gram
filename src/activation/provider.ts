/**
 * Contract for the real Telegram-wallet fulfillment integration.
 *
 * IMPORTANT: activate() must be idempotent by idempotencyKey and must return
 * only after the outgoing transfer has been verified on-chain. A raw MTProto
 * send acknowledgement is not proof of delivery.
 */
export interface ActivationTarget {
  address?: string;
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
  canCheckout?(orderId: string): boolean;
  resolveUsername?(username: string): Promise<number | undefined>;
  inspectTarget(userId: number): Promise<ActivationTarget>;
  activate(input: {
    targetUserId: number;
    orderId: string;
    idempotencyKey: string;
  }): Promise<ActivationResult>;
}

/** Default while the operator has not enabled mainnet fulfillment. */
export class UnconfiguredActivationProvider implements ActivationProvider {
  public readonly ready = false;
  constructor(public readonly readinessReason =
    'Set ACTIVATION_PROVIDER=ton and configure the Telegram session and TON sender.') {}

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
