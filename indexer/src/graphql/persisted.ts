/**
 * Persisted-query allowlist (#576).
 *
 * Only the queries in this map may run. The POST /graphql endpoint accepts
 * a `queryId` and variables — never ad-hoc query text — so the cost of
 * every runnable query is known up front, abusive ad-hoc queries cannot
 * reach the store, and the dashboard can only ask for the shapes below.
 *
 * To add a persisted query: add an entry here with a stable id and the
 * exact query text, keep it inside the depth/complexity limits (see
 * `executor.ts`: MAX_DEPTH / MAX_COMPLEXITY), and add a contract test in
 * `graphql.test.ts` asserting it matches the REST response for the same
 * fixture. Do not accept query text from clients.
 */
export const PERSISTED_QUERIES: Record<string, string> = {
  GetStream: `
    query GetStream($id: ID!) {
      stream(id: $id) {
        id streamId sender recipient token deposit withdrawn
        startTime endTime cancelable status cancelledBy
        recipientAmount senderAmount refundTarget lastLedger updatedAt
      }
    }`,
  GetStreamWithForecast: `
    query GetStreamWithForecast($id: ID!, $at: Int) {
      stream(id: $id) {
        id streamId sender recipient token deposit withdrawn status
        startTime endTime lastLedger updatedAt
        forecast(at: $at) {
          streamId accrued available projectedTotal ratePerSecond secondsRemaining asOf
        }
      }
    }`,
  GetStreamWithRelations: `
    query GetStreamWithRelations($id: ID!) {
      stream(id: $id) {
        id streamId status
        senderAddress { address streamCount }
        recipientAddress { address streamCount }
        events(first: 10) { totalCount pageInfo { hasNextPage nextCursor } edges { cursor node { id eventType ledger } } }
      }
    }`,
  GetStreamHistory: `
    query GetStreamHistory($streamId: ID!, $first: Int, $after: String) {
      streamHistory(streamId: $streamId, first: $first, after: $after) {
        totalCount pageInfo { hasNextPage nextCursor }
        edges { cursor node { id streamId eventType ledger ledgerClosedAt txHash payload } }
      }
    }`,
  GetStreamEvents: `
    query GetStreamEvents($streamId: ID!, $first: Int, $after: String) {
      streamEvents(streamId: $streamId, first: $first, after: $after) {
        totalCount pageInfo { hasNextPage nextCursor }
        edges { cursor node { id streamId eventType ledger seq payload } }
      }
    }`,
  GetStreamsByRecipient: `
    query GetStreamsByRecipient($recipient: String!, $first: Int, $after: String) {
      streamsByRecipient(recipient: $recipient, first: $first, after: $after) {
        totalCount pageInfo { hasNextPage nextCursor }
        edges { cursor node { id streamId sender recipient token deposit withdrawn status } }
      }
    }`,
  GetAddressStreams: `
    query GetAddressStreams($address: String!, $first: Int, $after: String) {
      address(address: $address) {
        address streamCount
        streams(first: $first, after: $after) {
          totalCount pageInfo { hasNextPage nextCursor }
          edges { cursor node { id streamId sender recipient status } }
        }
      }
    }`,
  GetForecast: `
    query GetForecast($streamId: ID!, $at: Int) {
      forecast(streamId: $streamId, at: $at) {
        streamId accrued available projectedTotal ratePerSecond secondsRemaining asOf
      }
    }`,
  ListWebhookSubscriptions: `
    query ListWebhookSubscriptions {
      webhookSubscriptions { id url events status createdAt updatedAt }
    }`,
};

export const PERSISTED_QUERY_IDS = Object.keys(PERSISTED_QUERIES);

export function getPersistedQuery(queryId: string): string | undefined {
  return PERSISTED_QUERIES[queryId];
}

/**
 * Persisted-subscription allowlist (#894), same discipline as the queries
 * above: `GET /graphql/subscribe` takes a `queryId` and variables, never
 * subscription text. Variables are the scope (`streamId` or `address`) plus an
 * optional `types` filter. Keep each entry inside the depth/complexity limits;
 * the setup cost is charged once per subscription.
 */
const LIFECYCLE_FIELDS = "id seq eventId streamId type ledger ledgerClosedAt payload";
export const PERSISTED_SUBSCRIPTIONS: Record<string, string> = {
  StreamLifecycle: `
    subscription StreamLifecycle($streamId: ID!, $types: [String!]) {
      streamLifecycle(streamId: $streamId, types: $types) { ${LIFECYCLE_FIELDS} }
    }`,
  AddressLifecycle: `
    subscription AddressLifecycle($address: String!, $types: [String!]) {
      addressLifecycle(address: $address, types: $types) { ${LIFECYCLE_FIELDS} }
    }`,
};

export const PERSISTED_SUBSCRIPTION_IDS = Object.keys(PERSISTED_SUBSCRIPTIONS);

export function getPersistedSubscription(queryId: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(PERSISTED_SUBSCRIPTIONS, queryId)
    ? PERSISTED_SUBSCRIPTIONS[queryId]
    : undefined;
}
