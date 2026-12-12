import {
  ALLOWED_MEDIA_MIME_EXT,
  isValidUuidLike,
  normalizeBaseMime,
  parseHttpRange,
  sanitizeOriginalFilename
} from './security';
import { getAppSettingsMap, safeJsonParse } from './db';
import { AuthedContext, Env, errorResponse, jsonResponse } from './types';

export async function handleMediaRoutes(
  req: Request,
  env: Env,
  url: URL,
  path: string,
  auth: AuthedContext
): Promise<Response | null> {
  // 1. Upload File/Blob to Private R2 + D1 metadata
  if (req.method === 'POST' && path === '/api/media/upload') {
    const contentType = req.headers.get('Content-Type') || '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      return errorResponse('Expected multipart/form-data upload.', 400);
    }

    const settings = await getAppSettingsMap(env.DB);
    const maxMb = Math.max(1, Math.min(100, Number(settings.max_upload_mb || env.MAX_UPLOAD_MB || 25)));
    const maxBytes = maxMb * 1024 * 1024;

    const formData = await req.formData().catch(() => null);
    if (!formData) return errorResponse('Malformed multipart upload.', 400);

    const fileEntry = formData.get('file');
    if (!fileEntry || typeof fileEntry === 'string') {
      return errorResponse('No file uploaded.', 400);
    }
    const file = fileEntry as File;

    if (file.size <= 0) {
      return errorResponse('Uploaded file is empty.', 400);
    }
    if (file.size > maxBytes) {
      return errorResponse(`File exceeds max allowed size (${maxMb} MB).`, 413);
    }

    const baseMime = normalizeBaseMime(file.type || 'application/octet-stream');
    const ext = ALLOWED_MEDIA_MIME_EXT[baseMime];
    if (!ext) {
      return errorResponse(`File type "${baseMime}" is not permitted.`, 415);
    }

    const rawScope = String(formData.get('scope') || 'chat').trim().toLowerCase();
    const allowedScopes = new Set(['chat', 'avatar', 'group', 'status', 'sticker']);
    const scope = allowedScopes.has(rawScope) ? rawScope : 'chat';

    const conversationId =
      typeof formData.get('conversationId') === 'string' && String(formData.get('conversationId')).trim()
        ? String(formData.get('conversationId')).trim()
        : null;

    if (scope === 'chat' && conversationId) {
      const conv = await env.DB.prepare('SELECT participants FROM conversations WHERE id = ?1 LIMIT 1')
        .bind(conversationId)
        .first<{ participants: string }>();
      if (conv) {
        const parts = safeJsonParse<string[]>(conv.participants, []);
        if (!parts.includes(auth.user.uid) && auth.user.role !== 'admin') {
          return errorResponse('You are not a member of this conversation.', 403);
        }
      }
    }

    const id = crypto.randomUUID();
    const diskFilename = `${id}${ext}`;
    const r2Key = `media/${id}/${diskFilename}`;
    const originalName = sanitizeOriginalFilename(file.name);
    const nowIso = new Date().toISOString();

    const buffer = await file.arrayBuffer();
    await env.BUCKET.put(r2Key, buffer, {
      httpMetadata: {
        contentType: baseMime
      },
      customMetadata: {
        uploaderUid: auth.user.uid,
        scope,
        originalName
      }
    });

    await env.DB.prepare(
      `INSERT INTO media_files (
        id, uploader_uid, scope, conversation_id, original_name, mime_type,
        size_bytes, disk_filename, cf_r2_key, cf_backed_up_at, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`
    )
      .bind(
        id,
        auth.user.uid,
        scope,
        conversationId,
        originalName,
        baseMime,
        file.size,
        diskFilename,
        r2Key,
        nowIso,
        nowIso
      )
      .run();

    return jsonResponse(
      {
        id,
        url: `/api/media/${id}`,
        mimeType: baseMime,
        sizeBytes: file.size,
        originalName
      },
      201
    );
  }

  // Match /api/media/:id
  const mediaMatch = path.match(/^\/api\/media\/([^/]+)$/);
  if (!mediaMatch) return null;

  const mediaId = decodeURIComponent(mediaMatch[1]);
  if (!isValidUuidLike(mediaId)) {
    return errorResponse('Invalid media identifier.', 400);
  }

  const media = await env.DB.prepare('SELECT * FROM media_files WHERE id = ?1 LIMIT 1')
    .bind(mediaId)
    .first<{
      id: string;
      uploader_uid: string;
      scope: string;
      conversation_id: string | null;
      original_name: string;
      mime_type: string;
      size_bytes: number;
      disk_filename: string;
      cf_r2_key: string;
    }>();

  if (!media) {
    return errorResponse('Media file not found.', 404);
  }

  const r2Key = media.cf_r2_key || `media/${media.id}/${media.disk_filename}`;

  // 2. Delete Private Media (Uploader or Admin only)
  if (req.method === 'DELETE') {
    if (media.uploader_uid !== auth.user.uid && auth.user.role !== 'admin') {
      return errorResponse('Not authorized to delete this media file.', 403);
    }
    await env.BUCKET.delete(r2Key).catch(() => {});
    await env.DB.prepare('DELETE FROM media_files WHERE id = ?1').bind(media.id).run();
    return jsonResponse({ success: true });
  }

  // 3. Authorized Download & HTTP Range Streaming
  if (req.method === 'GET' || req.method === 'HEAD') {
    const isAdmin = auth.user.role === 'admin';
    const isUploader = media.uploader_uid === auth.user.uid;
    let allowed = isAdmin || isUploader;

    if (!allowed) {
      if (media.scope === 'avatar' || media.scope === 'sticker') {
        allowed = true;
      } else if (media.scope === 'group') {
        if (media.conversation_id) {
          const conv = await env.DB.prepare(
            'SELECT group_visibility, participants FROM conversations WHERE id = ?1 LIMIT 1'
          )
            .bind(media.conversation_id)
            .first<{ group_visibility: string; participants: string }>();
          if (conv) {
            const parts = safeJsonParse<string[]>(conv.participants, []);
            allowed = conv.group_visibility === 'public' || parts.includes(auth.user.uid);
          }
        } else {
          allowed = true;
        }
      } else if (media.scope === 'status') {
        const owner = await env.DB.prepare(
          'SELECT is_permanent_owner, role FROM users WHERE uid = ?1 LIMIT 1'
        )
          .bind(media.uploader_uid)
          .first<{ is_permanent_owner: number; role: string }>();
        if (owner && (owner.is_permanent_owner || owner.role === 'admin')) {
          allowed = true;
        } else {
          const [a, b] = [auth.user.uid, media.uploader_uid].sort();
          const fr = await env.DB.prepare(
            'SELECT id FROM friendships WHERE user_a = ?1 AND user_b = ?2 LIMIT 1'
          )
            .bind(a, b)
            .first();
          allowed = Boolean(fr);
        }
      } else if (media.scope === 'chat') {
        if (media.conversation_id) {
          const conv = await env.DB.prepare(
            'SELECT participants FROM conversations WHERE id = ?1 LIMIT 1'
          )
            .bind(media.conversation_id)
            .first<{ participants: string }>();
          if (conv) {
            const parts = safeJsonParse<string[]>(conv.participants, []);
            allowed = parts.includes(auth.user.uid);
          }
        } else {
          const linkedMsg = await env.DB.prepare(
            'SELECT conversation_id FROM messages WHERE media_url LIKE ?1 LIMIT 1'
          )
            .bind(`%/api/media/${media.id}%`)
            .first<{ conversation_id: string }>();
          if (linkedMsg) {
            const conv = await env.DB.prepare(
              'SELECT participants FROM conversations WHERE id = ?1 LIMIT 1'
            )
              .bind(linkedMsg.conversation_id)
              .first<{ participants: string }>();
            if (conv) {
              const parts = safeJsonParse<string[]>(conv.participants, []);
              allowed = parts.includes(auth.user.uid);
            }
          }
        }
      }
    }

    if (!allowed) {
      return errorResponse('Forbidden: you do not have access to this private media.', 403);
    }

    // One-time voice lock enforcement even on direct media requests
    if (!isUploader) {
      const onceVoiceMsg = await env.DB.prepare(
        `SELECT sender_id, once_voice_consumed_by FROM messages
         WHERE media_url LIKE ?1 AND media_type = 'audio' AND text LIKE '[ONCE_VOICE]%'
         LIMIT 1`
      )
        .bind(`%/api/media/${media.id}%`)
        .first<{ sender_id: string; once_voice_consumed_by: string }>();

      if (onceVoiceMsg && onceVoiceMsg.sender_id !== auth.user.uid) {
        const consumedBy = safeJsonParse<string[]>(onceVoiceMsg.once_voice_consumed_by, []);
        if (consumedBy.includes(auth.user.uid)) {
          return errorResponse('One-time voice message already played and expired.', 410);
        }
      }
    }

    const rangeHeader = req.headers.get('Range');
    const headObj = await env.BUCKET.head(r2Key);
    if (!headObj) {
      return errorResponse('Media binary not found in R2 storage.', 404);
    }

    const totalSize = headObj.size || Number(media.size_bytes || 0);
    const parsedRange = parseHttpRange(rangeHeader, totalSize);

    if (parsedRange === 'unsatisfiable') {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: {
          'Content-Range': `bytes */${totalSize}`,
          'Accept-Ranges': 'bytes'
        }
      });
    }

    const baseHeaders = new Headers({
      'Content-Type': media.mime_type || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=86400, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `inline; filename="${sanitizeOriginalFilename(media.original_name)}"`
    });

    if (req.method === 'HEAD') {
      if (parsedRange !== 'none') {
        baseHeaders.set('Content-Length', String(parsedRange.length));
        baseHeaders.set('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`);
        return new Response(null, { status: 206, headers: baseHeaders });
      }
      baseHeaders.set('Content-Length', String(totalSize));
      return new Response(null, { status: 200, headers: baseHeaders });
    }

    if (parsedRange !== 'none') {
      const obj = await env.BUCKET.get(r2Key, {
        range: { offset: parsedRange.offset, length: parsedRange.length }
      });
      if (!obj) return errorResponse('Media binary not found in R2 storage.', 404);
      baseHeaders.set('Content-Length', String(parsedRange.length));
      baseHeaders.set('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`);
      return new Response(obj.body, { status: 206, headers: baseHeaders });
    }

    const obj = await env.BUCKET.get(r2Key);
    if (!obj) return errorResponse('Media binary not found in R2 storage.', 404);
    baseHeaders.set('Content-Length', String(totalSize));
    return new Response(obj.body, { status: 200, headers: baseHeaders });
  }

  return null;
}
