export interface ParsedApiResponse<T> {
  ok: boolean;
  status: number;
  data: T | null;
  errorMessage: string | null;
}

export function formatHttpFailureMessage(
  status: number,
  parsedError?: string,
  fallbackError = 'មិនអាចដំណើរការសំណើបានទេ សូមព្យាយាមម្តងទៀត។'
): string {
  if (parsedError && parsedError.trim()) {
    return parsedError.trim();
  }
  if (status === 404 || status === 405) {
    return `មិនមានម៉ាស៊ីនមេ Backend (/api) នៅលើគេហទំព័រនេះទេ (HTTP ${status}) — សូមបើកប្រើតាម Cloud Run / AI Studio URL ឬ Node.js Server។`;
  }
  if (status === 502 || status === 503 || status === 504) {
    return `ម៉ាស៊ីនមេចំណាយពេលយូរពេក ឬកំពុងរវល់ (HTTP ${status}) — សូមព្យាយាមម្តងទៀត។`;
  }
  if (status >= 500) {
    return `មានបញ្ហាបច្ចេកទេសនៅម៉ាស៊ីនមេ (HTTP ${status}) — សូមព្យាយាមម្តងទៀត។`;
  }
  return fallbackError;
}

export async function parseApiResponse<T>(
  response: Response,
  fallbackError?: string
): Promise<ParsedApiResponse<T>> {
  let rawText = '';
  try {
    rawText = await response.text();
  } catch {
    return {
      ok: false,
      status: response.status,
      data: null,
      errorMessage: formatHttpFailureMessage(response.status, undefined, fallbackError),
    };
  }

  let parsed: (T & { error?: string }) | null = null;
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      parsed = JSON.parse(trimmed) as T & { error?: string };
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const serverMsg =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.error === 'string'
        ? parsed.error
        : undefined;
    return {
      ok: false,
      status: response.status,
      data: parsed,
      errorMessage: formatHttpFailureMessage(response.status, serverMsg, fallbackError),
    };
  }

  if (!parsed) {
    return {
      ok: false,
      status: response.status,
      data: null,
      errorMessage: 'ម៉ាស៊ីនមេបានឆ្លើយតបទម្រង់មិនត្រឹមត្រូវ — សូមព្យាយាមម្តងទៀត។',
    };
  }

  return {
    ok: true,
    status: response.status,
    data: parsed,
    errorMessage: null,
  };
}
