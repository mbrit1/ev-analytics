/** Outcome of a remote read. A missing response or returned error counts as failed. */
export type SettledRemoteQuery = { failed: true } | { failed: false; data: unknown };

/** Settle a remote read so that a rejected request fails like a returned error. */
export async function settleRemoteQuery(
  query: PromiseLike<{ data: unknown; error: unknown }>,
): Promise<SettledRemoteQuery> {
  try {
    const { data, error } = await query;
    return error ? { failed: true } : { failed: false, data };
  } catch {
    return { failed: true };
  }
}
