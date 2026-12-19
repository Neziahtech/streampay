import { resolveArgs, type FieldNode } from "./parser.js";

/** Hard ceiling for one request; list arguments are clamped to the executor's 100-row page cap. */
export const MAX_QUERY_COST = 10_000;
export const MAX_COST_LIST_SIZE = 100;

const LIST_FIELDS = new Set([
  "streams", "events", "streamHistory", "streamEvents",
  "streamsByRecipient", "streamsByAddress", "webhookSubscriptions",
]);
const FIELD_WEIGHTS: Record<string, number> = {
  stream: 1,
  forecast: 4,
  senderAddress: 3,
  recipientAddress: 3,
  streams: 8,
  events: 8,
  streamHistory: 8,
  streamEvents: 10,
  streamsByRecipient: 8,
  streamsByAddress: 8,
  webhookSubscriptions: 8,
};

function listSize(field: FieldNode, variables: Record<string, unknown>): number {
  const args = resolveArgs(field.args, variables);
  const raw = args.first;
  if (raw === undefined || raw === null) return field.name === "streamEvents" ? 100 : 50;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    throw new Error("first must be a positive integer for cost estimation");
  }
  return Math.min(parsed, MAX_COST_LIST_SIZE);
}

/**
 * Estimate work before touching the store. Aliases remain separate AST nodes,
 * list descendants are multiplied by the effective page size, and traversal
 * is bounded independently of the resulting numeric cost.
 */
export function estimateQueryCost(
  selections: FieldNode[],
  variables: Record<string, unknown> = {},
  maxNodes = 10_000
): number {
  let visited = 0;
  const walk = (fields: FieldNode[], depth: number): number => {
    if (depth > 10) throw new Error("query cost traversal depth exceeded");
    let total = 0;
    for (const field of fields) {
      visited++;
      if (visited > maxNodes) throw new Error("query cost traversal node limit exceeded");
      const children = field.selections ?? [];
      const weight = FIELD_WEIGHTS[field.name] ?? (children.length > 0 ? 2 : 1);
      const childCost = children.length > 0 ? walk(children, depth + 1) : 0;
      const fieldCost = LIST_FIELDS.has(field.name)
        ? weight + listSize(field, variables) * childCost
        : weight + childCost;
      total = Math.min(MAX_QUERY_COST + 1, total + fieldCost);
    }
    return total;
  };
  return Math.max(1, walk(selections, 0));
}
