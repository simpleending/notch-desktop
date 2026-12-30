/** Custom credentials are scoped to the entire API root, including its path. */
export function chatBaseUrl(value: string) {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(value)))) {
    throw new Error('Use an HTTPS API base URL or local HTTP without credentials, query parameters or fragments.');
  }
  return url.href.replace(/\/+$/, '');
}

export function isLoopback(value: string) {
  const host = URL.parse(value)?.hostname;
  return !!host && (host === 'localhost' || host === '[::1]' || /^127\./.test(host) && /^\d+(?:\.\d+){3}$/.test(host));
}

export async function checkChatCatalog(baseUrl: string, model: string, apiKey?: string, fetcher = fetch) {
  const root = chatBaseUrl(baseUrl);
  const response = await fetcher(root + '/models', {
    headers: apiKey ? { Authorization: 'Bearer ' + apiKey } : {},
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Cannot list models (HTTP ${response.status}). Check the API key and base URL.`);
  const body = await response.json() as { data?: Array<{ id?: string }> };
  if (!Array.isArray(body.data) || !body.data.some(row => row?.id === model || row?.id === 'models/' + model)) {
    throw new Error('This model is missing from the endpoint’s model list. Check the exact model ID.');
  }
}