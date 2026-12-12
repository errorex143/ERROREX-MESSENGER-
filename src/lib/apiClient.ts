// Authenticated REST & Private R2 Media Upload Client (Cloudflare Workers)

const SESSION_TOKEN_KEY = 'errorex_session_token_v1';

export function getStoredSessionToken(): string {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const s = sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (s) return s;
    }
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(SESSION_TOKEN_KEY) || '';
    }
  } catch {
    // quiet
  }
  return '';
}

export async function getFreshAccessToken(): Promise<string> {
  return getStoredSessionToken();
}

export function setStoredSessionToken(token: string | null): void {
  try {
    if (token) {
      if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(SESSION_TOKEN_KEY, token);
      if (typeof localStorage !== 'undefined') localStorage.setItem(SESSION_TOKEN_KEY, token);
    } else {
      if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(SESSION_TOKEN_KEY);
      if (typeof localStorage !== 'undefined') localStorage.removeItem(SESSION_TOKEN_KEY);
    }
  } catch {
    // quiet
  }
}

export class ApiError extends Error {
  status: number;
  data: any;
  constructor(message: string, status: number, data?: any) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export async function apiFetch(
  path: string,
  options: RequestInit & { skipAuthHeader?: boolean } = {}
): Promise<Response> {
  const { skipAuthHeader, headers: rawHeaders, ...rest } = options;
  const headers = new Headers(rawHeaders || {});
  const token = !skipAuthHeader ? await getFreshAccessToken() : '';
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (rest.body && typeof rest.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  return fetch(path, {
    ...rest,
    headers,
    credentials: 'include'
  });
}

export async function apiRequest<T = any>(
  path: string,
  options: RequestInit & { skipAuthHeader?: boolean } = {}
): Promise<T> {
  const res = await apiFetch(path, options);

  const contentType = res.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');
  const payload = isJson ? await res.json().catch(() => ({})) : await res.text().catch(() => '');

  if (!res.ok) {
    const msg =
      (isJson && payload && typeof payload.error === 'string' && payload.error) ||
      `Request failed (${res.status})`;
    throw new ApiError(msg, res.status, payload);
  }

  return payload as T;
}

export type MediaScope = 'chat' | 'avatar' | 'group' | 'status' | 'sticker';

export interface UploadedMediaResult {
  id: string;
  url: string;
  mimeType: string;
  sizeBytes: number;
  originalName: string;
}

export async function uploadMediaFile(
  fileOrBlob: File | Blob,
  scope: MediaScope = 'chat',
  conversationId?: string,
  filename?: string
): Promise<UploadedMediaResult> {
  const form = new FormData();
  const resolvedName =
    filename ||
    (fileOrBlob instanceof File ? fileOrBlob.name : `media_${Date.now()}.${mimeToExt(fileOrBlob.type)}`);
  form.append('file', fileOrBlob, resolvedName);
  form.append('scope', scope);
  if (conversationId) {
    form.append('conversationId', conversationId);
  }

  const headers = new Headers();
  const token = await getFreshAccessToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch('/api/media/upload', {
    method: 'POST',
    headers,
    body: form,
    credentials: 'include'
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(data?.error || `Upload failed (${res.status})`, res.status, data);
  }
  return data as UploadedMediaResult;
}

export async function uploadDataUrlAsMedia(
  dataUrl: string,
  filename: string,
  scope: MediaScope = 'avatar',
  conversationId?: string
): Promise<string> {
  if (!dataUrl || !dataUrl.startsWith('data:')) {
    return dataUrl;
  }
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  const uploaded = await uploadMediaFile(blob, scope, conversationId, filename);
  return uploaded.url;
}

export function withMediaAuthQuery(url?: string | null): string {
  if (!url) return '';
  return url;
}

function mimeToExt(mime: string): string {
  const clean = (mime || '').split(';')[0].trim().toLowerCase();
  if (clean === 'image/png') return 'png';
  if (clean === 'image/webp') return 'webp';
  if (clean === 'image/gif') return 'gif';
  if (clean.startsWith('image/')) return 'jpg';
  if (clean === 'video/webm') return 'webm';
  if (clean.startsWith('video/')) return 'mp4';
  if (clean === 'audio/ogg') return 'ogg';
  if (clean === 'audio/mpeg' || clean === 'audio/mp3') return 'mp3';
  if (clean.startsWith('audio/')) return 'webm';
  return 'bin';
}
