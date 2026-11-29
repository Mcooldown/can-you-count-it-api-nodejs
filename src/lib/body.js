/**
 * Parse JSON or form-encoded request bodies safely without throwing on empty bodies.
 * @param {import('hono').Context} c
 * @returns {Promise<Record<string, unknown>>}
 */
export async function parseBody(c) {
  const contentType = c.req.header('content-type') || '';

  if (contentType.includes('application/json')) {
    try {
      const data = await c.req.json();
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  }

  if (
    contentType.includes('application/x-www-form-urlencoded') ||
    contentType.includes('multipart/form-data')
  ) {
    try {
      return await c.req.parseBody();
    } catch {
      return {};
    }
  }

  // Fallback: try JSON if a client omitted the Content-Type header
  try {
    const text = await c.req.text();
    if (!text) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
