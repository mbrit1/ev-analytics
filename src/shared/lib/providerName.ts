export const MAX_PROVIDER_NAME_LENGTH = 120;
const CONTROL_CHARACTER_PATTERN = /\p{Cc}/u;

/**
 * Normalizes a provider name before local persistence and remote replay.
 */
export function normalizeProviderName(name: string): string {
  return name.trim();
}

/**
 * Returns a user-safe error when a provider name violates its durable contract.
 */
export function getProviderNameValidationError(name: string | undefined | null): string | undefined {
  const rawName = name ?? '';
  if (CONTROL_CHARACTER_PATTERN.test(rawName)) {
    return 'Provider name cannot contain control characters';
  }

  const normalizedName = normalizeProviderName(rawName);
  if (!normalizedName) {
    return 'Provider name is required';
  }
  if (Array.from(normalizedName).length > MAX_PROVIDER_NAME_LENGTH) {
    return `Provider name must be ${MAX_PROVIDER_NAME_LENGTH} characters or fewer`;
  }

  return undefined;
}
