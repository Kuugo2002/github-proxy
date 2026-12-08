const UPSTREAM = new URL('https://github.com');
const DOWNLOAD_ORIGINS = new Set([
  'https://release-assets.githubusercontent.com',
  'https://objects.githubusercontent.com',
  'https://github-releases.githubusercontent.com',
  'https://codeload.github.com',
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_DOWNLOAD_REDIRECTS = 5;
const DOWNLOAD_HEADERS = [
  'accept', 'accept-encoding', 'user-agent', 'range', 'if-range',
  'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since',
];
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag, Location',
};

addEventListener('fetch', event => {
  event.respondWith(handleRequest(event.request));
});

async function handleRequest(request) {
  if (request.method === 'OPTIONS' && request.headers.has('Origin') &&
      request.headers.has('Access-Control-Request-Method')) {
    return new Response(null, {
      status: 204,
      headers: {
        ...CORS_HEADERS,
        'Access-Control-Allow-Headers': request.headers.get('Access-Control-Request-Headers') ||
          'Content-Type, Authorization, Range',
        'Access-Control-Max-Age': '86400',
        'Vary': 'Access-Control-Request-Headers',
      },
    });
  }

  const url = new URL(request.url);
  url.protocol = UPSTREAM.protocol;
  url.host = UPSTREAM.host;
  url.port = UPSTREAM.port;

  const canFollowDownload = (request.method === 'GET' || request.method === 'HEAD') && !request.body;
  let response;
  let destination;
  try {
    const upstreamRequest = new Request(url, request);
    // Let the destination URL determine Host instead of forwarding the proxy host.
    upstreamRequest.headers.delete('Host');
    let currentRequest = upstreamRequest;
    for (let hop = 0; ; hop++) {
      response = await fetch(currentRequest, { redirect: 'manual' });
      const location = response.headers.get('Location');
      if (!location || response.status < 300 || response.status >= 400) break;

      destination = URL.canParse(location, currentRequest.url) ? new URL(location, currentRequest.url) : null;
      if (!canFollowDownload || !REDIRECT_STATUSES.has(response.status)) break;
      const isDownloadOrigin = destination && !destination.username && !destination.password &&
        DOWNLOAD_ORIGINS.has(destination.origin);
      if (!isDownloadOrigin && !hop) break;

      await response.body?.cancel();
      if (!isDownloadOrigin || hop === MAX_DOWNLOAD_REDIRECTS) {
        throw new Error('Invalid download redirect');
      }

      // Copy only download headers so credentials stay on the original origin.
      const headers = new Headers();
      for (const name of DOWNLOAD_HEADERS) {
        if (upstreamRequest.headers.has(name)) headers.set(name, upstreamRequest.headers.get(name));
      }
      currentRequest = new Request(destination, { method: request.method, headers, signal: request.signal });
      destination = null;
    }
  } catch {
    return new Response(request.method === 'HEAD' ? null : 'Upstream request failed', {
      status: 502,
      headers: { ...CORS_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  // Keep the body streaming, including large models and partial responses.
  const modifiedResponse = new Response(response.body, response);
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    modifiedResponse.headers.set(name, value);
  }

  if (destination?.origin === UPSTREAM.origin) {
    // An absolute URL keeps paths beginning with // on the proxy host.
    const proxyURL = new URL(request.url);
    destination.protocol = proxyURL.protocol;
    destination.host = proxyURL.host;
    destination.port = proxyURL.port;
    modifiedResponse.headers.set('Location', destination.href);
  }

  return modifiedResponse;
}
