const fs = require('fs');
const path = require('path');
const { configureFfmpeg } = require('../utils/ffmpeg');

// Conditional loading for FFmpeg - these may fail in some environments due to network restrictions
let ffmpeg = null;
let ffmpegStatic = null;

try {
  ffmpeg = require('fluent-ffmpeg');
  ffmpegStatic = configureFfmpeg(ffmpeg);
  
  if (!ffmpegStatic) throw new Error('ffmpeg_binary_not_found');
} catch (error) {
  console.warn('[AudioConverter] FFmpeg not available:', error.message);
  console.warn('[AudioConverter] Audio conversion features will be disabled');
}

// Audio conversion settings optimized for WhatsApp
// WhatsApp requires OPUS codec in OGG container for audio messages
const AUDIO_CODEC = 'libopus';
const AUDIO_BITRATE = '64k';      // Good quality for voice/music while keeping file size reasonable
const AUDIO_SAMPLE_RATE = 48000;  // 48kHz - WhatsApp recommended sample rate for OPUS
const AUDIO_CHANNELS = 1;         // Mono - reduces file size, optimized for messaging (voice/spoken audio)
                                  // Note: Stereo music may lose spatial quality, but file size reduction is prioritized
const OUTPUT_FORMAT = 'ogg';      // OGG container for OPUS codec
const { resolveFfprobePath } = require('../utils/ffmpeg');

/**
 * Converts MP3 audio file to OPUS format (OGG container)
 * WhatsApp requires audio messages to be in OPUS format for proper playback
 * 
 * @param {string} inputPath - Path to input MP3 file
 * @param {string} outputPath - Path for output OGG/OPUS file
 * @returns {Promise<string>} Path to converted file
 */
async function convertMp3ToOpus(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    if (!ffmpeg || !ffmpegStatic) {
      return reject(new Error('FFmpeg is not available'));
    }

    if (!fs.existsSync(inputPath)) {
      return reject(new Error('Input file does not exist'));
    }

    console.log('[AudioConverter] Converting MP3 to OPUS:', { inputPath, outputPath });

    ffmpeg(inputPath)
      .audioCodec(AUDIO_CODEC)
      .audioBitrate(AUDIO_BITRATE)
      .audioFrequency(AUDIO_SAMPLE_RATE)
      .audioChannels(AUDIO_CHANNELS)
      .format(OUTPUT_FORMAT)
      .on('start', (commandLine) => {
        console.log('[AudioConverter] FFmpeg command:', commandLine);
      })
      .on('end', () => {
        console.log('[AudioConverter] Conversion successful:', outputPath);
        resolve(outputPath);
      })
      .on('error', (err) => {
        console.error('[AudioConverter] Conversion failed:', err.message);
        reject(new Error(`Failed to convert audio to OPUS: ${err.message}`));
      })
      .save(outputPath);
  });
}

/**
 * Converts MP3 to OPUS with automatic output path generation
 * 
 * @param {string} inputPath - Path to input MP3 file
 * @returns {Promise<string>} Path to converted file
 */

async function getAudioDurationSeconds(inputPath) {
  if (!ffmpeg || !ffmpegStatic) throw new Error('FFmpeg is not available');
  if (!fs.existsSync(inputPath)) throw new Error('Input file does not exist');
  const ffprobePath = resolveFfprobePath();
  if (!ffprobePath) throw new Error('FFprobe is not available');
  return new Promise((resolve, reject) => {
    ffmpeg.setFfprobePath(ffprobePath);
    ffmpeg.ffprobe(inputPath, (error, metadata) => {
      if (error) return reject(new Error(`sticker_audio_probe_failed: ${error.message}`));
      const seconds = Number(metadata?.format?.duration);
      if (!Number.isFinite(seconds) || seconds <= 0) return reject(new Error('sticker_audio_duration_unknown'));
      resolve(seconds);
    });
  });
}

async function convertStickerAudioToOpus(inputPath, outputPath, maxDurationSeconds = 32) {
  if (!Number.isFinite(maxDurationSeconds) || maxDurationSeconds <= 0) throw new Error('sticker_audio_duration_limit_invalid');
  if (!ffmpeg || !ffmpegStatic) throw new Error('FFmpeg is not available');
  if (!fs.existsSync(inputPath)) throw new Error('Input file does not exist');
  const ffprobePath = resolveFfprobePath();
  if (!ffprobePath) throw new Error('FFprobe is not available');
  const duration = await getAudioDurationSeconds(inputPath);
  if (duration > maxDurationSeconds) throw new Error(`sticker_audio_too_long:${Math.ceil(duration)}:${maxDurationSeconds}`);
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .setFfmpegPath(ffmpegStatic)
      .setFfprobePath(ffprobePath)
      .audioCodec(AUDIO_CODEC)
      .audioBitrate(AUDIO_BITRATE)
      .audioFrequency(AUDIO_SAMPLE_RATE)
      .audioChannels(AUDIO_CHANNELS)
      .format(OUTPUT_FORMAT)
      .on('end', () => resolve(outputPath))
      .on('error', (error) => reject(new Error(`sticker_audio_convert_failed: ${error.message}`)))
      .save(outputPath);
  });
}

async function convertMp3ToOpusAuto(inputPath) {
  const dir = path.dirname(inputPath);
  const basename = path.basename(inputPath, path.extname(inputPath));
  const outputPath = path.join(dir, `${basename}.ogg`);
  
  return convertMp3ToOpus(inputPath, outputPath);
}

module.exports = {
  convertMp3ToOpus,
  convertMp3ToOpusAuto,
  convertStickerAudioToOpus,
  getAudioDurationSeconds
};
