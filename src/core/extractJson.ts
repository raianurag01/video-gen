/**
 * Parse JSON from an LLM response string.
 * Strategy: direct JSON.parse first, regex fallback second.
 */
export function extractJson<T>(raw: string): T {
  // 1. Try direct parse (works when responseMimeType is application/json)
  try {
    return JSON.parse(raw) as T;
  } catch {
    // fall through to regex
  }

  // 2. Non-greedy regex: find a balanced JSON object
  //    Try to find the outermost { ... } but avoid catastrophic backtracking
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1)) as T;
    } catch {
      // fall through
    }
  }

  throw new Error("No valid JSON object found in model response");
}

/**
 * Parse a JSON array from an LLM response string.
 */
export function extractJsonArray<T>(raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    // fall through
  }

  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1)) as T;
    } catch {
      // fall through
    }
  }

  throw new Error("No valid JSON array found in model response");
}
