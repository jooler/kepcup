import type { PermissionDecisionOutput } from './types.js';
import { permissionDecisionOutputSchema } from './types.js';

/**
 * Parses the decision model's JSON answer (chat-JSON fallback protocol only).
 * Accepts raw JSON or a fenced / prose-wrapped JSON object; null on any
 * contract violation (keeps the card).
 */
export function parseDecisionOutput(text: string): PermissionDecisionOutput | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  let candidate = trimmed;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence !== null && fence[1] !== undefined) candidate = fence[1].trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(candidate.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = { ...(parsed as Record<string, unknown>) };
  if (typeof record['verdict'] === 'string') {
    record['verdict'] = record['verdict'].trim().toLowerCase().replace(/-/g, '_');
  }
  if (typeof record['confidence'] === 'string') {
    const value = Number(record['confidence']);
    if (Number.isFinite(value)) record['confidence'] = value;
  }
  const result = permissionDecisionOutputSchema.safeParse(record);
  return result.success ? result.data : null;
}
