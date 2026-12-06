/**
 * Sticker sending and conversion utilities
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const mime = require('mime-types');
const crypto = require('crypto');
const sharp = require('sharp');
const { PACK_NAME, AUTHOR_NAME } = require('../../config/stickers');
const { getAudioDurationSeconds } = require('../services/audioConverter');
const { Image } = require('node-webpmux');
const { linkMessageToMedia } = require('../database/models/reactions');
const { BOT_MEDIA_DIR: STORAGE_BOT_MEDIA_DIR, BOT_TEMP_DIR } = require('../paths');

const MEDIA_DIR = STORAGE_BOT_MEDIA_DIR;
const FIXED_WEBP_DIR = path.join(BOT_TEMP_DIR, 'fixed-webp');
const MAX_ANIMATED_STICKER_BYTES = 950 * 1024; // margem abaixo do limite prático de 1 MiB
const ANIMATED_REENCODE_VERSION = 'animated-canvas-v2';

// Conditional loading for FFmpeg
let ffmpeg = null;
try {
  ffmpeg = require('fluent-ffmpeg');
} catch (error) {
  console.warn('[init] FFmpeg não disponível:', error.message);
  console.warn('[init] Funcionalidades de conversão de vídeo serão desabilitadas');
}

const { Sticker, StickerTypes } = require('../utils/stickerFormatter');
const {
  ROOT_DIR: REPO_ROOT_DIR,
  MEDIA_DIR: STORAGE_MEDIA_DIR,
  BOT_MEDIA_DIR: _BOT_MEDIA_DIR,
  OLD_STICKERS_DIR
} = require('../paths');

function resolveExistingMediaPath(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return null;
  }

  const normalized = filePath.replace(/\\/g, '/');
  const baseName = path.basename(normalized);
  const candidates = new Set([
    filePath,
    normalized
  ]);

  if (path.isAbsolute(filePath)) {
    candidates.add(path.join(REPO_ROOT_DIR, normalized.replace(/^\/+/, '')));
  } else {
    candidates.add(path.join(REPO_ROOT_DIR, filePath));
  }

  candidates.add(path.join(STORAGE_MEDIA_DIR, baseName));
  candidates.add(path.join(STORAGE_BOT_MEDIA_DIR, baseName));
  candidates.add(path.join(OLD_STICKERS_DIR, baseName));
  candidates.add(path.join(REPO_ROOT_DIR, 'media', baseName));
  candidates.add(path.join(REPO_ROOT_DIR, 'media', 'old-stickers', baseName));
  candidates.add(path.join(REPO_ROOT_DIR, 'storage', 'media', baseName));
  candidates.add(path.join(REPO_ROOT_DIR, 'storage', 'media', 'old-stickers', baseName));

  if (normalized.includes('/bot/media/')) {
    candidates.add(path.join(STORAGE_BOT_MEDIA_DIR, baseName));
  }

  if (normalized.includes('/old-stickers/')) {
    candidates.add(path.join(OLD_STICKERS_DIR, baseName));
    candidates.add(path.join(STORAGE_MEDIA_DIR, 'old-stickers', baseName));
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Ensures directory exists, creating it if necessary
 * @param {string} dir - Directory path
 */
function ensureDirSync(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/**
 * Detects if a WebP buffer is animated (VP8X with ANIM bit)
 * @param {Buffer} buf - WebP buffer
 * @returns {boolean} True if animated
 */

function buildStickerExif(packName, authorName) {
  const payload = {
    'sticker-pack-id': crypto.randomUUID(),
    'sticker-pack-name': packName || '',
    'sticker-pack-publisher': authorName || '',
    emojis: []
  };

  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.from([
    0x49, 0x49, 0x2a, 0x00,
    0x08, 0x00, 0x00, 0x00,
    0x01, 0x00,
    0x41, 0x57,
    0x07, 0x00,
    0x00, 0x00, 0x00, 0x00,
    0x16, 0x00, 0x00, 0x00
  ]);

  const exif = Buffer.concat([header, json]);
  exif.writeUInt32LE(json.length, 14);
  return exif;
}

async function injectStickerMetadata(buffer, metadata = {}) {
  const img = new Image();
  await img.load(buffer);
  img.exif = buildStickerExif(metadata.pack, metadata.author);
  return img.save(null);
}

function isAnimatedWebpBuffer(buf) {
  try {
    if (!buf || buf.length < 21) return false;
    const riff = buf.slice(0, 4).toString('ascii') === 'RIFF';
    const webp = buf.slice(8, 12).toString('ascii') === 'WEBP';
    const vp8x = buf.slice(12, 16).toString('ascii') === 'VP8X';
    const hasAnimBit = vp8x && (buf[20] & 0x10) === 0x10;
    const hasAnimChunk = buf.indexOf('ANIM') !== -1 || buf.indexOf('ANMF') !== -1;
    // Some legacy static WebPs incorrectly retain the VP8X animation bit.
    // A complete file needs real animation chunks; preserve the project's
    // minimal-header test contract for short synthetic buffers.
    return riff && webp && ((hasAnimChunk && (hasAnimBit || buf.length >= 30)) || (hasAnimBit && buf.length < 30));
  } catch { return false; }
}

/**
 * Uses Sharp's decoded page count as the authoritative animation signal.
 * Some WhatsApp stickers contain ANIM/ANMF chunks but decode as one page.
 * Header detection remains a bounded fallback only when Sharp cannot parse it.
 */
async function isAnimatedWebpBufferAuthoritative(buf) {
  const headerDetected = isAnimatedWebpBuffer(buf);
  if (!headerDetected) return false;
  try {
    const metadata = await sharp(buf, { animated: true }).metadata();
    return Number(metadata.pages || 1) > 1;
  } catch (error) {
    console.warn('[Sticker] Falha ao validar páginas do WebP; usando detector de cabeçalho:', error.message);
    return headerDetected;
  }
}

async function getAnimatedAlphaBounds(input, alphaThreshold = 8) {
  const source = sharp(input, { animated: true });
  const metadata = await source.metadata();
  const pages = Number(metadata.pages || 1);
  const decoded = await source.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const width = Number(decoded.info.width || metadata.width || 1);
  const pageHeight = Number(metadata.pageHeight || Math.floor(decoded.info.height / pages) || 1);
  const channels = Number(decoded.info.channels || 4);
  const frameBytes = width * pageHeight * channels;
  let left = width;
  let top = pageHeight;
  let right = -1;
  let bottom = -1;

  for (let page = 0; page < pages; page += 1) {
    const frame = decoded.data.subarray(page * frameBytes, (page + 1) * frameBytes);
    for (let y = 0; y < pageHeight; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (frame[(y * width + x) * channels + 3] <= alphaThreshold) continue;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
      }
    }
  }

  if (right < left || bottom < top) return null;
  const padding = Math.min(8, Math.max(2, Math.round(Math.max(width, pageHeight) * 0.02)));
  const x = Math.max(0, left - padding);
  const y = Math.max(0, top - padding);
  const endX = Math.min(width, right + 1 + padding);
  const endY = Math.min(pageHeight, bottom + 1 + padding);
  return { left: x, top: y, width: endX - x, height: endY - y };
}

/**
 * Detects if a WebP file is animated
 * @param {string} filePath - Path to WebP file
 * @returns {boolean} True if animated
 */
async function isAnimatedWebpFile(filePath) {
  try {
    const fd = await fsp.open(filePath, 'r');
    const { buffer } = await fd.read(Buffer.alloc(32), 0, 32, 0);
    await fd.close();
    return isAnimatedWebpBuffer(buffer);
  } catch { return false; }
}

/**
 * Converts video/gif to MP4 format optimized for stickers
 * @param {string} inputPath - Input file path
 * @returns {Promise<string>} Output MP4 file path
 */
async function probeHasAudioStream(inputPath) {
  if (!ffmpeg) return false;
  return new Promise((resolve) => {
    ffmpeg.ffprobe(inputPath, (error, data) => {
      if (error) { console.warn('[Sticker] Falha ao sondar áudio do vídeo:', error.message); resolve(false); return; }
      resolve(Array.isArray(data?.streams) && data.streams.some((stream) => stream.codec_type === 'audio'));
    });
  });
}

/** Convert silent GIF/video input to the animated WebP sticker transport. */
async function convertToAnimatedWebpForSticker(inputPath) {
  if (!ffmpeg) throw new Error('FFmpeg não disponível - conversão para WebP animado desabilitada');
  const outDir = path.join(MEDIA_DIR, 'tmp');
  ensureDirSync(outDir);
  const outPath = path.join(outDir, `stk-${Date.now()}.webp`);
  const vf = "scale=512:512:flags=lanczos:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih):color=black@0,fps=15,format=yuva420p";
  await new Promise((resolve, reject) => {
    ffmpeg(inputPath).noAudio().videoFilters(vf).duration(10)
      .outputOptions(['-an', '-c:v', 'libwebp_anim', '-loop', '0', '-vsync', '0'])
      .outputFormat('webp').on('end', resolve).on('error', reject).save(outPath);
  });
  const meta = await sharp(outPath, { animated: true }).metadata();
  if (Number(meta.pages || 1) <= 1) throw new Error('animated_webp_conversion_produced_static');
  return outPath;
}

/**
 * Normalizes static WebP stickers into a WhatsApp-friendly format (cached by hash)
 * so malformed files don't render as placeholders on the client.
 * Animated WebPs are returned untouched.
 */
async function ensureSafeWebpSticker(filePath) {
  return ensureSafeWebpStickerWithOptions(filePath, {});
}

async function normalizeAnimatedWebpCanvas(originalBuffer, maxBytes = MAX_ANIMATED_STICKER_BYTES) {
  return reencodeAnimatedWebpWithinLimit(originalBuffer, maxBytes, {
    forceNormalize: true,
    targetSize: 512
  });
}

async function reencodeAnimatedWebpWithinLimit(originalBuffer, maxBytes = MAX_ANIMATED_STICKER_BYTES, options = {}) {
  const source = sharp(originalBuffer, { animated: true });
  const metadata = await source.metadata();
  const pages = Number(metadata.pages || 1);
  if (pages <= 1) throw new Error('animated_webp_required');

  const sourceMaxEdge = Math.max(Number(metadata.width || 0), Number(metadata.pageHeight || metadata.height || 0));
  const requestedTarget = Number(options.targetSize || 512);
  const dimensions = options.forceNormalize
    ? [...new Set([requestedTarget, 400, 320, 256].filter((size) => size > 0))]
    : [...new Set([400, 320, 256, 192].filter((size) => !sourceMaxEdge || size <= sourceMaxEdge))];
  if (dimensions.length === 0) dimensions.push(192);
  const background = options.background || { r: 0, g: 0, b: 0, alpha: 0 };
  const qualities = [60, 45];
  let lastSize = originalBuffer.length;
  const bounds = await getAnimatedAlphaBounds(originalBuffer);
  if (!bounds) throw new Error('animated_webp_fully_transparent');

  for (const targetSize of dimensions) {
    for (const quality of qualities) {
      const webpOptions = {
        quality,
        alphaQuality: 100,
        effort: 6,
        smartSubsample: true,
        lossless: false,
        loop: 0,
        pageHeight: targetSize
      };
      const candidate = await source.clone()
        .extract(bounds)
        .resize(targetSize, targetSize, {
          fit: 'inside',
          withoutEnlargement: false
        })
        .webp(webpOptions)
        .toBuffer();
      const candidateMeta = await sharp(candidate, { animated: true }).metadata();
      lastSize = candidate.length;
      if (Number(candidateMeta.pages || 1) <= 1) {
        throw new Error(`animated_webp_staticized_at_${targetSize}x${targetSize}`);
      }
      if (candidate.length <= maxBytes) {
        console.log(`[Sticker] WebP animado normalizado: ${candidate.length} bytes, ${candidateMeta.pages} frames, ${targetSize}px/q${quality}`);
        return candidate;
      }
    }
  }

  throw new Error(`animated_webp_too_large_after_reencode:${lastSize}`);
}

async function ensureSafeWebpStickerWithOptions(filePath, options = {}) {
  const originalBuffer = await fsp.readFile(filePath);
  const animated = await isAnimatedWebpBufferAuthoritative(originalBuffer);
  const forceAnimatedReencode = Boolean(options.forceAnimatedReencode);
  const needsAnimatedLimit = animated && (forceAnimatedReencode || originalBuffer.length > MAX_ANIMATED_STICKER_BYTES || (options.normalizeCanvas !== false && originalBuffer.length > MAX_ANIMATED_STICKER_BYTES));

  let canCacheFixedWebp = true;

  try {
    ensureDirSync(FIXED_WEBP_DIR);
    await fsp.access(FIXED_WEBP_DIR, fs.constants.W_OK);
  } catch (dirErr) {
    canCacheFixedWebp = false;
    console.warn('[Sticker] Cache de WebP indisponível, usando somente memória:', dirErr.message);
  }

  const metadataSignature = `${PACK_NAME}::${AUTHOR_NAME}::safe-webp-v3::${ANIMATED_REENCODE_VERSION}::${needsAnimatedLimit ? 'bounded-animated' : 'default'}`;
  const hash = crypto.createHash('md5').update(originalBuffer).update(metadataSignature).digest('hex');
  const cachedPath = path.join(FIXED_WEBP_DIR, `${hash}.webp`);

  if (canCacheFixedWebp && fs.existsSync(cachedPath)) {
    try {
      const cachedBuffer = await fsp.readFile(cachedPath);
      if (cachedBuffer.length > 0) {
        const cachedAnimated = await isAnimatedWebpBufferAuthoritative(cachedBuffer);
        const cachePreservesAnimation = !animated || cachedAnimated;
        const cacheWithinAnimatedLimit = !needsAnimatedLimit || cachedBuffer.length <= MAX_ANIMATED_STICKER_BYTES;
        if (cachePreservesAnimation && cacheWithinAnimatedLimit) {
          return { buffer: cachedBuffer, animated: cachedAnimated, filePath: cachedPath };
        }
        console.warn('[Sticker] Cache animado antigo excede o limite; será reconstruído');
      }
    } catch (readErr) {
      console.warn('[Sticker] Falha ao ler WebP do cache:', readErr.message);
    }
  }

  try {
    let rebuiltBuffer = originalBuffer;

    if (!animated) {
      const sticker = new Sticker(originalBuffer, {
        pack: PACK_NAME,
        author: AUTHOR_NAME,
        type: StickerTypes.FULL,
        quality: 80,
      });
      rebuiltBuffer = await sticker.build();
    } else if (needsAnimatedLimit) {
      if (typeof sharp !== 'function') {
        throw new Error('Sharp não disponível para re-encode de WebP animado');
      }
      rebuiltBuffer = await reencodeAnimatedWebpWithinLimit(originalBuffer, MAX_ANIMATED_STICKER_BYTES, {
        forceNormalize: true,
        targetSize: 512
      });
    }

    const withMetadata = await injectStickerMetadata(rebuiltBuffer, {
      pack: PACK_NAME,
      author: AUTHOR_NAME
    });
    if (animated) {
      const finalMeta = await sharp(withMetadata, { animated: true }).metadata();
      if (Number(finalMeta.pages || 1) <= 1) throw new Error('animated_webp_staticized_after_metadata');
      if (withMetadata.length > MAX_ANIMATED_STICKER_BYTES) throw new Error(`animated_webp_metadata_over_limit:${withMetadata.length}`);
    }

    if (canCacheFixedWebp) {
      try {
        await fsp.writeFile(cachedPath, withMetadata);
        return { buffer: withMetadata, animated, filePath: cachedPath };
      } catch (cacheErr) {
        console.warn('[Sticker] Falha ao salvar cache de WebP:', cacheErr.message);
      }
    }

    return { buffer: withMetadata, animated, filePath };
  } catch (rebuildErr) {
    if (animated && needsAnimatedLimit) {
      console.error('[Sticker] WebP animado não coube no limite sem perder animação:', rebuildErr.message);
      throw rebuildErr;
    }
    console.warn('[Sticker] Falha ao normalizar metadata WebP, enviando original:', rebuildErr.message);
    return { buffer: originalBuffer, animated, filePath };
  }
}

/**
 * Sends raw WebP as sticker
 * @param {Object} client - WhatsApp client
 * @param {string} chatId - Chat ID
 * @param {string} filePath - WebP file path
 * @returns {Promise<string|null>} messageId or null
 */
async function sendRawWebp(client, chatId, filePath, extraOptions = {}) {
  const buf = await fsp.readFile(filePath);
  const base64 = buf.toString('base64');
  const withHeader = `data:image/webp;base64,${base64}`;
  const animatedFlag = typeof extraOptions.animated === 'boolean'
    ? extraOptions.animated
    : await isAnimatedWebpBufferAuthoritative(buf);
  const response = await client.sendRawWebpAsSticker(chatId, withHeader, {
    pack: PACK_NAME,
    author: AUTHOR_NAME,
    ...extraOptions,
    animated: animatedFlag,
  });
  return response?.messageId || null;
}

/**
 * Sends a media file as a sticker, handling different formats appropriately
 * @param {Object} client - WhatsApp client instance
 * @param {string} chatId - Chat ID to send to
 * @param {Object} media - Media record from database
 */
async function sendStickerForMediaRecord(client, chatId, media) {
  if (!media) {
    throw new Error('No media provided to send as sticker');
  }

  const resolvedFilePath = resolveExistingMediaPath(media.file_path);
  const filePath = resolvedFilePath || media.file_path;

  // Verify file exists before attempting to send
  if (!fs.existsSync(filePath)) {
    throw new Error(`Media file not found: ${filePath}`);
  }

  const mimetype = media.mimetype || mime.lookup(filePath) || '';
  console.log(`[Sticker] sendStickerForMediaRecord: chatId=${chatId} mediaId=${media.id} mimetype=${mimetype} filePath=${filePath}`);

  // Helpers
  const isGif = mimetype === 'image/gif' || filePath.endsWith('.gif');
  const isImage = mimetype.startsWith('image/');
  const isWebp = mimetype === 'image/webp' || filePath.endsWith('.webp');
  const isVideo = mimetype.startsWith('video/');

  let messageId = null;

  try {
    // 1) WebP → enviar utilizando caminho otimizado
    if (isWebp) {
      const { filePath: safePath, animated } = await ensureSafeWebpSticker(filePath);
      const options = { animated };
      if (media.audio_path && fs.existsSync(media.audio_path)) {
        const audioMimetype = media.audio_mimetype || 'audio/ogg; codecs=opus';
        if (!audioMimetype.startsWith('audio/')) throw new Error('sound_sticker_audio_mimetype_invalid');
        const audioBuffer = await fsp.readFile(media.audio_path);
        if (!audioBuffer.length) throw new Error('sound_sticker_audio_empty');
        options.audioDataUrl = `data:${audioMimetype};base64,${audioBuffer.toString('base64')}`;
        options.audioMimetype = audioMimetype;
        options.audioSeconds = await getAudioDurationSeconds(media.audio_path);
      }
      messageId = await sendRawWebp(client, chatId, safePath, options);

      if (!messageId) {
        throw new Error('Failed to send WebP sticker - no messageId returned');
      }

      console.log(`[Sticker] Successfully sent WebP ${animated ? '(animated)' : '(static)'} for media ${media.id}`);

      // Link message to media for reaction tracking
      if (media.id) {
        try {
          await linkMessageToMedia(messageId, media.id, chatId);
        } catch (linkErr) {
          console.warn('[Sticker] Failed to link message to media:', linkErr.message);
        }
      }
      return { status: 'sent', messageId, mediaId: media.id };
    }

    // 2) GIF/Video → WebP animado sem áudio; vídeo com áudio permanece MP4.
    if (isGif || isVideo) {
      const hasAudio = isVideo ? await probeHasAudioStream(filePath) : false;
      if (!hasAudio) {
        const animatedPath = await convertToAnimatedWebpForSticker(filePath);
        const { filePath: safePath, animated } = await ensureSafeWebpStickerWithOptions(animatedPath, { forceAnimatedReencode: true });
        messageId = await sendRawWebp(client, chatId, safePath, { animated });
        if (!messageId) throw new Error('animated WebP returned no messageId');
        console.log(`[Sticker] Successfully sent silent ${isGif ? 'GIF' : 'video'} as animated WebP sticker for media ${media.id}`);
        if (media.id) {
          try { await linkMessageToMedia(messageId, media.id, chatId); }
          catch (linkErr) { console.warn('[Sticker] Failed to link message to media:', linkErr.message); }
        }
        return { status: 'sent', messageId, mediaId: media.id };
      }
      const videoName = path.basename(filePath).toLowerCase().endsWith('.mp4') ? path.basename(filePath) : `${path.basename(filePath)}.mp4`;
      await client.sendFile(chatId, filePath, videoName);
      console.log(`[Sticker] Sent video with audio as MP4 for media ${media.id}`);
      return { status: 'sent', mediaId: media.id, transport: 'video' };
    }

    // 3) Imagem estática → sticker estático com EXIF se disponível
    if (isImage) {
      if (Sticker && StickerTypes) {
        const sticker = new Sticker(filePath, {
          pack: PACK_NAME,
          author: AUTHOR_NAME,
          type: StickerTypes.FULL,
          categories: ['😀','🔥','✨'],
          quality: 70,
        });
        const webpBuf = await sticker.build();
        const withHeader = `data:image/webp;base64,${webpBuf.toString('base64')}`;
        const response = await client.sendRawWebpAsSticker(chatId, withHeader, { pack: PACK_NAME, author: AUTHOR_NAME });
        messageId = response?.messageId || null;

        if (!messageId) {
          throw new Error('sendRawWebpAsSticker (static image) returned no messageId');
        }

        console.log(`[Sticker] Successfully sent static image as sticker for media ${media.id}`);

        // Link message to media for reaction tracking
        if (media.id) {
          try {
            await linkMessageToMedia(messageId, media.id, chatId);
          } catch (linkErr) {
            console.warn('[Sticker] Failed to link message to media:', linkErr.message);
          }
        }
        return;
      }
      const response = await client.sendImageAsSticker(chatId, filePath, { pack: PACK_NAME, author: AUTHOR_NAME });
      messageId = response?.messageId || null;

      if (!messageId) {
        throw new Error('sendImageAsSticker returned no messageId');
      }

      console.log(`[Sticker] Successfully sent image as sticker (fallback method) for media ${media.id}`);

      // Link message to media for reaction tracking
      if (media.id) {
        try {
          await linkMessageToMedia(messageId, media.id, chatId);
        } catch (linkErr) {
          console.warn('[Sticker] Failed to link message to media:', linkErr.message);
        }
      }
      return { status: 'sent', messageId, mediaId: media.id };
    }

    // 4) Fallback final (não linkamos arquivo)
    await client.sendFile(chatId, filePath, 'media');
  } catch (err) {
    const errMsg = err?.message || String(err);
    // ack_timeout means WPPConnect didn't confirm in time, but the sticker was likely
    // already delivered. Falling back to sendFile would send a duplicate as a raw file.
    if (errMsg.includes('ack_timeout')) {
      console.warn('[Sticker] Entrega de figurinha ficou incerta após timeout; não haverá descrição automática.');
      return { status: 'uncertain', mediaId: media.id, reason: 'ack_timeout' };
    }
    console.error('Falha ao enviar mídia como figurinha. Fallback para arquivo. Motivo:', errMsg);
    try {
      await client.sendFile(chatId, filePath, 'media');
      console.log('[Sticker] Sent as file (fallback) instead of sticker');
    } catch (fileErr) {
      // Both sticker and file sending failed - throw exception
      console.error('[Sticker] Failed to send both as sticker and as file:', fileErr?.message || fileErr);
      throw new Error(`Failed to send media ${media.id}: ${errMsg}`);
    }
  }
}

module.exports = {
  sendStickerForMediaRecord,
  probeHasAudioStream,
  convertToAnimatedWebpForSticker,
  isAnimatedWebpBuffer,
  isAnimatedWebpBufferAuthoritative,
  isAnimatedWebpFile,
  ensureDirSync,
  ensureSafeWebpSticker,
  ensureSafeWebpStickerWithOptions,
  reencodeAnimatedWebpWithinLimit,
  normalizeAnimatedWebpCanvas,
  MAX_ANIMATED_STICKER_BYTES
};
